import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import { PrismaClient as Client } from '@prisma/client';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { GameRuntime } from '../src/games/runtime';
import { createPrismaFinalizer } from '../src/games/service';
import { seedSyntheticFixtures } from '../prisma/seed';
import { cancelExpiredLobbies } from '../src/rooms/service';
import { RoomRuntime } from '../src/rooms/runtime';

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
  phase: string;
  mode: string;
  you: { actorId: string; nickname: string; isHost: boolean };
  players: Array<{ actorId: string; nickname: string; status: string; isHost: boolean }>;
  capacity: { minPlayers: number; maxPlayers: number; current: number };
  expiresAt: string | null;
  startedAt: string | null;
}

interface RoomCreateResponse {
  sessionId: string;
  roomCode: string;
  gameToken: string;
  state: RoomState;
}

describe.skipIf(!hasDb)('guest room lifecycle', () => {
  let prisma: PrismaClient;
  let runtime: GameRuntime;
  let roomRuntime: RoomRuntime;
  let server: Server;
  let baseUrl: string;

  const headers = { 'content-type': 'application/json' };
  const bearer = (token: string) => ({ authorization: `Bearer ${token}`, ...headers });

  beforeAll(async () => {
    prisma = new Client();
    await prisma.gameResult.deleteMany({ where: { session: { kind: 'ROOM' } } });
    await prisma.gameSession.deleteMany({ where: { kind: 'ROOM' } });
    await prisma.playset.deleteMany({ where: { id: { in: ['room-public', 'room-private'] } } });
    await seedSyntheticFixtures(prisma);
    await prisma.playset.create({
      data: {
        id: 'room-public',
        title: 'Room Public Set',
        description: 'Published set for room hosting.',
        metricName: 'Metric',
        metricUnit: 'u',
        visibility: 'PUBLIC',
        status: 'PUBLISHED',
        revision: 1,
        items: {
          create: [1, 2, 3, 4, 5].map((value) => ({
            name: `Room Item ${value}`,
            value,
            displayValue: String(value),
            sourceLabel: 'room-test',
            sortOrder: value,
          })),
        },
      },
    });
    await prisma.playset.create({
      data: {
        id: 'room-private',
        title: 'Room Private Set',
        description: 'Private set that guests cannot host.',
        metricName: 'Metric',
        metricUnit: 'u',
        visibility: 'PRIVATE',
        status: 'PUBLISHED',
        revision: 1,
        items: {
          create: [1, 2, 3, 4, 5].map((value) => ({
            name: `Private Item ${value}`,
            value,
            displayValue: String(value),
            sourceLabel: 'room-test',
            sortOrder: value,
          })),
        },
      },
    });

    runtime = new GameRuntime({
      finalizer: createPrismaFinalizer(prisma),
      sweepIntervalMs: 100_000,
    });
    roomRuntime = new RoomRuntime({ prisma, finalizer: { finalize: async () => {} }, sweepIntervalMs: 100_000 });
    const app = createApp({ env: testEnv, prisma, runtime, roomRuntime });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterAll(async () => {
    runtime?.stop();
    roomRuntime?.stop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.gameResult.deleteMany({ where: { session: { kind: 'ROOM' } } });
    await prisma.gameSession.deleteMany({ where: { kind: 'ROOM' } });
    await prisma.playset.deleteMany({ where: { id: { in: ['room-public', 'room-private'] } } });
    await prisma.$disconnect();
  });

  async function post(path: string, body: unknown, token?: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: token ? bearer(token) : headers,
      body: JSON.stringify(body),
    });
  }

  async function get(path: string, token?: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      headers: token ? bearer(token) : undefined,
    });
  }

  async function createRoom(nickname = 'Host', playsetId = 'system-movies'): Promise<RoomCreateResponse> {
    const res = await post('/api/v1/rooms', { playsetId, nickname, mode: 'PVP_SPEED' });
    expect(res.status).toBe(201);
    return (await res.json()) as RoomCreateResponse;
  }

  async function joinRoom(code: string, nickname = 'Guest'): Promise<RoomCreateResponse> {
    const res = await post('/api/v1/rooms/join', { code, nickname });
    expect(res.status).toBe(200);
    return (await res.json()) as RoomCreateResponse;
  }

  it('creates an eligible public room and rejects unavailable content', async () => {
    const room = await createRoom('Host');
    expect(room.roomCode).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    expect(room.state).toMatchObject({
      status: 'LOBBY',
      phase: 'LOBBY',
      capacity: { minPlayers: 2, maxPlayers: 35, current: 1 },
    });
    expect(room.state.you).toMatchObject({ nickname: 'Host', isHost: true });
    expect(room.state.players).toHaveLength(1);
    expect(room.state.expiresAt).toBeTruthy();
    const raw = JSON.stringify(room.state);
    for (const forbidden of ['snapshot', 'tokenHash', 'hostTokenHash', '"value"']) {
      expect(raw).not.toContain(forbidden);
    }

    const publicRoom = await createRoom('Host', 'room-public');
    expect(publicRoom.state.status).toBe('LOBBY');

    for (const mode of [
      'PVP_SPEED',
      'PVP_SCORE_RACE',
      'PVP_SPEED_STREAK',
      'PVP_SPEED_HP',
    ]) {
      const res = await post('/api/v1/rooms', {
        playsetId: 'system-movies',
        nickname: `Host ${mode}`,
        mode,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as RoomCreateResponse & {
        state: RoomState & { settings: { rulesVersion: string; mode: string } };
      };
      const expectedRules: Record<string, string> = {
        PVP_SPEED: 'pvp-speed-1.1.0',
        PVP_SCORE_RACE: 'pvp-score-race-1.1.0',
        PVP_SPEED_STREAK: 'pvp-speed-streak-1.1.0',
        PVP_SPEED_HP: 'pvp-speed-hp-1.1.0',
      };
      expect(body.state.mode).toBe(mode);
      expect(body.state.settings.mode).toBe(mode);
      expect(body.state.settings.rulesVersion).toBe(expectedRules[mode]);
      const persisted = await prisma.gameSession.findUniqueOrThrow({
        where: { id: body.sessionId },
      });
      expect(persisted.mode).toBe(mode);
      expect(persisted.rulesVersion).toBe(expectedRules[mode]);
    }

    const privateRoom = await post('/api/v1/rooms', {
      playsetId: 'room-private',
      nickname: 'Host',
      mode: 'PVP_SPEED',
    });
    expect(privateRoom.status).toBe(404);

    const missing = await post('/api/v1/rooms', {
      playsetId: 'not-a-set',
      nickname: 'Host',
      mode: 'PVP_SPEED',
    });
    expect(missing.status).toBe(404);

    const badMode = await post('/api/v1/rooms', {
      playsetId: 'system-movies',
      nickname: 'Host',
      mode: 'CLASSIC',
    });
    expect(badMode.status).toBe(400);
  });

  it('freezes host options through HTTP creation and the runtime engine', async () => {
    const roundsHost = await post('/api/v1/rooms', {
      playsetId: 'system-movies', nickname: 'Rounds Host', mode: 'PVP_SPEED',
      roundCount: 7, answerTimeSeconds: 3,
    });
    expect(roundsHost.status).toBe(201);
    const roundsRoom = await roundsHost.json() as RoomCreateResponse & { state: RoomState & { settings: { roundCount: number; roundDurationMs: number } } };
    expect(roundsRoom.state.settings).toMatchObject({ roundCount: 7, roundDurationMs: 3_000 });
    const roundsStored = await prisma.gameSession.findUniqueOrThrow({ where: { id: roundsRoom.sessionId } });
    expect(roundsStored.settings).toMatchObject({ roundCount: 7, roundDurationMs: 3_000 });
    const roundsGuest = await joinRoom(roundsRoom.roomCode, 'Rounds Guest');
    expect((await post(`/api/v1/rooms/${roundsRoom.sessionId}/start`, {}, roundsRoom.gameToken)).status).toBe(200);
    const roundsEngine = await roomRuntime.ensureRoom(roundsRoom.sessionId);
    expect(roundsEngine?.engine.stateFor(roundsRoom.state.you.actorId, Date.now())).toMatchObject({ totalRounds: 7 });

    const raceHost = await post('/api/v1/rooms', {
      playsetId: 'system-movies', nickname: 'Race Host', mode: 'PVP_SCORE_RACE', matchDurationMinutes: 2,
    });
    expect(raceHost.status).toBe(201);
    const raceRoom = await raceHost.json() as RoomCreateResponse & { state: RoomState & { settings: { matchDurationMs: number } } };
    expect(raceRoom.state.settings.matchDurationMs).toBe(120_000);
    const raceStored = await prisma.gameSession.findUniqueOrThrow({ where: { id: raceRoom.sessionId } });
    expect(raceStored.settings).toMatchObject({ matchDurationMs: 120_000 });
    await joinRoom(raceRoom.roomCode, 'Race Guest');
    const raceStarted = await post(`/api/v1/rooms/${raceRoom.sessionId}/start`, {}, raceRoom.gameToken);
    expect(raceStarted.status).toBe(200);
    const raceStartedState = await raceStarted.json() as RoomState;
    const raceEngine = await roomRuntime.ensureRoom(raceRoom.sessionId);
    const raceState = raceEngine?.engine.watchState(Date.now());
    expect(raceState?.matchEndsAt! - (Date.parse(raceStartedState.startedAt!) + 3_000)).toBe(120_000);
    expect(roundsGuest.sessionId).toBe(roundsRoom.sessionId);
  });

  it('joins by lowercase code and reconnects as the same participant', async () => {
    const host = await createRoom();
    const guest = await joinRoom(host.roomCode.toLowerCase(), 'Guest');
    expect(guest.state.players).toHaveLength(2);
    expect(guest.state.capacity.current).toBe(2);

    const first = await get(`/api/v1/rooms/${host.sessionId}`, guest.gameToken);
    const second = await get(`/api/v1/rooms/${host.sessionId}`, guest.gameToken);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstState = (await first.json()) as RoomState;
    const secondState = (await second.json()) as RoomState;
    expect(secondState.you.actorId).toBe(firstState.you.actorId);
    expect(secondState.you.nickname).toBe('Guest');
    expect(
      await prisma.gameResult.count({ where: { sessionId: host.sessionId, status: 'ACTIVE' } }),
    ).toBe(2);
  });

  it('enforces capacity under concurrent joins', async () => {
    const host = await createRoom();
    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
    await prisma.gameSession.update({
      where: { id: host.sessionId },
      data: {
        settings: {
          ...(session.settings as Record<string, unknown>),
          maxPlayers: 2,
        },
      },
    });

    const [a, b] = await Promise.all([
      post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'A' }),
      post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'B' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(((await loser.json()) as { code: string }).code).toBe('ROOM_FULL');
    expect(
      await prisma.gameResult.count({ where: { sessionId: host.sessionId, status: 'ACTIVE' } }),
    ).toBe(2);
  });

  it('requires the host and two players to start, then blocks late joins', async () => {
    const host = await createRoom();
    const onePlayer = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken);
    expect(onePlayer.status).toBe(409);
    expect(((await onePlayer.json()) as { code: string }).code).toBe('ROOM_NOT_ENOUGH_PLAYERS');

    const guest = await joinRoom(host.roomCode);
    const nonHost = await post(`/api/v1/rooms/${host.sessionId}/start`, {}, guest.gameToken);
    expect(nonHost.status).toBe(403);

    const [first, second] = await Promise.all([
      post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken),
      post(`/api/v1/rooms/${host.sessionId}/start`, {}, host.gameToken),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const started = (await (first.status === 200 ? first : second).json()) as RoomState;
    expect(started.status).toBe('RUNNING');
    expect(started.startedAt).toBeTruthy();

    const late = await post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'Late' });
    expect(late.status).toBe(409);
    expect(((await late.json()) as { code: string }).code).toBe('ROOM_NOT_JOINABLE');
  });

  it('lets the host kick a player and revokes that credential', async () => {
    const host = await createRoom();
    const guest = await joinRoom(host.roomCode, 'Kick Me');
    const other = await joinRoom(host.roomCode, 'Other');

    const target = guest.state.you.actorId;
    const nonHost = await post(
      `/api/v1/rooms/${host.sessionId}/kick`,
      { actorId: target },
      other.gameToken,
    );
    expect(nonHost.status).toBe(403);

    const self = await post(
      `/api/v1/rooms/${host.sessionId}/kick`,
      { actorId: host.state.you.actorId },
      host.gameToken,
    );
    expect(self.status).toBe(400);
    expect(((await self.json()) as { code: string }).code).toBe('CANNOT_KICK_HOST');

    const kicked = await post(
      `/api/v1/rooms/${host.sessionId}/kick`,
      { actorId: target },
      host.gameToken,
    );
    expect(kicked.status).toBe(200);
    const kickedState = (await kicked.json()) as RoomState;
    expect(kickedState.capacity.current).toBe(2);
    expect(kickedState.players.find((player) => player.actorId === target)?.status).toBe('ABANDONED');

    const revoked = await get(`/api/v1/rooms/${host.sessionId}`, guest.gameToken);
    expect(revoked.status).toBe(401);
  });

  it('lets a non-host leave and frees capacity; host departure preserves a multi-player lobby', async () => {
    const host = await createRoom();
    const guest = await joinRoom(host.roomCode, 'Leaver');
    const leaving = await post(`/api/v1/rooms/${host.sessionId}/leave`, {}, guest.gameToken);
    expect(leaving.status).toBe(200);
    expect(((await leaving.json()) as { status: string }).status).toBe('LEFT');
    expect((await get(`/api/v1/rooms/${host.sessionId}`, guest.gameToken)).status).toBe(401);

    const surviving = await joinRoom(host.roomCode, 'Survivor');
    const hostLeave = await post(`/api/v1/rooms/${host.sessionId}/leave`, {}, host.gameToken);
    expect(hostLeave.status).toBe(200);
    expect(((await hostLeave.json()) as { roomStatus: string }).roomStatus).toBe('LOBBY');

    const remaining = await get(`/api/v1/rooms/${host.sessionId}`, surviving.gameToken);
    expect(remaining.status).toBe(200);
    expect(((await remaining.json()) as RoomState).status).toBe('LOBBY');
    expect((await get(`/api/v1/rooms/${host.sessionId}`, host.gameToken)).status).toBe(401);

    const results = await get(`/api/v1/rooms/${host.sessionId}/results`, surviving.gameToken);
    expect(results.status).toBe(200);
    expect(((await results.json()) as { status: string }).status).toBe('LOBBY');
  });

  it('lets the host end a room idempotently and keeps results readable', async () => {
    const host = await createRoom();
    const guest = await joinRoom(host.roomCode, 'Guest');
    const ended = await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken);
    expect(ended.status).toBe(200);
    expect(((await ended.json()) as RoomState).status).toBe('CANCELLED');

    const again = await post(`/api/v1/rooms/${host.sessionId}/end`, {}, host.gameToken);
    expect(again.status).toBe(200);
    expect(((await again.json()) as RoomState).status).toBe('CANCELLED');

    const state = await get(`/api/v1/rooms/${host.sessionId}`, guest.gameToken);
    expect(state.status).toBe(200);
    expect(((await state.json()) as RoomState).status).toBe('CANCELLED');
  });

  it('rejects missing, foreign and wrong-room credentials', async () => {
    const host = await createRoom();
    const otherRoom = await createRoom();
    expect((await get(`/api/v1/rooms/${host.sessionId}`)).status).toBe(401);
    expect((await get(`/api/v1/rooms/${host.sessionId}`, 'f'.repeat(64))).status).toBe(403);
    expect((await get(`/api/v1/rooms/${host.sessionId}`, otherRoom.gameToken)).status).toBe(403);
  });

  it('expires an unstarted lobby lazily and via the sweep', async () => {
    const host = await createRoom();
    await prisma.gameSession.update({
      where: { id: host.sessionId },
      data: { createdAt: new Date(Date.now() - 31 * 60_000) },
    });
    const join = await post('/api/v1/rooms/join', { code: host.roomCode, nickname: 'Late' });
    expect(join.status).toBe(409);
    expect(((await join.json()) as { code: string }).code).toBe('ROOM_EXPIRED');
    const expired = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
    expect(expired.status).toBe('CANCELLED');
    const hostState = await get(`/api/v1/rooms/${host.sessionId}`, host.gameToken);
    expect(hostState.status).toBe(200);
    expect(((await hostState.json()) as RoomState).status).toBe('CANCELLED');

    const stale = await createRoom();
    await prisma.gameSession.update({
      where: { id: stale.sessionId },
      data: { createdAt: new Date(Date.now() - 31 * 60_000) },
    });
    expect(await cancelExpiredLobbies(prisma)).toBeGreaterThanOrEqual(1);
    const swept = await prisma.gameSession.findUniqueOrThrow({ where: { id: stale.sessionId } });
    expect(swept.status).toBe('CANCELLED');
  });
  it('creates an idempotent rematch over HTTP and restores both original tokens', async () => {
    const host = await createRoom();
    const guest = await joinRoom(host.roomCode);
    expect((await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, host.gameToken)).status).toBe(409);
    const finishedAt = new Date();
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { status: 'FINISHED', finishedAt } });
    await prisma.gameResult.updateMany({ where: { sessionId: host.sessionId }, data: { status: 'FINALIZED', score: 123, finishedAt } });
    expect((await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, guest.gameToken)).status).toBe(403);
    const response = await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, host.gameToken);
    expect(response.status).toBe(200);
    const next = await response.json() as RoomState & { sessionId: string; roomCode: string };
    expect(next.sessionId).not.toBe(host.sessionId);
    expect(next.roomCode).toBe(host.roomCode);
    expect(next.status).toBe('LOBBY');
    expect(JSON.stringify(next)).not.toMatch(/tokenHash|gameToken|snapshot/);
    const restored = await get(`/api/v1/rooms/${next.sessionId}`, guest.gameToken);
    expect(restored.status).toBe(200);
    expect((await restored.json() as RoomState).you.isHost).toBe(false);
    const repeated = await post(`/api/v1/rooms/${host.sessionId}/rematch`, {}, guest.gameToken);
    expect(repeated.status).toBe(200);
    expect((await repeated.json() as { sessionId: string }).sessionId).toBe(next.sessionId);
    const previous = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId }, include: { results: true } });
    expect(previous.results.every(result => result.score === 123 && result.status === 'FINALIZED')).toBe(true);
  });

});
