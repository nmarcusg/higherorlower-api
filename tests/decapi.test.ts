import { describe, expect, it, vi } from 'vitest';
import { buildDecapiItems } from '../src/catalog/decapi';
import { buildProviderDataset } from '../src/catalog/adapters';
import { refreshCatalog } from '../src/catalog/refresh';
import type { Env } from '../src/env';
import type { PrismaClient } from '@prisma/client';

const now = Date.parse('2026-11-22T00:00:00Z');

describe('DecAPI Twitch follower refresh', () => {
  it('uses approved identities and conservatively dates the returned counts', async () => {
    const fetch = vi.fn(async (_url: string) => ({ ok: true, status: 200, text: async () => '12345\n' }));
    const result = await buildDecapiItems({ fetch, timeoutMs: 100, maxItems: 2, now });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]?.[0]).toMatch(/^https:\/\/decapi\.me\/twitch\/followcount\/[a-z0-9_]+$/);
    expect(result.items[0]).toMatchObject({ value: 12345, displayValue: '12,345 followers', sourceLabel: 'DecAPI Twitch followers' });
    expect(result.collectedAt).toBe('2026-11-21T23:56:00.000Z');
  });

  it.each(['error', '1,234', '-1', '1.2', '9007199254740992', ''])('rejects invalid or unavailable count %s', async body => {
    await expect(buildDecapiItems({ fetch: async () => ({ ok: true, status: 200, text: async () => body }), timeoutMs: 100, maxItems: 2, now })).rejects.toThrow('unavailable or invalid');
  });

  it('fails closed on transport and HTTP errors without retries', async () => {
    const fetch = vi.fn(async () => { throw new Error('private detail'); });
    await expect(buildDecapiItems({ fetch, timeoutMs: 100, maxItems: 2, now })).rejects.toThrow('transport failure');
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(buildDecapiItems({ fetch: async () => ({ ok: false, status: 429 }), timeoutMs: 100, maxItems: 2, now })).rejects.toThrow('HTTP 429');
  });

  it('bounds refresh requests to the reviewed top-followed seed and accepts zero followers', async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => '0' }));
    const result = await buildDecapiItems({ fetch, timeoutMs: 100, maxItems: 200, now });
    expect(result.items).toHaveLength(50);
    expect(fetch).toHaveBeenCalledTimes(50);
    expect(result.items[0]?.value).toBe(0);
  });

  it('wires Twitch datasets without credentials', async () => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => null, text: async () => '123' }));
    const result = await buildProviderDataset('twitch-followers', { fetch, timeoutMs: 100, maxItems: 2, now, cache: new Map() });
    expect(result).toMatchObject({ categoryId: 'twitch-followers', collectedAt: '2026-11-21T23:56:00.000Z' });
    expect(result.items[0]).toMatchObject({ value: 123, sourceLabel: 'DecAPI Twitch followers' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('defaults to 50 Twitch requests without Metrika credentials', async () => {
    let count = 0;
    const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => null, text: async () => String(++count) }));
    const prisma = { playset: { findUnique: async () => null } } as unknown as PrismaClient;
    const result = await refreshCatalog(prisma, { providerKeys: {} } as Env, { categories: ['twitch-followers'], dryRun: true, now, fetchImpl: fetch });
    expect(result[0]).toMatchObject({ action: 'would-create', itemCount: 50 });
    expect(fetch).toHaveBeenCalledTimes(50);
  });
});
