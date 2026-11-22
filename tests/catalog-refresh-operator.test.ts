import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../src/env';
import type { FetchLike } from '../src/catalog/adapters';
import { refreshCatalog } from '../src/catalog/refresh';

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
    tmdbApiKey: 'test-key',
    providerKeys: {},
  };
}

describe('operator refresh safeguards', () => {
  it('reports the validated 200-item dry-run count without writing', async () => {
    const transaction = vi.fn();
    const fetcher: FetchLike = async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total_pages: 20,
          results: Array.from({ length: 20 }, (_, index) => {
            const id = (page - 1) * 20 + index + 1;
            return { id, title: `Movie ${id}`, vote_average: 5 + (id % 5), release_date: '2020-01-01' };
          }),
        }),
      };
    };
    const prisma = {
      playset: { findUnique: vi.fn(async () => null) },
      category: { update: vi.fn() },
      $transaction: transaction,
    } as unknown as PrismaClient;

    const [outcome] = await refreshCatalog(prisma, env(), {
      categories: ['movie-rating'],
      maxItems: 200,
      dryRun: true,
      fetchImpl: fetcher,
      now: Date.parse('2026-11-23T00:00:00.000Z'),
    });

    expect(outcome).toMatchObject({ action: 'would-create', itemCount: 200, duplicatesRemoved: 0 });
    expect(prisma.playset.findUnique).toHaveBeenCalledOnce();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('preserves last-good playset content when a forced provider refresh fails', async () => {
    const lastGood = {
      id: 'system-movies',
      revision: 7,
      items: [{ name: 'Last Good Movie', value: 8, sourceLabel: 'TMDB popular titles' }],
    };
    const transaction = vi.fn();
    const playset = {
      findUnique: vi.fn(async () => lastGood),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    };
    const categoryUpdate = vi.fn();
    const prisma = {
      playset,
      category: { update: categoryUpdate },
      $transaction: transaction,
    } as unknown as PrismaClient;
    const failing: FetchLike = async () => ({ ok: false, status: 503, json: async () => ({}) });

    const [outcome] = await refreshCatalog(prisma, env(), {
      categories: ['movie-rating'],
      force: true,
      fetchImpl: failing,
      now: Date.parse('2026-11-23T00:00:00.000Z'),
    });

    expect(outcome).toMatchObject({ action: 'failed', itemCount: 0, reason: 'Provider request failed with status 503.' });
    expect(categoryUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastRefreshStatus: 'FAILED' }) }));
    expect(transaction).not.toHaveBeenCalled();
    expect(playset.upsert).not.toHaveBeenCalled();
    expect(playset.deleteMany).not.toHaveBeenCalled();
    expect(playset.createMany).not.toHaveBeenCalled();
    expect(lastGood).toEqual({
      id: 'system-movies',
      revision: 7,
      items: [{ name: 'Last Good Movie', value: 8, sourceLabel: 'TMDB popular titles' }],
    });
  });
});
