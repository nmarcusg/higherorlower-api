import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { GameRuntime } from '../src/games/runtime';
import { createPrismaFinalizer } from '../src/games/service';
import { CATEGORY_DEFINITIONS, isProviderConfigured } from '../src/catalog/definitions';
import { listCategories, seedCatalogDefinitions } from '../src/catalog/service';
import { seedSyntheticFixtures } from '../prisma/seed';
import { PrismaClient as Client } from '@prisma/client';

const hasDb = Boolean(process.env.DATABASE_URL);

const testEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: process.env.DATABASE_URL ?? '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: {
    windowMs: 60_000,
    max: 100_000,
    sessionMax: 100_000,
    answerMax: 100_000,
    readMax: 100_000,
  },
  logLevel: 'fatal',
  supabase: {},
  trustProxy: 0,
  tmdbApiKey: undefined,
  providerKeys: {},
};

const EXPECTED_IDS = [
  'movie-rating',
  'movie-release-date',
  'movie-gross-revenue',
  'game-rating',
  'game-player-count',
  'game-release-date',
  'youtube-subscribers',
  'twitch-followers',
  'music-album-count',
  'music-monthly-listeners',
  'music-album-release-date',
];

function hasNumericValue(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasNumericValue);
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'value' && typeof entry === 'number') return true;
    if (hasNumericValue(entry)) return true;
  }
  return false;
}

describe('category definitions (pure)', () => {
  it('has exactly the 11 stable IDs in a stable order', () => {
    expect(CATEGORY_DEFINITIONS).toHaveLength(11);
    expect(CATEGORY_DEFINITIONS.map((definition) => definition.id)).toEqual(EXPECTED_IDS);
    expect(new Set(CATEGORY_DEFINITIONS.map((definition) => definition.id)).size).toBe(11);
    const orders = CATEGORY_DEFINITIONS.map((definition) => definition.sortOrder);
    expect(new Set(orders).size).toBe(11);
  });

  it('declares complete metadata for every category', () => {
    for (const definition of CATEGORY_DEFINITIONS) {
      expect(definition.title.length).toBeGreaterThan(0);
      expect(definition.description.length).toBeGreaterThan(0);
      expect(definition.metricName.length).toBeGreaterThan(0);
      expect(definition.metricUnit.length).toBeGreaterThan(0);
      expect(definition.providerMetric.length).toBeGreaterThan(0);
      expect(definition.provenanceLabel.length).toBeGreaterThan(0);
    }
  });

  it('only claims adapters for the implemented TMDB/SteamSpy categories', () => {
    const withAdapters = CATEGORY_DEFINITIONS
      .filter((definition) => definition.adapter !== null)
      .map((definition) => definition.id);
    expect(withAdapters).toEqual([
      'movie-rating',
      'movie-release-date',
      'movie-gross-revenue',
      'game-rating',
      'game-player-count',
    ]);
  });

  it('keeps monthly listeners permanently unsupported', () => {
    const definition = CATEGORY_DEFINITIONS.find(
      (entry) => entry.id === 'music-monthly-listeners',
    );
    expect(definition?.adapter).toBeNull();
    expect(definition?.playsetId).toBeNull();
    expect(definition?.unsupportedReason).toMatch(/public provider API/i);
  });

  it('checks provider credentials without inventing them', () => {
    const tmdb = CATEGORY_DEFINITIONS.find((entry) => entry.id === 'movie-rating')!;
    const steamspy = CATEGORY_DEFINITIONS.find((entry) => entry.id === 'game-rating')!;
    const twitch = CATEGORY_DEFINITIONS.find((entry) => entry.id === 'twitch-followers')!;
    expect(isProviderConfigured(tmdb, testEnv)).toBe(false);
    expect(isProviderConfigured(steamspy, testEnv)).toBe(true);
    expect(isProviderConfigured(twitch, testEnv)).toBe(false);
    expect(
      isProviderConfigured(twitch, {
        ...testEnv,
        providerKeys: { twitchClientId: 'a', twitchClientSecret: 'b' },
      }),
    ).toBe(true);
  });
});

