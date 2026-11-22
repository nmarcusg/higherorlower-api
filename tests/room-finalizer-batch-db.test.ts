import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { seedSyntheticFixtures } from '../prisma/seed';
import { createRoom } from '../src/rooms/service';
import { createRoomFinalizer } from '../src/rooms/runtime';

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)('room finalizer batch', () => {
  let prisma: PrismaClient;
  const sessionIds: string[] = [];
  beforeAll(async () => {
    prisma = new PrismaClient();
    await seedSyntheticFixtures(prisma);
  });
  afterAll(async () => {
    await prisma.gameSession.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  async function room() {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    sessionIds.push(host.sessionId);
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { status: 'FINALIZING' } });
    return host;
  }

  it('persists distinct standings while retaining inactive results and first duplicate', async () => {
    const host = await room();
    const initialExpiry = new Date('2030-01-01T00:00:00Z');
    await prisma.gameResult.createMany({ data: Array.from({ length: 35 }, (_, i) => ({
      sessionId: host.sessionId, actorId: `actor-${i}`, nickname: `Player ${i}`,
      tokenHash: `token-${i}`, credentialExpiresAt: initialExpiry,
      status: i === 34 ? 'ABANDONED' as const : 'ACTIVE' as const, score: i === 34 ? 17 : 0,
    })) });
    const standings = Array.from({ length: 35 }, (_, i) => ({
      actorId: `actor-${i}`, nickname: `Player ${i}`, score: i * 11,
      eliminated: i % 2 === 0, maxStreak: i + 1, finalHp: i % 3 === 0 ? null : i,
      eliminationReason: i % 2 === 0 ? `reason-${i}` : null,
    }));
    await prisma.gameResult.create({ data: { sessionId: host.sessionId, actorId: 'spectator',
      nickname: 'Watcher', tokenHash: 'watch-token', credentialExpiresAt: initialExpiry,
      role: 'SPECTATOR', status: 'ACTIVE' } });
    const finishedAt = new Date('2031-01-02T03:04:05Z');
    const credentialExpiresAt = new Date('2031-01-03T03:04:05Z');
    await createRoomFinalizer(prisma).finalize({ sessionId: host.sessionId,
      standings: [...standings, { ...standings[0], score: 999 }], finishedAt, credentialExpiresAt });
    const results = await prisma.gameResult.findMany({ where: { sessionId: host.sessionId } });
    for (const [i, standing] of standings.entries()) {
      const result = results.find((row) => row.actorId === standing.actorId)!;
      if (i === 34) {
        expect(result).toMatchObject({ status: 'ABANDONED', score: 17, credentialExpiresAt: initialExpiry, finishedAt: null });
      } else {
        expect(result).toMatchObject({ status: 'FINALIZED', score: standing.score, eliminated: standing.eliminated,
          maxStreak: standing.maxStreak, finalHp: standing.finalHp, eliminationReason: standing.eliminationReason,
          finishedAt, credentialExpiresAt });
      }
    }
    expect(results.find((result) => result.actorId === 'spectator')).toMatchObject({
      status: 'FINALIZED', role: 'SPECTATOR', score: 0, eliminated: false, finishedAt, credentialExpiresAt,
    });
    expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).status).toBe('FINISHED');
  });

  it('rolls back the session and all player results if the batch fails', async () => {
    const host = await room();
    await expect(createRoomFinalizer(prisma).finalize({ sessionId: host.sessionId,
      standings: [{ actorId: host.state.you.actorId, nickname: 'Host', score: 2 ** 40, eliminated: false }],
      finishedAt: new Date(), credentialExpiresAt: new Date(),
    })).rejects.toThrow();
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId }, include: { results: true } });
    expect(session.status).toBe('FINALIZING');
    expect(session.results).toHaveLength(1);
    expect(session.results[0]).toMatchObject({ status: 'ACTIVE', score: 0, finishedAt: null });
  });
});
