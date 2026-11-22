import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { categoryDefinition } from '../src/catalog/definitions';
import { GameRuntime } from '../src/games/runtime';
import { createSoloSession } from '../src/games/service';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, startRoom } from '../src/rooms/service';

// Run only against a disposable, migrated, empty database.
const enabled = Boolean(process.env.DATABASE_URL) && process.env.CACHED_GAMEPLAY_DB_TEST === '1';
describe.skipIf(!enabled)('Cached Twitch gameplay', () => {
  const definition = categoryDefinition('twitch-followers')!;
  const playsetId = definition.playsetId!;
  const prisma = new PrismaClient();
  const runtime = new GameRuntime({ finalizer: { finalize: async () => {} } });
  const sessions: string[] = [];
  let ownsFixture = false;

  beforeAll(async () => {
    const counts = await Promise.all([
      prisma.category.count(), prisma.playset.count(), prisma.playsetItem.count(),
      prisma.gameSession.count(), prisma.gameResult.count(),
    ]);
    if (counts.some(count => count !== 0) ||
      await prisma.playset.findUnique({ where: { id: playsetId } }) ||
      await prisma.category.findUnique({ where: { id: definition.id } })) {
      throw new Error('Cached gameplay test requires a disposable, empty database without the fixed fixture IDs.');
    }
    const { id, title, description, domain, valueKind, metricName, metricUnit, providerKey, providerMetric, providerUrl, provenanceLabel, sortOrder } = definition;
    await prisma.$transaction([
      prisma.category.create({ data: { id, title, description, domain, valueKind, metricName, metricUnit, providerKey, providerMetric, providerUrl, provenanceLabel, sortOrder, playsetId, lastRefreshedAt: new Date(), lastRefreshStatus: 'SUCCEEDED' } }),
      prisma.playset.create({ data: { id: playsetId, title, description, metricName, metricUnit, status: 'PUBLISHED', visibility: 'PUBLIC', items: { create: [1, 2, 3, 4, 5].map(value => ({ name: `Cached ${value}`, value, displayValue: `${value} followers`, sourceLabel: 'test fixture', sortOrder: value })) } } }),
    ]);
    ownsFixture = true;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    runtime.stop();
    try {
      if (ownsFixture) {
        await prisma.gameResult.deleteMany({ where: { sessionId: { in: sessions } } });
        await prisma.gameSession.deleteMany({ where: { id: { in: sessions } } });
        await prisma.playset.deleteMany({ where: { id: playsetId } });
        await prisma.category.deleteMany({ where: { id: definition.id } });
      }
    } finally { await prisma.$disconnect(); }
  });

  it('freezes separate snapshots for five concurrent solo games and a guest room without provider calls', async () => {
    const fetch = vi.fn(async () => { throw new Error('Unexpected provider request during gameplay'); });
    vi.stubGlobal('fetch', fetch);
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, async () => {
      const result = await createSoloSession(prisma, runtime, { playsetId, mode: 'CLASSIC' }, 7);
      sessions.push(result.sessionId);
      return result;
    }));
    const failed = attempts.find(attempt => attempt.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    const host = await createRoom(prisma, { playsetId, nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    sessions.push(host.sessionId);
    for (let guest = 1; guest <= 4; guest++) {
      await joinRoom(prisma, { code: host.roomCode, nickname: `Guest${guest}` }, 7);
    }
    await startRoom(prisma, host.sessionId, hashToken(host.gameToken));

    expect(new Set(sessions).size).toBe(6);
    const records = await prisma.gameSession.findMany({ where: { id: { in: sessions } }, include: { results: true } });
    expect(records).toHaveLength(6);
    for (const record of records) {
      const snapshot = record.snapshot as { playsetId: string; items: Array<{ name: string; value: number }> };
      expect(snapshot.playsetId).toBe(playsetId);
      expect(snapshot.items).toHaveLength(5);
      expect(new Set(snapshot.items.map(item => item.name)).size).toBe(5);
      expect(record.status).toBe('RUNNING');
      expect(record.results).toHaveLength(record.kind === 'ROOM' ? 5 : 1);
    }
    expect(attempts).toHaveLength(5);
    expect(fetch).not.toHaveBeenCalled();
  });
});
