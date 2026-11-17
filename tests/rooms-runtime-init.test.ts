import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, startRoom } from '../src/rooms/service';
import { RoomRuntime, type RoomSocket } from '../src/rooms/runtime';
import { seedSyntheticFixtures } from '../prisma/seed';

const hasDb = Boolean(process.env.DATABASE_URL);

function socket(id: string): RoomSocket {
  return { id, emit: () => undefined, disconnect: () => undefined };
}

function delayedGameSessionReads(base: PrismaClient, delayCall: number): {
  prisma: PrismaClient;
  calls: () => number;
  release: () => void;
  reached: () => Promise<void>;
} {
  let calls = 0;
  let release!: () => void;
  let reachedResolve!: () => void;
  const reached = new Promise<void>((resolve) => {
    reachedResolve = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prisma = new Proxy(base, {
    get(target, prop) {
      if (prop === 'gameSession') {
        return new Proxy(target.gameSession, {
          get(sessionClient, sessionProp) {
            if (sessionProp === 'findUnique') {
              return async (...args: Parameters<typeof sessionClient.findUnique>) => {
                calls += 1;
                if (calls === delayCall) {
                  reachedResolve();
                  await gate;
                }
                return sessionClient.findUnique(...args);
              };
            }
            const value = Reflect.get(sessionClient, sessionProp);
            return typeof value === 'function' ? value.bind(sessionClient) : value;
          },
        });
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as PrismaClient;
  return { prisma, calls: () => calls, release, reached: () => reached };
}

describe.skipIf(!hasDb)('room runtime initialization', () => {
  let prisma: PrismaClient;
  const sessionIds: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient();
    await seedSyntheticFixtures(prisma);
  });

  afterAll(async () => {
    if (sessionIds.length > 0) {
      await prisma.gameResult.deleteMany({ where: { sessionId: { in: sessionIds } } });
      await prisma.gameSession.deleteMany({ where: { id: { in: sessionIds } } });
    }
    await prisma.$disconnect();
  });

  async function runningRoom(): Promise<{ sessionId: string; actorId: string }> {
    const host = await createRoom(
      prisma,
      { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' },
      7,
    );
    sessionIds.push(host.sessionId);
    await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    await startRoom(prisma, host.sessionId, hashToken(host.gameToken));
    return { sessionId: host.sessionId, actorId: host.state.you.actorId };
  }

  it('shares one engine and preserves membership across concurrent callers', async () => {
    const room = await runningRoom();
    const delayed = delayedGameSessionReads(prisma, 1);
    const runtime = new RoomRuntime({
      prisma: delayed.prisma,
      finalizer: { finalize: async () => undefined },
      sweepIntervalMs: 100_000,
    });

    const first = runtime.ensureRoom(room.sessionId);
    const second = runtime.ensureRoom(room.sessionId);
    delayed.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).toBe(b);
    expect(a?.engine).toBe(b?.engine);
    expect(delayed.calls()).toBeLessThanOrEqual(2);

    a!.sockets.set(room.actorId, socket('preserved'));
    const again = await runtime.ensureRoom(room.sessionId);
    expect(again).toBe(a);
    expect(again!.sockets.get(room.actorId)?.id).toBe('preserved');
    runtime.stop();
  });

  it('clears a failed initialization so a later call can retry', async () => {
    const room = await runningRoom();
    let failFirst = true;
    const proxy = new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'gameSession') {
          return new Proxy(target.gameSession, {
            get(sessionClient, sessionProp) {
              if (sessionProp === 'findUnique') {
                return async (...args: Parameters<typeof sessionClient.findUnique>) => {
                  if (failFirst) {
                    failFirst = false;
                    throw new Error('transient initialization failure');
                  }
                  return sessionClient.findUnique(...args);
                };
              }
              const value = Reflect.get(sessionClient, sessionProp);
              return typeof value === 'function' ? value.bind(sessionClient) : value;
            },
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const runtime = new RoomRuntime({
      prisma: proxy,
      finalizer: { finalize: async () => undefined },
      sweepIntervalMs: 100_000,
    });

    await expect(runtime.ensureRoom(room.sessionId)).rejects.toThrow(/transient/);
    expect(runtime.hasRoom(room.sessionId)).toBe(false);
    const retried = await runtime.ensureRoom(room.sessionId);
    expect(retried).not.toBeNull();
    expect(runtime.hasRoom(room.sessionId)).toBe(true);
    runtime.stop();
  });

  it('does not resurrect a room cancelled during initialization', async () => {
    const room = await runningRoom();
    // Delay the second game session read (the post-load status check).
    const delayed = delayedGameSessionReads(prisma, 2);
    const runtime = new RoomRuntime({
      prisma: delayed.prisma,
      finalizer: { finalize: async () => undefined },
      sweepIntervalMs: 100_000,
    });

    const pending = runtime.ensureRoom(room.sessionId);
    await delayed.reached();
    await prisma.gameSession.update({
      where: { id: room.sessionId },
      data: { status: 'CANCELLED', finishedAt: new Date() },
    });
    runtime.closeRoom(room.sessionId, 'CANCELLED');
    delayed.release();

    await expect(pending).resolves.toBeNull();
    expect(runtime.hasRoom(room.sessionId)).toBe(false);
    const retry = await runtime.ensureRoom(room.sessionId);
    expect(retry).toBeNull();
    expect(runtime.hasRoom(room.sessionId)).toBe(false);
    runtime.stop();
  });
});
