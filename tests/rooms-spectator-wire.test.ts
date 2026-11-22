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
import { seedSyntheticFixtures } from '../prisma/seed';
import { createRoomFinalizer, RoomRuntime } from '../src/rooms/runtime';
import { attachRoomSockets } from '../src/rooms/socket';

const hasDb = Boolean(process.env.DATABASE_URL);
const env: Env = { nodeEnv: 'test', port: 0, databaseUrl: process.env.DATABASE_URL ?? '', frontendOrigins: [], gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 100_000, sessionMax: 100_000, answerMax: 100_000, readMax: 100_000 },
  logLevel: 'fatal', supabase: {}, trustProxy: 0, tmdbApiKey: undefined, providerKeys: {} };

type Credential = { sessionId: string; roomCode: string; gameToken: string; state: { you: { actorId: string } } };
function waitEvent<T>(socket: ClientSocket, event: string, ms = 7000): Promise<T> {
  return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`timeout waiting ${event}`)), ms); socket.once(event, (value: T) => { clearTimeout(timer); resolve(value); }); });
}
function connect(url: string, credential: Credential): ClientSocket {
  return ioClient(url, { auth: { sessionId: credential.sessionId, gameToken: credential.gameToken }, transports: ['websocket'], forceNew: true, reconnection: false });
}
function emitAck<T>(socket: ClientSocket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve) => socket.emit(event, payload, (value: T) => resolve(value)));
}
function assertSafe(value: unknown): void {
  if (Array.isArray(value)) return value.forEach(assertSafe);
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    expect(['question', 'roundResult', 'left', 'right', 'value', 'correctChoice'].includes(key)).toBe(false);
    assertSafe(child);
  }
}

