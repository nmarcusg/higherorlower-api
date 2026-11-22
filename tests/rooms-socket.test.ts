import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import { PrismaClient as Client } from '@prisma/client';
import { Server as SocketServer } from 'socket.io';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { GameRuntime } from '../src/games/runtime';
import { createPrismaFinalizer } from '../src/games/service';
import { seedSyntheticFixtures } from '../prisma/seed';
import { createRoomFinalizer, RoomRuntime } from '../src/rooms/runtime';
import { attachRoomSockets } from '../src/rooms/socket';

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

interface RoomState {
  sessionId: string;
  roomCode: string;
  status: string;
  you: { actorId: string; nickname: string };
}

interface RoomCredential {
  sessionId: string;
  roomCode: string;
  gameToken: string;
  state: RoomState;
}

interface EngineState {
  sessionId: string;
  mode: string;
  rulesVersion: string;
  status: string;
  phase: string;
  roundNumber: number;
  totalRounds: number;
  stateVersion: number;
  serverNow: number;
  question: {
    id: string;
    left: { id: string; name: string; displayValue: string };
    right: { id: string; name: string; displayValue?: string; value?: number };
    closesAt: number;
    correctChoice?: 'HIGHER' | 'LOWER';
  } | null;
  you: {
    actorId: string;
    nickname: string;
    submitted: boolean;
    score?: number;
    hp?: number;
    streak?: number;
    eliminated?: boolean;
  };
  standings: Array<{ actorId: string; score: number }> | null;
  roundResult: { correctChoice: 'HIGHER' | 'LOWER'; answers: unknown[] } | null;
}

