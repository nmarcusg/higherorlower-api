import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { categoryDefinition } from '../src/catalog/definitions';
import { METRIC_MAX_AGE_MS } from '../src/catalog/freshness';
import { GameRuntime } from '../src/games/runtime';
import { createSoloSession } from '../src/games/service';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, startRoom } from '../src/rooms/service';

// Explicit opt-in: this test owns the fixed system identifiers in a disposable DB.
const enabled = Boolean(process.env.DATABASE_URL) && process.env.PROVIDER_FRESHNESS_DB_TEST === '1';
describe.skipIf(!enabled)('Volatile provider match freshness boundary', () => {
  const definition = categoryDefinition('twitch-followers')!;
  const playsetId = definition.playsetId!;
  const prisma = new PrismaClient();
  const runtime = new GameRuntime({ finalizer: { finalize: async () => {} } });
  const sessions: string[] = [];
  let ownsFixture = false;

  beforeAll(async () => {
    if (await prisma.playset.findUnique({ where: { id: playsetId } }) || await prisma.category.findUnique({ where: { id: definition.id } })) {
      throw new Error('Freshness test requires an isolated database without the Volatile provider fixture.');
    }
    const { id, title, description, domain, valueKind, metricName, metricUnit, providerKey, providerMetric, providerUrl, provenanceLabel, sortOrder } = definition;
    await prisma.category.create({ data: { id, title, description, domain, valueKind, metricName, metricUnit, providerKey, providerMetric, providerUrl, provenanceLabel, sortOrder, playsetId, lastRefreshedAt: new Date() } });
    ownsFixture = true;
    await prisma.playset.create({ data: { id: playsetId, title, description, metricName, metricUnit, status: 'PUBLISHED', visibility: 'PUBLIC', items: { create: [1, 2, 3, 4, 5].map((value) => ({ name: `Freshness ${value}`, value, displayValue: String(value), sourceLabel: 'freshness-test', sortOrder: value })) } } });
  });

  afterAll(async () => {
    if (ownsFixture) {
      await prisma.gameResult.deleteMany({ where: { sessionId: { in: sessions } } });
      await prisma.gameSession.deleteMany({ where: { id: { in: sessions } } });
      await prisma.playset.deleteMany({ where: { id: playsetId } });
      await prisma.category.deleteMany({ where: { id: definition.id } });
    }
    await prisma.$disconnect();
  });

  it('rejects stale solo, room creation, and lobby start without changing frozen games', async () => {
    const solo = await createSoloSession(prisma, runtime, { playsetId, mode: 'CLASSIC' }, 7);
    sessions.push(solo.sessionId);
    const host = await createRoom(prisma, { playsetId, nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    sessions.push(host.sessionId);
    await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    const before = await prisma.gameSession.findUniqueOrThrow({ where: { id: solo.sessionId } });
    await prisma.category.update({ where: { id: definition.id }, data: { lastRefreshedAt: new Date(Date.now() - METRIC_MAX_AGE_MS - 10_000) } });
    await expect(createSoloSession(prisma, runtime, { playsetId, mode: 'CLASSIC' }, 7)).rejects.toMatchObject({ statusCode: 404 });
    await expect(createRoom(prisma, { playsetId, nickname: 'Host', mode: 'PVP_SPEED' }, 7)).rejects.toMatchObject({ statusCode: 404 });
    await expect(startRoom(prisma, host.sessionId, hashToken(host.gameToken))).rejects.toMatchObject({ code: 'ROOM_CONTENT_UNAVAILABLE' });
    expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).status).toBe('LOBBY');
    expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: solo.sessionId } })).snapshot).toEqual(before.snapshot);
  });
});
