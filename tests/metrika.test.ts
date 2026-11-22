import { describe, expect, it } from 'vitest';
import { buildMetrikaItems, metrikaIdentities, type MetrikaContext } from '../src/catalog/metrika';
import { refreshCatalog } from '../src/catalog/refresh';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../src/env';

const now = Date.parse('2026-11-21T00:00:00Z');
function context(change?: (row: Record<string, unknown>) => void): MetrikaContext {
  return { metrikaApiToken: 'secret-test-token', maxItems: 12, timeoutMs: 1000, now,
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body) as { resources: Record<string, string>[] };
      const data = request.resources.map(resource => {
        const metric = resource.platform === 'spotify' ? 'views' : 'followers';
        const row: Record<string, unknown> = { ...resource, status: 'available', metrics: { [metric]: { status: 'available', semantic: metric === 'views' ? 'monthly listeners' : 'followers', value: 42, collected_at: new Date(now).toISOString() } } };
        change?.(row); return row;
      });
      return { ok: true, status: 200, json: async () => ({ data }) };
    } };
}

describe('Metrika refresh', () => {
  it('uses the approved identity pools and bounded batches with category-correct metrics', async () => {
    expect(metrikaIdentities('music-monthly-listeners')).toHaveLength(236);
    expect(metrikaIdentities('twitch-followers')).toHaveLength(196);
    const ctx = context(); let requests = 0; const fetch = ctx.fetch;
    ctx.fetch = async (url, init) => { requests++; expect(url).toBe('https://metrika.run/api/v1/resources/search'); expect(JSON.parse(init.body).resources.length).toBeLessThanOrEqual(10); return fetch(url, init); };
    const music = await buildMetrikaItems('music-monthly-listeners', ctx);
    expect(requests).toBe(2);
    expect(music.items[0]).toMatchObject({ value: 42, displayValue: '42 monthly listeners', sourceLabel: 'Metrika spotify monthly listeners' });
    expect(music.collectedAt).toBe(new Date(now).toISOString());
    const twitch = await buildMetrikaItems('twitch-followers', ctx);
    expect(twitch.items[0]).toMatchObject({ displayValue: '42 followers', sourceLabel: 'Metrika twitch followers' });
  });
  it('rejects nonavailable and stale values instead of substituting zero', async () => {
    await expect(buildMetrikaItems('twitch-followers', context(row => { row.status = 'pending'; }))).rejects.toThrow('unavailable');
    await expect(buildMetrikaItems('music-monthly-listeners', context(row => { ((row.metrics as Record<string, any>).views).collected_at = '2026-11-02T00:00:00Z'; }))).rejects.toThrow('stale');
    await expect(buildMetrikaItems('music-monthly-listeners', context(row => { ((row.metrics as Record<string, any>).views).semantic = 'views'; }))).rejects.toThrow('invalid');
  });
  it('does not expose credentials or response bodies on failures', async () => {
    const ctx = context(); ctx.fetch = async () => { throw new Error('secret-test-token raw body'); };
    await expect(buildMetrikaItems('music-monthly-listeners', ctx)).rejects.toThrow('Metrika request transport failure.');
    await expect(buildMetrikaItems('music-monthly-listeners', ctx)).rejects.not.toThrow('secret-test-token');
    ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) });
    await expect(buildMetrikaItems('twitch-followers', ctx)).rejects.toThrow('incomplete');
  });
  it('uses the oldest source timestamp across batches', async () => {
    let calls = 0;
    const ctx = context(row => {
      const metric = (row.metrics as Record<string, { collected_at: string }>).views!;
      metric.collected_at = new Date(now - (calls === 2 ? 5 : 1) * 86_400_000).toISOString();
    });
    const fetch = ctx.fetch;
    ctx.fetch = async (url, init) => { calls++; return fetch(url, init); };
    const result = await buildMetrikaItems('music-monthly-listeners', ctx);
    expect(calls).toBe(2);
    expect(result.collectedAt).toBe(new Date(now - 5 * 86_400_000).toISOString());
  });
  it('rejects mismatched identities and future collection times', async () => {
    await expect(buildMetrikaItems('twitch-followers', context(row => { row.identifier = 'different'; }))).rejects.toThrow('invalid');
    await expect(buildMetrikaItems('music-monthly-listeners', context(row => {
      (row.metrics as Record<string, { collected_at: string }>).views!.collected_at = new Date(now + 1).toISOString();
    }))).rejects.toThrow('invalid');
  });
  it('stops on HTTP 403 without retry and returns a sanitized refresh outcome', async () => {
    let calls = 0; let bodyRead = false;
    const fetch = async () => {
      calls++;
      return { ok: false, status: 403, json: async () => { bodyRead = true; return { error: 'secret-test-token private body' }; } };
    };
    const env = { providerKeys: { metrikaApiToken: 'secret-test-token' } } as Env;
    const result = await refreshCatalog({} as PrismaClient, env, {
      categories: ['music-monthly-listeners'], dryRun: true, maxItems: 12, now, fetchImpl: fetch,
    });
    expect(calls).toBe(1);
    expect(bodyRead).toBe(false);
    expect(result[0]).toMatchObject({ action: 'failed', reason: 'Metrika request failed with HTTP 403.' });
    expect(JSON.stringify(result)).not.toContain('secret-test-token');
    expect(JSON.stringify(result)).not.toContain('private body');
  });
});