describe.skipIf(!hasDb)('category catalog API', () => {
  let prisma: PrismaClient;
  let runtime: GameRuntime;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    prisma = new Client();
    await seedSyntheticFixtures(prisma);
    runtime = new GameRuntime({
      finalizer: createPrismaFinalizer(prisma),
      sweepIntervalMs: 100_000,
    });
    const app = createApp({ env: testEnv, prisma, runtime });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterAll(async () => {
    runtime?.stop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  });

  it('initializes definitions idempotently without changing content or refresh state', async () => {
    const rollback = new Error('rollback catalog initialization test');
    await expect(prisma.$transaction(async (tx) => {
      const catalog = tx as unknown as PrismaClient;
      const refreshedAt = new Date('2026-01-02T03:04:05.000Z');
      await tx.category.update({
        where: { id: 'movie-rating' },
        data: { lastRefreshedAt: refreshedAt, lastRefreshStatus: 'FAILED', lastRefreshError: 'test failure' },
      });
      await tx.category.delete({ where: { id: 'music-monthly-listeners' } });
      const contentBefore = await tx.playset.findMany({
        orderBy: { id: 'asc' }, include: { items: { orderBy: { id: 'asc' } } },
      });
      expect(await seedCatalogDefinitions(catalog)).toBe(11);
      expect(await seedCatalogDefinitions(catalog)).toBe(11);
      expect(await tx.category.count({ where: { id: { in: EXPECTED_IDS } } })).toBe(11);
      expect(await tx.category.findUniqueOrThrow({ where: { id: 'movie-rating' } })).toMatchObject({
        lastRefreshedAt: refreshedAt, lastRefreshStatus: 'FAILED', lastRefreshError: 'test failure',
      });
      expect(await tx.playset.findMany({
        orderBy: { id: 'asc' }, include: { items: { orderBy: { id: 'asc' } } },
      })).toEqual(contentBefore);
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it('returns all 11 categories with explicit availability', async () => {
    const res = await fetch(`${baseUrl}/api/v1/categories`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      total: number;
      categories: Array<{ id: string; availability: string; playable: boolean }>;
    };
    expect(body.total).toBe(11);
    expect(body.categories.map((entry) => entry.id)).toEqual(EXPECTED_IDS);
    const byId = new Map(body.categories.map((entry) => [entry.id, entry]));
    expect(byId.get('movie-rating')).toMatchObject({ availability: 'DEGRADED', playable: true });
    expect(byId.get('game-rating')).toMatchObject({ availability: 'DEGRADED', playable: true });
    expect(byId.get('game-player-count')).toMatchObject({ availability: 'DEGRADED', playable: true });
    expect(byId.get('movie-release-date')).toMatchObject({ availability: 'UNAVAILABLE', playable: false });
    expect(byId.get('music-monthly-listeners')).toMatchObject({ availability: 'UNAVAILABLE', playable: false });
  });

  it('returns safe previews without numeric values', async () => {
    const res = await fetch(`${baseUrl}/api/v1/categories/movie-rating`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('"value"');
    const body = JSON.parse(text) as {
      availability: string;
      playable: boolean;
      preview: Array<{ id: string; name: string }>;
      synthetic: boolean;
    };
    expect(body.availability).toBe('DEGRADED');
    expect(body.playable).toBe(true);
    expect(body.synthetic).toBe(true);
    expect(body.preview.length).toBeGreaterThan(0);
    expect(hasNumericValue(body)).toBe(false);
  });

  it('returns a permanently unavailable category without previews', async () => {
    const res = await fetch(`${baseUrl}/api/v1/categories/music-monthly-listeners`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      availability: string;
      playable: boolean;
      preview: unknown[];
      unavailableReason: string;
    };
    expect(body.availability).toBe('UNAVAILABLE');
    expect(body.playable).toBe(false);
    expect(body.preview).toEqual([]);
    expect(body.unavailableReason).toMatch(/public provider API/i);
  });

  it('returns 404 for an unknown category', async () => {
    const res = await fetch(`${baseUrl}/api/v1/categories/not-a-category`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; requestId: string };
    expect(body.code).toBe('NOT_FOUND');
    expect(typeof body.requestId).toBe('string');
  });

  it('does not call a provider while reading the catalog', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('provider fetch must not run during catalog reads');
    };
    try {
      const page = await listCategories(prisma, testEnv);
      expect(page.total).toBe(11);
    } finally {
      globalThis.fetch = original;
    }
  });
});
