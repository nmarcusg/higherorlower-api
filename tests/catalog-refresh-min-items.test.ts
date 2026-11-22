import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../src/env';
import type { FetchLike } from '../src/catalog/adapters';
import { RefreshValidationError, refreshCatalog } from '../src/catalog/refresh';

const now = Date.parse('2026-11-23T00:00:00.000Z');

function env(): Env {
  return {
    nodeEnv: 'test',
    port: 0,
    databaseUrl: '',
    frontendOrigins: [],
    gameTokenTtlDays: 7,
    rateLimit: { windowMs: 60_000, max: 1, sessionMax: 1, answerMax: 1, readMax: 1 },
    logLevel: 'fatal',
    supabase: {},
    trustProxy: 0,
    tmdbApiKey: 'test-tmdb-key',
    providerKeys: {},
  };
}

describe('minimum item refresh guard', () => {
  it('keeps 100 existing items when a forced provider result contains only two valid items', async () => {
    const lastGoodItems = Array.from({ length: 100 }, (_, index) => ({
      name: `Existing Movie ${index + 1}`,
      value: index + 1,
      sourceLabel: 'TMDB popular titles',
    }));
    const lastGood = {
      id: 'system-movies',
      revision: 12,
      items: lastGoodItems,
    };
    const categoryUpdate = vi.fn();
    const transactionalPlayset = {
      findUnique: vi.fn(async () => lastGood),
      upsert: vi.fn(async () => { lastGood.revision += 1; }),
    };
    const transactionalItems = {
      deleteMany: vi.fn(async () => { lastGood.items.splice(0); }),
      createMany: vi.fn(async ({ data }: { data: typeof lastGood.items }) => { lastGood.items.push(...data); }),
    };
    const transaction = vi.fn(async (work: (tx: PrismaClient) => Promise<unknown>) => work({
      $queryRaw: vi.fn(async () => []),
      playset: transactionalPlayset,
      playsetItem: transactionalItems,
      category: { update: categoryUpdate },
    } as unknown as PrismaClient));
    const prisma = {
      category: { update: categoryUpdate },
      $transaction: transaction,
    } as unknown as PrismaClient;
    const partial: FetchLike = async (url) => {
      if (url.includes('/3/movie/popular')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ total_pages: 1, results: [
            { id: 1, title: 'Partial Movie A', vote_average: 8.1, release_date: '2020-01-01' },
            { id: 2, title: 'Partial Movie B', vote_average: 7.2, release_date: '2021-01-01' },
          ] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const [outcome] = await refreshCatalog(prisma, env(), {
      categories: ['movie-rating'],
      maxItems: 100,
      minItems: 90,
      force: true,
      fetchImpl: partial,
      now,
    });

    expect(outcome).toMatchObject({
      action: 'failed',
      itemCount: 0,
      reason: 'Provider returned 2 usable items; at least 90 are required.',
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(transactionalPlayset.upsert).not.toHaveBeenCalled();
    expect(transactionalItems.deleteMany).not.toHaveBeenCalled();
    expect(transactionalItems.createMany).not.toHaveBeenCalled();
    expect(categoryUpdate).toHaveBeenCalledWith({
      where: { id: 'movie-rating' },
      data: { lastRefreshStatus: 'FAILED', lastRefreshError: 'Provider returned 2 usable items; at least 90 are required.' },
    });
    expect(lastGood.items).toHaveLength(100);
    expect(lastGood.revision).toBe(12);
    expect(lastGood.items).toEqual(lastGoodItems);
  });

  it.each([
    { minItems: 1, maxItems: 100 },
    { minItems: 101, maxItems: 100 },
    { minItems: 90, maxItems: 60, category: 'twitch-followers' },
  ])('validates minimums before provider access: %o', async ({ minItems, maxItems, category }) => {
    const fetch = vi.fn<FetchLike>(async () => { throw new Error('provider should not be called'); });
    const prisma = { category: { update: vi.fn() }, $transaction: vi.fn() } as unknown as PrismaClient;
    await expect(refreshCatalog(prisma, env(), {
      categories: [category ?? 'movie-rating'],
      minItems,
      maxItems,
      fetchImpl: fetch,
      now,
    })).rejects.toBeInstanceOf(RefreshValidationError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
