import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMetrikaItems, type MetrikaContext } from '../src/catalog/metrika';
import { buildProviderDataset } from '../src/catalog/adapters';
import { approvedMetricIdentities } from '../src/catalog/provider-identities';
import { refreshCatalog } from '../src/catalog/refresh';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../src/env';

const now = Date.parse('2026-11-21T00:00:00Z');
function context(change?: (row: Record<string, unknown>) => void): MetrikaContext {
  return {
    metrikaApiToken: 'secret-test-token', maxItems: 12, timeoutMs: 1000, now,
    fetch: async (_url, init) => {
      const request = JSON.parse(init?.body ?? '{}') as { resources: Record<string, string>[] };
      const data = request.resources.map((resource) => {
        const row: Record<string, unknown> = {
          ...resource,
          status: 'available',
          metrics: { views: {
            status: 'available', semantic: 'monthly listeners', value: 42,
            collected_at: new Date(now).toISOString(),
          } },
        };
        change?.(row);
        return row;
      });
      return { ok: true, status: 200, json: async () => ({ data }) };
    },
  };
}

describe('Metrika monthly listener refresh', () => {
  it('uses approved Spotify identities and bounded batches with the expected metric', async () => {
    const ctx = context();
    let requests = 0;
    const sleeps: number[] = [];
    ctx.sleep = async (ms) => { sleeps.push(ms); };
    const fetch = ctx.fetch;
    ctx.fetch = async (url, init) => {
      requests += 1;
      expect(url).toBe('https://metrika.run/api/v1/resources/search');
      const request = JSON.parse(init?.body ?? '{}') as { resources: unknown[] };
      expect(request.resources.length).toBeLessThanOrEqual(10);
      return fetch(url, init);
    };
    const result = await buildMetrikaItems(ctx);
    expect(requests).toBe(2);
    expect(sleeps).toEqual([650]);
    expect(result.items).toHaveLength(12);
    expect(result.items[0]).toMatchObject({
      value: 42, displayValue: '42 monthly listeners', sourceLabel: 'Metrika spotify monthly listeners',
    });
    expect(result.collectedAt).toBe(new Date(now).toISOString());
  });

  it('rejects unavailable, stale, missing-date, and invalid metrics', async () => {
    await expect(buildMetrikaItems(context((row) => { row.status = 'pending'; }))).rejects.toThrow('unavailable');
    await expect(buildMetrikaItems(context((row) => {
      ((row.metrics as Record<string, Record<string, unknown>>).views!).collected_at = '2026-11-02T00:00:00Z';
    }))).rejects.toThrow('stale');
    await expect(buildMetrikaItems(context((row) => {
      delete (row.metrics as Record<string, Record<string, unknown>>).views!.collected_at;
    }))).rejects.toThrow('invalid');
    await expect(buildMetrikaItems(context((row) => {
      ((row.metrics as Record<string, Record<string, unknown>>).views!).semantic = 'views';
    }))).rejects.toThrow('invalid');
  });

  it('uses the oldest provider collection time across batches', async () => {
    const ctx = context();
    let calls = 0;
    const fetch = ctx.fetch;
    ctx.fetch = async (url, init) => {
      calls += 1;
      const response = await fetch(url, init);
      const payload = await response.json() as { data: Array<{ metrics: { views: { collected_at: string } } }> };
      if (calls === 2) for (const row of payload.data) {
        row.metrics.views.collected_at = new Date(now - 5 * 86_400_000).toISOString();
      }
      return { ...response, json: async () => payload };
    };
    const result = await buildMetrikaItems(ctx);
    expect(calls).toBe(2);
    expect(result.collectedAt).toBe(new Date(now - 5 * 86_400_000).toISOString());
  });

  it('does not expose tokens or replace playset data after provider failure', async () => {
    const updateCategory = vi.fn();
    const env = { providerKeys: { metrikaApiToken: 'secret-test-token' } } as Env;
    const result = await refreshCatalog({ category: { update: updateCategory } } as unknown as PrismaClient, env, {
      categories: ['music-monthly-listeners'], maxItems: 12, now,
      fetchImpl: async () => { throw new Error('secret-test-token private response'); },
    });
    expect(result[0]).toMatchObject({ action: 'failed', reason: 'Metrika request transport failure.' });
    expect(JSON.stringify(result)).not.toContain('secret-test-token');
    expect(updateCategory).toHaveBeenCalledWith(expect.objectContaining({
      data: { lastRefreshStatus: 'FAILED', lastRefreshError: 'Metrika request transport failure.' },
    }));
    // The refresh transaction and item deletion/create path are reached only after a valid response.
    expect(updateCategory).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastRefreshedAt: expect.any(Date) }) }));
  });

  it('uses an explicitly configured reviewed snapshot fallback and preserves its provenance', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'metrika-fallback-'));
    const snapshotPath = join(directory, 'reviewed.json');
    const identities = approvedMetricIdentities('music-monthly-listeners').slice(0, 2);
    writeFileSync(snapshotPath, JSON.stringify({
      version: 1,
      category: 'music-monthly-listeners',
      metric: 'SpotifyMonthlyListeners',
      source: { name: 'Spotify', url: 'https://open.spotify.com/' },
      observedAt: new Date(now - 60_000).toISOString(),
      reviewedAt: new Date(now - 30_000).toISOString(),
      reviewer: 'Test reviewer',
      items: identities.map((identity, index) => ({
        spotifyArtistId: identity.identifier,
        name: identity.name,
        value: 10 + index,
        sourceUrl: `https://open.spotify.com/artist/${identity.identifier}`,
      })),
    }));
    try {
      const dataset = await buildProviderDataset('music-monthly-listeners', {
        fetch: async () => { throw new Error('Metrika must not be called for the snapshot fallback.'); },
        timeoutMs: 1000,
        maxItems: 2,
        monthlyListenersSnapshotPath: snapshotPath,
        now,
        cache: new Map(),
      });
      expect(dataset.collectedAt).toBe(new Date(now - 60_000).toISOString());
      expect(dataset.items[0]?.sourceLabel).toBe('Spotify monthly listeners (reviewed snapshot)');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a batch without retrying or reading an error body', async () => {
    let calls = 0;
    let bodyRead = false;
    const ctx = context();
    ctx.fetch = async () => {
      calls += 1;
      return { ok: false, status: 403, json: async () => { bodyRead = true; return { error: 'private' }; } };
    };
    await expect(buildMetrikaItems(ctx)).rejects.toThrow('HTTP 403');
    expect(calls).toBe(1);
    expect(bodyRead).toBe(false);
  });
});