describe.skipIf(!hasDb)('spectator wire and disconnect integration', () => {
  let prisma: PrismaClient; let gameRuntime: GameRuntime; let roomRuntime: RoomRuntime;
  let server: Server; let io: SocketServer; let url = ''; let timeShift = 0;
  const headers = { 'content-type': 'application/json' };
  const post = (path: string, body: unknown, token?: string) => fetch(`${url}${path}`, { method: 'POST', headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers, body: JSON.stringify(body) });
  beforeAll(async () => {
    prisma = new Client();
    await prisma.gameResult.deleteMany({ where: { session: { kind: 'ROOM' } } });
    await prisma.gameSession.deleteMany({ where: { kind: 'ROOM' } });
    await seedSyntheticFixtures(prisma);
    gameRuntime = new GameRuntime({ finalizer: { finalize: async () => undefined }, sweepIntervalMs: 100_000 });
    roomRuntime = new RoomRuntime({ prisma, finalizer: createRoomFinalizer(prisma), credentialTtlMs: 7 * 86_400_000, sweepIntervalMs: 100_000, random: () => 0.37, now: () => Date.now() + timeShift });
    server = createServer(createApp({ env, prisma, runtime: gameRuntime, roomRuntime })); io = new SocketServer(server); attachRoomSockets(io, { prisma, runtime: roomRuntime });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);
  afterAll(async () => {
    roomRuntime?.stop(); io?.close(); if (server) await new Promise<void>((resolve) => server.close(() => resolve())); gameRuntime?.stop();
    if (prisma) { await prisma.gameResult.deleteMany({ where: { session: { kind: 'ROOM' } } }); await prisma.gameSession.deleteMany({ where: { kind: 'ROOM' } }); await prisma.$disconnect(); }
  });

  async function room(mode: string, raceMs = 900) {
    const h = await post('/api/v1/rooms', { playsetId: 'system-movies', nickname: 'Host', mode }); expect(h.status).toBe(201); const host = await h.json() as Credential;
    const g = await post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'Guest' }); expect(g.status).toBe(200); const guest = await g.json() as Credential;
    const s = await post('/api/v1/rooms/spectate', { code: host.roomCode, nickname: 'Watcher' }); expect(s.status).toBe(201); const spectator = await s.json() as Credential;
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { settings: { ...(session.settings as object), countdownMs: 0, roundCount: 1, roundDurationMs: 700, revealDurationMs: 100, matchDurationMs: raceMs, feedbackDelayMs: 50 } } });
    return { host, guest, spectator };
  }

  it.each(['PVP_SPEED', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP', 'PVP_SCORE_RACE'])('streams safe watch-only state in %s', async (mode) => {
    const { host, guest, spectator } = await room(mode);
    const player = connect(url, host); const watcher = connect(url, spectator); const events: unknown[] = [];
    watcher.onAny((event, ...args) => { if (event.startsWith('room:') || event.includes('standings') || event.startsWith('round:') || event.startsWith('question:')) events.push(args); });
    try {
      await Promise.all([waitEvent(player, 'room:attached'), waitEvent(watcher, 'room:attached')]);
      const started = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken); expect(started.status).toBe(200);
      const attached = await emitAck<{ok: boolean; state: any}>(watcher, 'room:resync', {});
      expect(attached.ok).toBe(true); assertSafe(attached.state);
      const runtimeRoom = await roomRuntime.ensureRoom(host.sessionId);
      expect(runtimeRoom?.engine.standings().map((p) => p.actorId)).not.toContain(spectator.state.you.actorId);
      expect(runtimeRoom?.engine.standings()).toHaveLength(2);
      for (const action of ['start', 'kick', 'end'] as const) {
        const response = await post(`/api/v1/rooms/${host.sessionId}/${action}`, action === 'kick' ? { actorId: guest.state.you.actorId } : {}, spectator.gameToken);
        expect(response.status).toBeGreaterThanOrEqual(400);
      }
      const answer = await emitAck<{ok: boolean; error: {code: string}}>(watcher, 'room:answer', { questionId: 'invalid', choice: 'HIGHER', requestId: 'watch-answer' });
      expect(answer.ok).toBe(false);
      expect((answer as any).error?.code).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 1300));
      const resync = await emitAck<{ok: boolean; state: unknown}>(watcher, 'room:resync', {});
      expect(resync.ok).toBe(true); assertSafe(resync.state);
      expect(events.length).toBeGreaterThan(0); for (const payload of events) assertSafe(payload);
    } finally { player.disconnect(); watcher.disconnect(); await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken); }
  }, 15_000);

  it('allows two disconnects, then forfeits on the third and reconnects read-only', async () => {
    timeShift = 0;
    const { host, guest, spectator } = await room('PVP_SCORE_RACE', 60_000);
    const start = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken); expect(start.status).toBe(200);
    const guestSocket = connect(url, guest); const watchSocket = connect(url, spectator);
    let playerSocket = connect(url, host); let returned: ClientSocket | undefined;
    try {
      await Promise.all([waitEvent(playerSocket, 'room:attached'), waitEvent(guestSocket, 'room:attached'), waitEvent(watchSocket, 'room:attached')]);
      playerSocket.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 100));
      let row = await prisma.gameResult.findFirstOrThrow({ where: { sessionId: host.sessionId, actorId: host.state.you.actorId } });
      expect(row.disconnectCount).toBe(1);
      timeShift = 20_000; await roomRuntime.sweepOnce();
      returned = connect(url, host);
      const warning = waitEvent<{disconnectCount:number;remaining:number}>(returned, 'room:disconnect:warning');
      const reattached = await waitEvent<any>(returned, 'room:attached');
      expect(await warning).toMatchObject({ disconnectCount: 1, remaining: 2 });
      expect(reattached.state.you.actorId).toBe(host.state.you.actorId);
      const accepted = await emitAck<{ok:boolean;error?:{code:string}}>(returned, 'room:answer', { questionId: reattached.state.question.id, choice: 'HIGHER', requestId: 'after-first-reconnect' });
      expect(accepted.ok).toBe(true);
      returned.disconnect(); await new Promise((resolve) => setTimeout(resolve, 100));
      row = await prisma.gameResult.findFirstOrThrow({ where: { sessionId: host.sessionId, actorId: host.state.you.actorId } });
      expect(row.disconnectCount).toBe(2);
      // Advance past the first answer's feedback so the next reconnect can
      // submit a fresh question instead of duplicating an accepted answer.
      timeShift += 1_000; await roomRuntime.sweepOnce();
      returned = connect(url, host);
      const secondReconnectWarning = waitEvent<{disconnectCount:number;remaining:number}>(returned, 'room:disconnect:warning');
      const secondReconnect = await waitEvent<any>(returned, 'room:attached');
      expect(await secondReconnectWarning).toMatchObject({ disconnectCount: 2, remaining: 1 });
      const secondAnswer = await emitAck<{ok:boolean;error?:{code:string}}>(returned, 'room:answer', { questionId: secondReconnect.state.question.id, choice: 'HIGHER', requestId: 'after-second-reconnect' });
      expect(secondAnswer.ok).toBe(true);
      returned.disconnect(); await new Promise((resolve) => setTimeout(resolve, 100));
      row = await prisma.gameResult.findFirstOrThrow({ where: { sessionId: host.sessionId, actorId: host.state.you.actorId } });
      expect(row.disconnectCount).toBe(3);
      expect(row.eliminationReason).toBe('DISCONNECT_FORFEIT');
      returned = connect(url, host);
      const forfeitedWarning = waitEvent<{disconnectCount:number;forfeited?:boolean}>(returned, 'room:disconnect:warning');
      await waitEvent(returned, 'room:attached');
      expect(await forfeitedWarning).toMatchObject({ disconnectCount: 3, forfeited: true });
      const denied = await emitAck<{ok:boolean;error:{code:string}}>(returned, 'room:answer', { questionId: 'forfeit-attempt', choice: 'HIGHER', requestId: 'forfeit-answer' });
      expect(denied.ok).toBe(false);
      expect(denied.error.code).toBe('FORBIDDEN');
      const watch = await emitAck<{ok:boolean;state:any}>(returned, 'room:resync', {});
      expect(watch.ok).toBe(true); assertSafe(watch.state);
      expect(watch.state.players.find((x:any) => x.actorId === host.state.you.actorId)).toMatchObject({ eliminated: true, forfeited: true, disconnectCount: 3 });
    } finally { returned?.disconnect(); playerSocket.disconnect(); guestSocket.disconnect(); watchSocket.disconnect(); await post(`/api/v1/rooms/${host.sessionId}/end`, {}, guest.gameToken); timeShift = 0; }
  }, 20_000);


  it('transfers a disconnected lobby host, restores the old player, and excludes spectators on leave', async () => {
    const { host, guest, spectator } = await room('PVP_SPEED');
    const hostSocket = connect(url, host); const guestSocket = connect(url, guest); const watcher = connect(url, spectator);
    let oldHostReturn: ClientSocket | undefined;
    try {
      await Promise.all([waitEvent(hostSocket, 'room:attached'), waitEvent(guestSocket, 'room:attached'), waitEvent(watcher, 'room:attached')]);
      hostSocket.disconnect();
      let session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
      for (let i=0; i<30 && session.hostActorId !== guest.state.you.actorId; i++) { await new Promise((r)=>setTimeout(r,50)); session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } }); }
      expect(session.status).toBe('LOBBY'); expect(session.hostActorId).toBe(guest.state.you.actorId);
      oldHostReturn = connect(url, host); await waitEvent(oldHostReturn, 'room:attached');
      const oldHostStart = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
      expect(oldHostStart.status).toBeGreaterThanOrEqual(400);
      const left = await post(`/api/v1/rooms/${host.sessionId}/leave`, {}, guest.gameToken); expect(left.status).toBe(200);
      session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
      for (let i=0; i<30 && session.hostActorId !== host.state.you.actorId; i++) { await new Promise((r)=>setTimeout(r,50)); session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } }); }
      expect(session.status).toBe('LOBBY'); expect(session.hostActorId).toBe(host.state.you.actorId);
      expect(session.hostActorId).not.toBe(spectator.state.you.actorId);
      const watcherStart = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, spectator.gameToken); expect(watcherStart.status).toBeGreaterThanOrEqual(400);
      const extra = await post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'Extra' }); expect(extra.status).toBe(200);
      const validStart = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken); expect(validStart.status).toBe(200);
    } finally { hostSocket.disconnect(); guestSocket.disconnect(); watcher.disconnect(); oldHostReturn?.disconnect(); }
  }, 15_000);

});
