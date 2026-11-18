import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Env } from '../src/env';
import { createRoomsRouter } from '../src/rooms/routes';
import { errorHandler } from '../src/middleware/error-handler';
import { seedSyntheticFixtures } from '../prisma/seed';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, endRoom, joinRoom, leaveRoom, startRoom } from '../src/rooms/service';
import { createRoomFinalizer, RoomRuntime, type RoomSocket } from '../src/rooms/runtime';

const hasDb = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)('room attach cancellation during initialization', () => {
  let prisma: PrismaClient;
  const sessionIds: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient();
    await seedSyntheticFixtures(prisma);
  });

  afterAll(async () => {
    await prisma.gameResult.deleteMany({ where: { sessionId: { in: sessionIds } } });
    await prisma.gameSession.deleteMany({ where: { id: { in: sessionIds } } });
    await prisma.$disconnect();
  });

  for (const action of ['leave', 'end'] as const) {
    it(`projects cancelled state to an authorized guest when host ${action} wins initialization`, async () => {
      const host = await createRoom(prisma, {
        playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED',
      }, 7);
      sessionIds.push(host.sessionId);
      const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
      await startRoom(prisma, host.sessionId, hashToken(host.gameToken));

      let calls = 0;
      let release!: () => void;
      let signalReached!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const reached = new Promise<void>((resolve) => { signalReached = resolve; });
      const delayed = new Proxy(prisma, {
        get(target, prop) {
          if (prop === 'gameSession') {
            return new Proxy(target.gameSession, {
              get(client, key) {
                if (key === 'findUnique') {
                  return async (...args: Parameters<typeof client.findUnique>) => {
                    calls += 1;
                    if (calls === 2) { signalReached(); await gate; }
                    return client.findUnique(...args);
                  };
                }
                const value = Reflect.get(client, key);
                return typeof value === 'function' ? value.bind(client) : value;
              },
            });
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as PrismaClient;
      const events: Array<{ event: string; payload: unknown }> = [];
      const socket: RoomSocket = {
        id: `guest-${action}`,
        emit: (event, payload) => { events.push({ event, payload }); },
        disconnect: () => undefined,
      };
      const runtime = new RoomRuntime({ prisma: delayed, finalizer: { finalize: async () => undefined } });
      const attaching = runtime.attach(host.sessionId, hashToken(guest.gameToken), socket);
      try {
        await reached;
        if (action === 'leave') {
          const result = await leaveRoom(prisma, host.sessionId, hashToken(host.gameToken));
          runtime.closeRoom(host.sessionId, 'CANCELLED');
          runtime.disconnectActor(host.sessionId, result.actorId);
        } else {
          await endRoom(prisma, host.sessionId, hashToken(host.gameToken));
          runtime.closeRoom(host.sessionId, 'CANCELLED');
        }
      } finally {
        release();
      }
      await attaching;
      runtime.stop();
      expect(runtime.hasRoom(host.sessionId)).toBe(false);
      const projection = {
        sessionId: host.sessionId,
        status: 'CANCELLED', phase: 'CANCELLED',
        question: null, standings: null, roundResult: null,
        you: { actorId: guest.state.you.actorId, nickname: 'Guest' },
      };
      const attached = events.find(({ event }) => event === 'room:attached');
      expect(attached?.payload).toMatchObject({ state: projection });
      const states = events.filter(({ event }) => event === 'room:state');
      expect(states.length).toBeGreaterThan(0);
      expect(states.at(-1)?.payload).toMatchObject(projection);
      const endedStates = events
        .filter(({ event }) => event === 'room:ended')
        .map(({ payload }) => (payload as { state?: unknown }).state)
        .filter((state) => state !== undefined);
      expect(endedStates.length).toBeGreaterThan(0);
      for (const state of endedStates) {
        expect(state).toMatchObject(projection);
        expect(state).not.toHaveProperty('players');
        expect(state).not.toHaveProperty('you.isHost');
        expect(state).toHaveProperty('stateVersion');
      }
    });
  }
  it.each(['leave', 'end'] as const)('cancels FINALIZING before a finalizer can write scores via host %s', async (action) => {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    sessionIds.push(host.sessionId);
    const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    await startRoom(prisma, host.sessionId, hashToken(host.gameToken));
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { status: 'FINALIZING' } });
    if (action === 'leave') await leaveRoom(prisma, host.sessionId, hashToken(host.gameToken));
    else await endRoom(prisma, host.sessionId, hashToken(host.gameToken));
    await createRoomFinalizer(prisma).finalize({
      sessionId: host.sessionId,
      standings: [{ actorId: guest.state.you.actorId, nickname: 'Guest', score: 999, eliminated: false }],
      finishedAt: new Date(), credentialExpiresAt: new Date(Date.now() + 60_000),
    });
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId }, include: { results: true } });
    expect(session.status).toBe('CANCELLED');
    expect(session.results.every((row) => row.status === 'ABANDONED' && row.score === 0)).toBe(true);
  });

  it('does not close a finished runtime when the host ends an already finished room', async () => {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    sessionIds.push(host.sessionId);
    const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    await startRoom(prisma, host.sessionId, hashToken(host.gameToken));
    const runtime = new RoomRuntime({ prisma, finalizer: createRoomFinalizer(prisma) });
    const room = await runtime.ensureRoom(host.sessionId);
    expect(room).not.toBeNull();
    await createRoomFinalizer(prisma).finalize({
      sessionId: host.sessionId,
      standings: [host.state.you.actorId, guest.state.you.actorId].map((actorId) => ({ actorId, nickname: 'Player', score: 0, eliminated: false })),
      finishedAt: new Date(), credentialExpiresAt: new Date(Date.now() + 60_000),
    });
    const env = {
      nodeEnv: 'test', port: 0, databaseUrl: '', frontendOrigins: [], gameTokenTtlDays: 7,
      rateLimit: { windowMs: 60_000, max: 100_000, sessionMax: 100_000, answerMax: 100_000, readMax: 100_000 },
      logLevel: 'fatal', supabase: {}, trustProxy: 0, tmdbApiKey: undefined, providerKeys: {},
    } satisfies Env;
    const app = express();
    app.use(express.json());
    app.use('/rooms', createRoomsRouter({ prisma, env, roomRuntime: runtime }));
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/rooms/${host.sessionId}/end`, {
        method: 'POST', headers: { authorization: `Bearer ${host.gameToken}` },
      });
      expect(response.status).toBe(200);
      expect((await response.json() as { status: string }).status).toBe('FINISHED');
      expect(room!.terminalStatus).toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      runtime.stop();
    }
  });

  it('serializes host end behind finalization after the finalizer reads the room', async () => {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    sessionIds.push(host.sessionId);
    const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    await startRoom(prisma, host.sessionId, hashToken(host.gameToken));
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { status: 'FINALIZING' } });
    let release!: () => void;
    let signalReached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { signalReached = resolve; });
    const delayed = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (callback: (tx: unknown) => Promise<unknown>) => target.$transaction(async (tx) => {
            const wrapped = new Proxy(tx, {
              get(transaction, key) {
                if (key === 'gameSession') return new Proxy(transaction.gameSession, {
                  get(client, field) {
                    if (field === 'findUnique') return async (...args: Parameters<typeof client.findUnique>) => {
                      const result = await client.findUnique(...args);
                      signalReached();
                      await gate;
                      return result;
                    };
                    const value = Reflect.get(client, field);
                    return typeof value === 'function' ? value.bind(client) : value;
                  },
                });
                const value = Reflect.get(transaction, key);
                return typeof value === 'function' ? value.bind(transaction) : value;
              },
            });
            return callback(wrapped);
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const finalizing = createRoomFinalizer(delayed).finalize({
      sessionId: host.sessionId,
      standings: [{ actorId: guest.state.you.actorId, nickname: 'Guest', score: 999, eliminated: false }],
      finishedAt: new Date(), credentialExpiresAt: new Date(Date.now() + 60_000),
    });
    await reached;
    const ending = endRoom(prisma, host.sessionId, hashToken(host.gameToken));
    let outcome: string;
    try {
      outcome = await Promise.race([ending.then(() => 'ended'), new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 150))]);
    } finally {
      release();
    }
    await finalizing;
    const state = await ending;
    expect(outcome).toBe('waiting');
    expect(state.status).toBe('FINISHED');
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId }, include: { results: true } });
    expect(session.status).toBe('FINISHED');
    expect(session.results.find((row) => row.actorId === guest.state.you.actorId)).toMatchObject({ status: 'FINALIZED', score: 999 });
  });

});