function once<T>(socket: ClientSocket, event: string, timeoutMs = 5_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload: T): void => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event} ack`)), 5_000);
    socket.emit(event, payload, (ack: T) => {
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

function connect(baseUrl: string, sessionId: string, gameToken: string): ClientSocket {
  return ioClient(baseUrl, {
    auth: { sessionId, gameToken },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });
}

function connectError(baseUrl: string, sessionId: string, gameToken: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      auth: { sessionId, gameToken },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      timeout: 5_000,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('timeout waiting for connect_error'));
    }, 6_000);
    socket.on('connect_error', (err: Error) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve(err.message);
    });
    socket.on('connect', () => {
      clearTimeout(timer);
      socket.disconnect();
      reject(new Error('unexpected socket connection'));
    });
  });
}

describe.skipIf(!hasDb)('Socket.IO shared-round speed room', () => {
  let prisma: PrismaClient;
  let gameRuntime: GameRuntime;
  let roomRuntime: RoomRuntime;
  let server: Server;
  let io: SocketServer;
  let baseUrl: string;

  const headers = { 'content-type': 'application/json' };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}`, ...headers });

  beforeAll(async () => {
    prisma = new Client();
    await prisma.gameResult.deleteMany({ where: { session: { kind: 'ROOM' } } });
    await prisma.gameSession.deleteMany({ where: { kind: 'ROOM' } });
    await seedSyntheticFixtures(prisma);

    gameRuntime = new GameRuntime({
      finalizer: { finalize: async () => undefined },
      sweepIntervalMs: 100_000,
    });
    roomRuntime = new RoomRuntime({
      prisma,
      finalizer: createRoomFinalizer(prisma),
      credentialTtlMs: 7 * 86_400_000,
      sweepIntervalMs: 20,
      random: () => 0.37,
    });
    const app = createApp({ env: testEnv, prisma, runtime: gameRuntime, roomRuntime });
    server = createServer(app);
    io = new SocketServer(server);
    attachRoomSockets(io, { prisma, runtime: roomRuntime });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    roomRuntime.start();
  }, 30_000);

  afterAll(async () => {
    roomRuntime?.stop();
    io?.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    gameRuntime?.stop();
    await prisma.gameResult.deleteMany({ where: { session: { kind: 'ROOM' } } });
    await prisma.gameSession.deleteMany({ where: { kind: 'ROOM' } });
    await prisma.$disconnect();
  });

  async function post(path: string, body: unknown, token?: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: token ? bearer(token) : headers,
      body: JSON.stringify(body),
    });
  }

  async function createAndJoin(mode = 'PVP_SPEED'): Promise<{
    host: RoomCredential;
    guest: RoomCredential;
  }> {
    const hostRes = await post('/api/v1/rooms', {
      playsetId: 'system-movies',
      nickname: 'Host',
      mode,
    });
    expect(hostRes.status).toBe(201);
    const host = (await hostRes.json()) as RoomCredential;
    const guestRes = await post('/api/v1/rooms/join', {
      code: host.roomCode,
      nickname: 'Guest',
    });
    expect(guestRes.status).toBe(200);
    const guest = (await guestRes.json()) as RoomCredential;
    return { host, guest };
  }

  async function shorten(roomId: string): Promise<void> {
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: roomId } });
    await prisma.gameSession.update({
      where: { id: roomId },
      data: {
        settings: {
          ...(session.settings as Record<string, unknown>),
          countdownMs: 800,
          roundCount: 2,
          roundDurationMs: 300,
          revealDurationMs: 100,
        },
      },
    });
  }

  async function start(host: RoomCredential): Promise<void> {
    await shorten(host.sessionId);
    const res = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(res.status).toBe(200);
    expect(((await res.json()) as RoomState).status).toBe('RUNNING');
  }

  async function waitForLobbyHost(sessionId: string, actorId: string): Promise<void> {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const session = await prisma.gameSession.findUnique({ where: { id: sessionId }, select: { hostActorId: true } });
      if (session?.hostActorId === actorId) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('timed out waiting for lobby host transfer');
  }

  it('keeps the host when a guest socket attaches first, then transfers immediately on host disconnect', async () => {
    const { host, guest: firstGuest } = await createAndJoin();
    const secondGuestRes = await post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'Second Guest' });
    expect(secondGuestRes.status).toBe(200);
    const secondGuest = await secondGuestRes.json() as RoomCredential;
    let firstSocket: ClientSocket | undefined;
    let secondSocket: ClientSocket | undefined;
    let hostSocket: ClientSocket | undefined;
    try {
      // Guests may connect before the host has opened its socket. That is not
      // evidence the host disconnected and must not transfer ownership.
      firstSocket = connect(baseUrl, firstGuest.sessionId, firstGuest.gameToken);
      await once(firstSocket, 'room:attached');
      secondSocket = connect(baseUrl, secondGuest.sessionId, secondGuest.gameToken);
      await once(secondSocket, 'room:attached');
      hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
      await once(hostSocket, 'room:attached');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).hostActorId)
        .toBe(host.state.you.actorId);

      const hostDisconnected = once(hostSocket, 'disconnect');
      hostSocket.disconnect();
      await hostDisconnected;
      await waitForLobbyHost(host.sessionId, firstGuest.state.you.actorId);
    } finally {
      firstSocket?.disconnect(); secondSocket?.disconnect(); hostSocket?.disconnect();
    }
  }, 15_000);

  it('keeps a confirmed host-loss marker until a guest connects later', async () => {
    const { host, guest } = await createAndJoin();
    let hostSocket: ClientSocket | undefined;
    let guestSocket: ClientSocket | undefined;
    try {
      hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
      await once(hostSocket, 'room:attached');
      const disconnected = once(hostSocket, 'disconnect');
      hostSocket.disconnect();
      await disconnected;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).hostActorId)
        .toBe(host.state.you.actorId);

      guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
      await once(guestSocket, 'room:attached');
      await waitForLobbyHost(host.sessionId, guest.state.you.actorId);
    } finally {
      hostSocket?.disconnect(); guestSocket?.disconnect();
    }
  }, 15_000);

  it('elects a connected guest after an explicit host leave even when nobody was connected at leave time', async () => {
    const { host, guest } = await createAndJoin();
    const left = await post(`/api/v1/rooms/${host.sessionId}/leave`, {}, host.gameToken);
    expect(left.status).toBe(200);
    let guestSocket: ClientSocket | undefined;
    try {
      guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
      await once(guestSocket, 'room:attached');
      await waitForLobbyHost(host.sessionId, guest.state.you.actorId);
    } finally {
      guestSocket?.disconnect();
    }
  }, 15_000);

  it('does not apply a stale detach transfer when the host reconnects before the locked DB update', async () => {
    const { host, guest } = await createAndJoin();
    let hostSocket: ClientSocket | undefined;
    let guestSocket: ClientSocket | undefined;
    const internals = roomRuntime as unknown as { prisma: PrismaClient };
    const realPrisma = internals.prisma;
    let reachedTransferRead!: () => void;
    let releaseTransferRead!: () => void;
    const transferReadReached = new Promise<void>((resolve) => { reachedTransferRead = resolve; });
    const transferReadGate = new Promise<void>((resolve) => { releaseTransferRead = resolve; });
    let gateOnce = true;
    const delayedPrisma = new Proxy(prisma, {
      get(target, property) {
        if (property === '$transaction') {
          return (callback: (tx: unknown) => Promise<unknown>, ...args: unknown[]) =>
            (target.$transaction as (...values: unknown[]) => Promise<unknown>)(async (tx: unknown) => {
              const delayedTx = new Proxy(tx as object, {
                get(txTarget, txProperty) {
                  if (txProperty !== 'gameSession') {
                    const value = Reflect.get(txTarget, txProperty, txTarget);
                    return typeof value === 'function' ? value.bind(txTarget) : value;
                  }
                  const model = Reflect.get(txTarget, txProperty, txTarget) as object;
                  return new Proxy(model, {
                    get(modelTarget, method) {
                      const value = Reflect.get(modelTarget, method, modelTarget);
                      if (!['findUnique', 'findUniqueOrThrow'].includes(String(method)) || typeof value !== 'function') return value;
                      return async (...queryArgs: unknown[]) => {
                        const row = await value.apply(modelTarget, queryArgs);
                        const query = queryArgs[0] as { include?: { results?: unknown } } | undefined;
                        if (gateOnce && query?.include?.results) {
                          gateOnce = false;
                          reachedTransferRead();
                          await transferReadGate;
                        }
                        return row;
                      };
                    },
                  });
                },
              });
              return callback(delayedTx);
            }, ...args);
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    try {
      internals.prisma = delayedPrisma;
      hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
      guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
      await Promise.all([once(hostSocket, 'room:attached'), once(guestSocket, 'room:attached')]);

      hostSocket.disconnect();
      await transferReadReached;
      hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
      await once(hostSocket, 'room:attached');
      releaseTransferRead();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).hostActorId)
        .toBe(host.state.you.actorId);
    } finally {
      releaseTransferRead();
      internals.prisma = realPrisma;
      hostSocket?.disconnect(); guestSocket?.disconnect();
    }
  }, 15_000);

  async function shortenRace(roomId: string): Promise<void> {
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: roomId } });
    await prisma.gameSession.update({
      where: { id: roomId },
      data: {
        settings: {
          ...(session.settings as Record<string, unknown>),
          countdownMs: 500,
          matchDurationMs: 1_200,
          feedbackDelayMs: 100,
          roundCount: 0,
          roundDurationMs: 0,
          revealDurationMs: 0,
        },
      },
    });
  }

  async function shortenFinal(
    roomId: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: roomId } });
    await prisma.gameSession.update({
      where: { id: roomId },
      data: {
        settings: {
          ...(session.settings as Record<string, unknown>),
          countdownMs: 800,
          roundCount: 1,
          roundDurationMs: 300,
          revealDurationMs: 500,
          ...extra,
        },
      },
    });
  }

  async function correctChoice(state: EngineState): Promise<'HIGHER' | 'LOWER'> {
    const ids = [state.question!.left.id, state.question!.right.id];
    const rows = await prisma.playsetItem.findMany({ where: { id: { in: ids } } });
    const left = rows.find((row) => row.id === state.question!.left.id);
    const right = rows.find((row) => row.id === state.question!.right.id);
    if (!left || !right) throw new Error('missing items');
    return Number(right.value) > Number(left.value) ? 'HIGHER' : 'LOWER';
  }

  it('runs shared rounds with private acceptance, synchronized reveal and saved results', async () => {
    const { host, guest } = await createAndJoin();
    await start(host);

    const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
    const guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
    try {
      await Promise.all([
        once<unknown>(hostSocket, 'room:attached'),
        once<unknown>(guestSocket, 'room:attached'),
      ]);

      const [hostOpen, guestOpen] = await Promise.all([
        once<EngineState>(hostSocket, 'round:opened'),
        once<EngineState>(guestSocket, 'round:opened'),
      ]);
      expect(hostOpen.mode).toBe('PVP_SPEED');
      expect(hostOpen.rulesVersion).toBe('pvp-speed-1.1.0');
      expect(hostOpen.question?.id).toBe(guestOpen.question?.id);
      expect(hostOpen.question?.closesAt).toBe(guestOpen.question?.closesAt);
      expect(hostOpen.question?.right).not.toHaveProperty('value');
      expect(hostOpen.standings).toBeNull();

      const round1RevealHost = once<EngineState>(hostSocket, 'round:reveal');
      const round1RevealGuest = once<EngineState>(guestSocket, 'round:reveal');
      const round2OpenHost = once<EngineState>(hostSocket, 'round:opened');
      const round2OpenGuest = once<EngineState>(guestSocket, 'round:opened');
      const endedHost = once<{ status: string; standings: unknown[] }>(hostSocket, 'room:ended');
      const endedGuest = once<{ status: string; standings: unknown[] }>(guestSocket, 'room:ended');

      const hostChoice = await correctChoice(hostOpen);
      const guestWrong = hostChoice === 'HIGHER' ? 'LOWER' : 'HIGHER';
      const hostAck = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', {
        questionId: hostOpen.question!.id,
        choice: hostChoice,
        requestId: 'h1',
      });
      expect(hostAck.ok).toBe(true);
      expect(hostAck).not.toHaveProperty('correct');
      expect(hostAck).not.toHaveProperty('points');
      expect(hostAck.submitted).toBe(true);

      const guestAck = await emitAck<Record<string, unknown>>(guestSocket, 'room:answer', {
        questionId: guestOpen.question!.id,
        choice: guestWrong,
        requestId: 'g1',
      });
      expect(guestAck.ok).toBe(true);

      const duplicate = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', {
        questionId: hostOpen.question!.id,
        choice: hostChoice,
        requestId: 'h1',
      });
      expect(duplicate.ok).toBe(true);
      expect(duplicate.stateVersion).toBe(hostAck.stateVersion);

      const [revealHost, revealGuest] = await Promise.all([round1RevealHost, round1RevealGuest]);
      expect(revealHost.question?.correctChoice).toBe(hostChoice);
      expect(revealGuest.question?.correctChoice).toBe(hostChoice);
      expect(revealHost.question?.right.value).toBe(revealGuest.question?.right.value);
      expect(revealHost.standings?.[0]?.actorId).toBe(host.state.you.actorId);
      expect(revealHost.roundResult?.answers).toHaveLength(2);
      expect(revealGuest.you.submitted).toBe(true);

      const [round2Host, round2Guest] = await Promise.all([round2OpenHost, round2OpenGuest]);
      expect(round2Host.roundNumber).toBe(2);
      expect(round2Host.question?.id).toBe(round2Guest.question?.id);
      const hostChoice2 = await correctChoice(round2Host);
      await emitAck(hostSocket, 'room:answer', {
        questionId: round2Host.question!.id,
        choice: hostChoice2,
        requestId: 'h2',
      });
      await emitAck(guestSocket, 'room:answer', {
        questionId: round2Guest.question!.id,
        choice: hostChoice2 === 'HIGHER' ? 'LOWER' : 'HIGHER',
        requestId: 'g2',
      });

      const [endedH, endedG] = await Promise.all([endedHost, endedGuest]);
      expect(endedH.status).toBe('FINISHED');
      expect(endedG.status).toBe('FINISHED');
      expect(endedH.standings).toHaveLength(2);

      const session = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });
      expect(session.status).toBe('FINISHED');
      expect(session.finishedAt).not.toBeNull();
      expect(session.results.every((result) => result.status === 'FINALIZED')).toBe(true);
      const hostResult = session.results.find((result) => result.actorId === host.state.you.actorId);
      const guestResult = session.results.find((result) => result.actorId === guest.state.you.actorId);
      expect(hostResult?.score).toBeGreaterThan(guestResult?.score ?? -1);
    } finally {
      hostSocket.disconnect();
      guestSocket.disconnect();
    }
  }, 20_000);

  it('runs PVP_SCORE_RACE with independent private questions', async () => {
    const { host, guest } = await createAndJoin('PVP_SCORE_RACE');
    await shortenRace(host.sessionId);
    const startRes = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(startRes.status).toBe(200);

    const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
    const guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
    try {
      await Promise.all([
        once<unknown>(hostSocket, 'room:attached'),
        once<unknown>(guestSocket, 'room:attached'),
      ]);
      const [hostQuestion, guestQuestion] = await Promise.all([
        once<EngineState>(hostSocket, 'question:advanced'),
        once<EngineState>(guestSocket, 'question:advanced'),
      ]);
      expect(hostQuestion.mode).toBe('PVP_SCORE_RACE');
      expect(hostQuestion.rulesVersion).toBe('pvp-score-race-1.1.0');
      expect(hostQuestion.question?.id).not.toBe(guestQuestion.question?.id);
      expect(hostQuestion.question?.right).not.toHaveProperty('value');

      const standings = once<{ standings: Array<{ actorId: string; score: number }> }>(
        guestSocket,
        'standings:updated',
      );
      const endedHost = once<{ status: string }>(hostSocket, 'room:ended');
      const endedGuest = once<{ status: string }>(guestSocket, 'room:ended');

      const hostChoice = await correctChoice(hostQuestion);
      const hostAck = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', {
        questionId: hostQuestion.question!.id,
        choice: hostChoice,
        requestId: 'race-h1',
      });
      expect(hostAck).toMatchObject({ ok: true, correct: true, points: 1, score: 1 });
      const publicStandings = await standings;
      expect(publicStandings.standings.find((row) => row.actorId === host.state.you.actorId)?.score).toBe(1);

      const guestChoice = await correctChoice(guestQuestion);
      const guestAck = await emitAck<Record<string, unknown>>(guestSocket, 'room:answer', {
        questionId: guestQuestion.question!.id,
        choice: guestChoice === 'HIGHER' ? 'LOWER' : 'HIGHER',
        requestId: 'race-g1',
      });
      expect(guestAck).toMatchObject({ ok: true, correct: false, points: 0, score: 0 });

      const [endedH] = await Promise.all([endedHost, endedGuest]);
      expect(endedH.status).toBe('FINISHED');
      const session = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });
      expect(session.status).toBe('FINISHED');
      const hostResult = session.results.find((result) => result.actorId === host.state.you.actorId);
      const guestResult = session.results.find((result) => result.actorId === guest.state.you.actorId);
      expect(hostResult).toMatchObject({ status: 'FINALIZED', score: 1 });
      expect(guestResult).toMatchObject({ status: 'FINALIZED', score: 0 });
    } finally {
      hostSocket.disconnect();
      guestSocket.disconnect();
    }
  }, 20_000);

  it('reports streak and HP modes through live socket state', async () => {
    for (const mode of ['PVP_SPEED_STREAK', 'PVP_SPEED_HP'] as const) {
      const { host } = await createAndJoin(mode);
      await shorten(host.sessionId);
      const startRes = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
      expect(startRes.status).toBe(200);
      const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
      try {
        await once<unknown>(hostSocket, 'room:attached');
        const opened = await once<EngineState>(hostSocket, 'round:opened');
        expect(opened.mode).toBe(mode);
        expect(opened.rulesVersion).toBe(
          mode === 'PVP_SPEED_STREAK' ? 'pvp-speed-streak-1.1.0' : 'pvp-speed-hp-1.1.0',
        );
      } finally {
        hostSocket.disconnect();
        await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken);
      }
    }
  }, 20_000);

  it('serves an accepted HP receipt after elimination, finalization and reconnect', async () => {
    const { host, guest } = await createAndJoin('PVP_SPEED_HP');
    await shortenFinal(host.sessionId, { maxHp: 25, wrongDamage: 25 });
    const startRes = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(startRes.status).toBe(200);

    const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
    const guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
    let reconnected: ClientSocket | undefined;
    try {
      await Promise.all([
        once<unknown>(hostSocket, 'room:attached'),
        once<unknown>(guestSocket, 'room:attached'),
      ]);
      const opened = await once<EngineState>(hostSocket, 'round:opened');
      const correct = await correctChoice(opened);
      const wrong = correct === 'HIGHER' ? 'LOWER' : 'HIGHER';
      const request = {
        questionId: opened.question!.id,
        choice: wrong,
        requestId: 'hp-lost-ack',
      };

      const acceptedEvent = once<Record<string, unknown>>(hostSocket, 'answer:accepted');
      hostSocket.emit('room:answer', request);
      const original = await acceptedEvent;
      const reveal = await once<EngineState>(hostSocket, 'round:reveal');
      expect(reveal.you.eliminated).toBe(true);
      expect(reveal.you.hp).toBe(0);

      const ended = once<{ status: string }>(hostSocket, 'room:ended');
      const retry = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', request);
      expect(retry).toMatchObject({
        ok: true,
        accepted: true,
        questionId: request.questionId,
        requestId: request.requestId,
      });
      const { ok: _ok, ...retryReceipt } = retry;
      expect(retryReceipt).toEqual(original);

      const resync = await emitAck<{ ok: boolean; state: EngineState }>(
        hostSocket,
        'room:resync',
        {},
      );
      expect(resync.state.you).toMatchObject({ hp: 0, eliminated: true, score: reveal.you.score });

      const newRequest = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', {
        ...request,
        requestId: 'hp-new-before-end',
      });
      expect(newRequest.ok).toBe(false);
      expect((newRequest.error as { code: string }).code).toBe('ELIMINATED');

      await ended;
      const afterEnd = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', request);
      expect(afterEnd).toMatchObject({ ok: true, accepted: true });
      const { ok: _afterOk, ...afterEndReceipt } = afterEnd;
      expect(afterEndReceipt).toEqual(original);

      const newAfterEnd = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', {
        ...request,
        requestId: 'hp-new-after-end',
      });
      expect(newAfterEnd.ok).toBe(false);
      expect((newAfterEnd.error as { code: string }).code).toBe('NOT_ACCEPTING_ANSWERS');

      hostSocket.disconnect();
      reconnected = connect(baseUrl, host.sessionId, host.gameToken);
      const attached = await once<{ state: RoomState }>(reconnected, 'room:attached');
      expect(attached.state.status).toBe('FINISHED');
      const reconnectRetry = await emitAck<Record<string, unknown>>(
        reconnected,
        'room:answer',
        request,
      );
      expect(reconnectRetry).toMatchObject({ ok: true, accepted: true });
      const { ok: _reOk, ...reconnectReceipt } = reconnectRetry;
      expect(reconnectReceipt).toEqual(original);

      const session = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });
      const hostResult = session.results.find((result) => result.actorId === host.state.you.actorId);
      expect(hostResult).toMatchObject({
        status: 'FINALIZED',
        eliminated: true,
        finalHp: 0,
        score: 0,
      });
    } finally {
      hostSocket.disconnect();
      guestSocket.disconnect();
      reconnected?.disconnect();
    }
  }, 20_000);

  it('serves a score-race receipt after finalization and reconnect', async () => {
    const { host, guest } = await createAndJoin('PVP_SCORE_RACE');
    await shortenRace(host.sessionId);
    const startRes = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(startRes.status).toBe(200);

    const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
    const guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
    let reconnected: ClientSocket | undefined;
    try {
      await Promise.all([
        once<unknown>(hostSocket, 'room:attached'),
        once<unknown>(guestSocket, 'room:attached'),
      ]);
      const question = await once<EngineState>(hostSocket, 'question:advanced');
      const request = {
        questionId: question.question!.id,
        choice: 'HIGHER',
        requestId: 'race-lost-ack',
      };
      const acceptedEvent = once<Record<string, unknown>>(hostSocket, 'answer:accepted');
      const ended = once<{ status: string }>(hostSocket, 'room:ended');
      hostSocket.emit('room:answer', request);
      const original = await acceptedEvent;
      await ended;

      const retry = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', request);
      expect(retry).toMatchObject({ ok: true, accepted: true });
      const { ok: _ok, ...retryReceipt } = retry;
      expect(retryReceipt).toEqual(original);

      const newRequest = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', {
        ...request,
        requestId: 'race-new-after-end',
      });
      expect(newRequest.ok).toBe(false);
      expect((newRequest.error as { code: string }).code).toBe('NOT_ACCEPTING_ANSWERS');

      hostSocket.disconnect();
      reconnected = connect(baseUrl, host.sessionId, host.gameToken);
      await once<unknown>(reconnected, 'room:attached');
      const reconnectRetry = await emitAck<Record<string, unknown>>(
        reconnected,
        'room:answer',
        request,
      );
      expect(reconnectRetry).toMatchObject({ ok: true, accepted: true });
      const { ok: _reOk, ...reconnectReceipt } = reconnectRetry;
      expect(reconnectReceipt).toEqual(original);
    } finally {
      hostSocket.disconnect();
      guestSocket.disconnect();
      reconnected?.disconnect();
    }
  }, 20_000);

  it('retains host access and receipt after HTTP end', async () => {
    const { host, guest } = await createAndJoin('PVP_SPEED');
    await shorten(host.sessionId);
    const startRes = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(startRes.status).toBe(200);
    const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
    try {
      await once<unknown>(hostSocket, 'room:attached');
      const opened = await once<EngineState>(hostSocket, 'round:opened');
      const request = {
        questionId: opened.question!.id,
        choice: 'HIGHER',
        requestId: 'host-end-receipt',
      };
      const ack = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', request);
      expect(ack.ok).toBe(true);
      const endedEvent = once<{
        status: string;
        state: {
          status: string;
          phase: string;
          stateVersion: number;
          question: null;
          standings: null;
          roundResult: null;
        };
      }>(hostSocket, 'room:ended');
      const ended = await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken);
      expect(ended.status).toBe(200);
      const endedProjection = await endedEvent;
      expect(endedProjection.status).toBe('CANCELLED');
      expect(endedProjection.state).toMatchObject({
        status: 'CANCELLED',
        phase: 'CANCELLED',
        question: null,
        standings: null,
        roundResult: null,
      });
      const persistedBeforeRetry = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });
      const resync = await emitAck<{ ok: boolean; state: EngineState }>(
        hostSocket,
        'room:resync',
        {},
      );
      expect(resync.ok).toBe(true);
      expect(resync.state).toMatchObject({
        status: 'CANCELLED',
        phase: 'CANCELLED',
        question: null,
        standings: null,
        roundResult: null,
      });
      expect(resync.state.stateVersion).toBe(endedProjection.state.stateVersion);
      const retry = await emitAck<Record<string, unknown>>(hostSocket, 'room:answer', request);
      expect(retry).toMatchObject({ ok: true, accepted: true });
      const persistedAfterRetry = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });
      expect(persistedAfterRetry.status).toBe(persistedBeforeRetry.status);
      expect(persistedAfterRetry.results.map((row) => [row.actorId, row.status, row.score])).toEqual(
        persistedBeforeRetry.results.map((row) => [row.actorId, row.status, row.score]),
      );
      const http = await fetch(`${baseUrl}/api/v1/rooms/${host.sessionId}`, {
        headers: { authorization: `Bearer ${host.gameToken}` },
      });
      expect(http.status).toBe(200);
      expect(((await http.json()) as { status: string }).status).toBe('CANCELLED');
      void guest;
    } finally {
      hostSocket.disconnect();
    }
  }, 20_000);

  it('revokes host leave through the HTTP-to-socket path and projects CANCELLED', async () => {
    const { host, guest } = await createAndJoin('PVP_SPEED');
    await shorten(host.sessionId);
    const startRes = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(startRes.status).toBe(200);

    const hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
    const guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
    try {
      await Promise.all([
        once<unknown>(hostSocket, 'room:attached'),
        once<unknown>(guestSocket, 'room:attached'),
      ]);
      const opened = await once<EngineState>(hostSocket, 'round:opened');
      const hostRequest = {
        questionId: opened.question!.id,
        choice: 'HIGHER',
        requestId: 'host-leave-receipt',
      };
      const guestRequest = {
        questionId: opened.question!.id,
        choice: 'LOWER',
        requestId: 'guest-retained-receipt',
      };
      const hostAck = await emitAck<Record<string, unknown>>(
        hostSocket,
        'room:answer',
        hostRequest,
      );
      const guestAck = await emitAck<Record<string, unknown>>(
        guestSocket,
        'room:answer',
        guestRequest,
      );
      expect(hostAck.ok).toBe(true);
      expect(guestAck.ok).toBe(true);

      const hostRemoved = Promise.race([
        once<{ code: string }>(hostSocket, 'room:error').then((err) => err.code),
        once<string>(hostSocket, 'disconnect').then(() => 'DISCONNECTED'),
      ]);
      const guestEnded = once<{
        status: string;
        state: {
          sessionId: string;
          mode: string;
          rulesVersion: string;
          status: string;
          phase: string;
          stateVersion: number;
          question: null;
          standings: null;
          roundResult: null;
          you: { actorId: string; nickname: string };
        };
      }>(guestSocket, 'room:ended');
      let hostAcceptedAfterLeave = false;
      hostSocket.on('answer:accepted', () => {
        hostAcceptedAfterLeave = true;
      });

      const leave = await post(`/api/v1/rooms/${host.sessionId}/leave`, {}, host.gameToken);
      expect(leave.status).toBe(200);
      expect(await hostRemoved).toMatch(/REMOVED_FROM_ROOM|DISCONNECTED/);
      const endedProjection = await guestEnded;
      expect(endedProjection.status).toBe('CANCELLED');
      expect(endedProjection.state).toMatchObject({
        status: 'CANCELLED',
        phase: 'CANCELLED',
        question: null,
        standings: null,
        roundResult: null,
      });
      const persistedBeforeRetry = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });

      // Attempts through the old host socket must not succeed.
      hostSocket.emit('room:answer', hostRequest);
      hostSocket.emit('room:resync', {});
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(hostAcceptedAfterLeave).toBe(false);
      expect(hostSocket.connected).toBe(false);

      const hostHttp = await fetch(`${baseUrl}/api/v1/rooms/${host.sessionId}`, {
        headers: { authorization: `Bearer ${host.gameToken}` },
      });
      expect(hostHttp.status).toBe(401);
      await expect(
        connectError(baseUrl, host.sessionId, host.gameToken),
      ).resolves.toMatch(/UNAUTHORIZED|FORBIDDEN/i);

      // The remaining authorized participant keeps the terminal projection and
      // their own receipt for the fixed retention window.
      const guestResync = await emitAck<{ ok: boolean; state: EngineState }>(
        guestSocket,
        'room:resync',
        {},
      );
      expect(guestResync.ok).toBe(true);
      expect(guestResync.state).toMatchObject({
        status: 'CANCELLED',
        phase: 'CANCELLED',
        question: null,
        standings: null,
        roundResult: null,
      });
      expect(guestResync.state).toMatchObject({
        sessionId: endedProjection.state.sessionId,
        mode: endedProjection.state.mode,
        rulesVersion: endedProjection.state.rulesVersion,
        status: 'CANCELLED',
        phase: 'CANCELLED',
        stateVersion: endedProjection.state.stateVersion,
        question: null,
        standings: null,
        roundResult: null,
        you: endedProjection.state.you,
      });
      const guestRetry = await emitAck<Record<string, unknown>>(
        guestSocket,
        'room:answer',
        guestRequest,
      );
      expect(guestRetry).toMatchObject({ ok: true, accepted: true });
      const { ok: _ok, ...guestRetryReceipt } = guestRetry;
      const { ok: _guestOk, ...guestOriginalReceipt } = guestAck;
      expect(guestRetryReceipt).toEqual(guestOriginalReceipt);

      const persistedAfterRetry = await prisma.gameSession.findUniqueOrThrow({
        where: { id: host.sessionId },
        include: { results: true },
      });
      expect(persistedAfterRetry.status).toBe(persistedBeforeRetry.status);
      expect(
        persistedAfterRetry.results.map((row) => [
          row.actorId,
          row.status,
          row.score,
          row.eliminated,
          row.maxStreak,
          row.finalHp,
          row.eliminationReason,
        ]),
      ).toEqual(
        persistedBeforeRetry.results.map((row) => [
          row.actorId,
          row.status,
          row.score,
          row.eliminated,
          row.maxStreak,
          row.finalHp,
          row.eliminationReason,
        ]),
      );

      const guestHttp = await fetch(`${baseUrl}/api/v1/rooms/${host.sessionId}`, {
        headers: { authorization: `Bearer ${guest.gameToken}` },
      });
      expect(guestHttp.status).toBe(200);
      const guestView = (await guestHttp.json()) as { status: string };
      expect(guestView.status).toBe('CANCELLED');
    } finally {
      hostSocket.disconnect();
      guestSocket.disconnect();
    }
  }, 20_000);

  it('reattaches the same participant with the same token', async () => {
    const { host, guest } = await createAndJoin();
    await start(host);
    const first = connect(baseUrl, guest.sessionId, guest.gameToken);
    const attached = await once<{ state: EngineState }>(first, 'room:attached');
    expect(attached.state.you.actorId).toBe(guest.state.you.actorId);
    first.disconnect();

    const second = connect(baseUrl, guest.sessionId, guest.gameToken);
    try {
      const reattached = await once<{ state: EngineState }>(second, 'room:attached');
      expect(reattached.state.you.actorId).toBe(guest.state.you.actorId);
      expect(reattached.state.you.nickname).toBe('Guest');
      expect(reattached.state.mode).toBe('PVP_SPEED');
      expect(
        await prisma.gameResult.count({
          where: { sessionId: guest.sessionId, status: 'ACTIVE' },
        }),
      ).toBe(2);
    } finally {
      second.disconnect();
      await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken);
    }
  }, 20_000);

  it('disconnects a kicked player from the live room', async () => {
    const { host, guest } = await createAndJoin();
    await start(host);
    const guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
    try {
      await once<unknown>(guestSocket, 'room:attached');
      const removed = once<{ code: string }>(guestSocket, 'room:error');
      const kicked = await post(
        `/api/v1/rooms/${host.sessionId}/kick`,
        { actorId: guest.state.you.actorId },
        host.gameToken,
      );
      expect(kicked.status).toBe(200);
      expect((await removed).code).toBe('REMOVED_FROM_ROOM');
    } finally {
      guestSocket.disconnect();
      await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken);
    }
  }, 20_000);
  it('recovers a persisted finished room and resyncs after the receipt window', async () => {
    const { host, guest } = await createAndJoin();
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: {
      status: 'FINISHED', finishedAt: new Date(Date.now() - 31_000),
    } });
    await prisma.gameResult.updateMany({ where: { sessionId: host.sessionId }, data: { status: 'FINALIZED', score: 42 } });
    const socket = connect(baseUrl, host.sessionId, host.gameToken);
    try {
      await once(socket, 'room:attached');
      const reply = await emitAck<{ ok: boolean; state: { status: string; you: { isHost: boolean } } }>(socket, 'room:resync', {});
      expect(reply.ok).toBe(true);
      expect(reply.state.status).toBe('FINISHED');
      expect(reply.state.you.isHost).toBe(true);
      expect(socket.connected).toBe(true);
      const rematch = await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, host.gameToken);
      expect(rematch.status).toBe(200);
      const next = await rematch.json() as { sessionId: string };
      const restored = await fetch(`${baseUrl}/api/v1/rooms/${next.sessionId}`, { headers: bearer(guest.gameToken) });
      expect(restored.status).toBe(200);
    } finally { socket.disconnect(); }
  });

  it('hands off an absent finished host over sockets after grace and keeps the returning host a guest', async () => {
    const { host, guest } = await createAndJoin();
    const clock = { value: Date.now() };
    const internals = roomRuntime as unknown as { now: () => number };
    const realNow = internals.now;
    internals.now = () => clock.value;
    let guestSocket: ClientSocket | undefined;
    let hostSocket: ClientSocket | undefined;
    try {
      await prisma.gameSession.update({ where: { id: host.sessionId }, data: {
        status: 'FINISHED', finishedAt: new Date(clock.value),
      } });
      await prisma.gameResult.updateMany({ where: { sessionId: host.sessionId }, data: { status: 'FINALIZED', score: 7 } });
      guestSocket = connect(baseUrl, guest.sessionId, guest.gameToken);
      await once(guestSocket, 'room:attached');
      await once(guestSocket, 'room:postmatch');
      expect((await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).hostActorId).toBe(host.state.you.actorId);
      const promoted = once<{ hostActorId: string }>(guestSocket, 'room:postmatch');
      clock.value += 30_000;
      await roomRuntime.sweepOnce();
      expect((await promoted).hostActorId).toBe(guest.state.you.actorId);
      hostSocket = connect(baseUrl, host.sessionId, host.gameToken);
      await once(hostSocket, 'room:attached');
      const oldHost = await fetch(`${baseUrl}/api/v1/rooms/${host.sessionId}`, { headers: bearer(host.gameToken) });
      expect((await oldHost.json() as { you: { isHost: boolean } }).you.isHost).toBe(false);
      expect((await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, host.gameToken)).status).toBe(403);
      expect((await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, guest.gameToken)).status).toBe(200);
    } finally {
      internals.now = realNow;
      guestSocket?.disconnect(); hostSocket?.disconnect();
    }
  });

});
