import { describe, expect, it, vi } from 'vitest';
import { SpeedEngine } from '../src/rooms/engine';
import { PVP_SPEED_PRESET } from '../src/rooms/presets';
import { RoomRuntime, type ActiveRoom, type RoomSocket } from '../src/rooms/runtime';
import { leaveMatch, leaveRoom } from '../src/rooms/service';

const items = [
  { id: 'a', name: 'Alpha', value: 10, displayValue: '10', imageUrl: null },
  { id: 'b', name: 'Beta', value: 20, displayValue: '20', imageUrl: null },
  { id: 'c', name: 'Gamma', value: 30, displayValue: '30', imageUrl: null },
];

function makeFakeDb(status: 'LOBBY' | 'RUNNING' = 'RUNNING') {
  const future = new Date(Date.now() + 86_400_000);
  const session = {
    id: 'room-1',
    kind: 'ROOM',
    status,
    hostActorId: 'host',
    hostTokenHash: 'hash-host',
    results: [
      {
        id: 'res-host',
        sessionId: 'room-1',
        actorId: 'host',
        nickname: 'Host',
        tokenHash: 'hash-host',
        credentialExpiresAt: future,
        status: 'ACTIVE',
        role: 'PLAYER',
        eliminated: false,
        eliminationReason: null as string | null,
        createdAt: new Date(1_000),
      },
      {
        id: 'res-guest',
        sessionId: 'room-1',
        actorId: 'guest',
        nickname: 'Guest',
        tokenHash: 'hash-guest',
        credentialExpiresAt: future,
        status: 'ACTIVE',
        role: 'PLAYER',
        eliminated: false,
        eliminationReason: null as string | null,
        createdAt: new Date(2_000),
      },
      {
        id: 'res-spec',
        sessionId: 'room-1',
        actorId: 'spec',
        nickname: 'Spec',
        tokenHash: 'hash-spec',
        credentialExpiresAt: future,
        status: 'ACTIVE',
        role: 'SPECTATOR',
        eliminated: false,
        eliminationReason: null as string | null,
        createdAt: new Date(3_000),
      },
    ],
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    $queryRaw: async () => [{ id: session.id }],
    gameSession: {
      findUnique: async () => session,
      update: async ({ data }: { data: { hostActorId?: string; hostTokenHash?: string } }) => {
        if (data.hostActorId) session.hostActorId = data.hostActorId;
        if (data.hostTokenHash) session.hostTokenHash = data.hostTokenHash;
        return session;
      },
      updateMany: async ({ data }: { data: { status?: string } }) => {
        if (data.status) session.status = data.status as 'LOBBY' | 'RUNNING';
        return { count: 1 };
      },
    },
    gameResult: {
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = session.results.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of session.results) {
          if (where.actorId && row.actorId !== where.actorId) continue;
          if (where.status && row.status !== where.status) continue;
          Object.assign(row, data);
          count += 1;
        }
        return { count };
      },
    },
  } as never;

  return { prisma, session };
}

describe('leaveMatch and leaveRoom host rules', () => {
  it('forfeits a regular player on leaveMatch while keeping them active in the room for rematch', async () => {
    const { prisma, session } = makeFakeDb('RUNNING');
    const result = await leaveMatch(prisma, 'room-1', 'hash-guest', Date.now());

    expect(result).toEqual({
      sessionId: 'room-1',
      status: 'LEFT_MATCH',
      roomStatus: 'RUNNING',
      actorId: 'guest',
      isHost: false,
      hostActorId: 'host',
    });
    const guest = session.results.find((r) => r.actorId === 'guest')!;
    expect(guest.status).toBe('ACTIVE');
    expect(guest.eliminated).toBe(true);
    expect(guest.eliminationReason).toBe('MATCH_LEFT');
    expect(session.hostActorId).toBe('host');
  });

  it('keeps host privileges when the host only leaves the match', async () => {
    const { prisma, session } = makeFakeDb('RUNNING');
    const result = await leaveMatch(prisma, 'room-1', 'hash-host', Date.now());

    expect(result).toEqual({
      sessionId: 'room-1',
      status: 'LEFT_MATCH',
      roomStatus: 'RUNNING',
      actorId: 'host',
      isHost: true,
      hostActorId: 'host',
    });
    expect(session.hostActorId).toBe('host');
    expect(session.hostTokenHash).toBe('hash-host');
    const host = session.results.find((r) => r.actorId === 'host')!;
    expect(host.status).toBe('ACTIVE');
    expect(host.eliminated).toBe(true);
    expect(host.eliminationReason).toBe('MATCH_LEFT');
  });

  it('transfers host privilege and keeps match running when host leaves the room', async () => {
    const { prisma, session } = makeFakeDb('RUNNING');
    const now = Date.now();
    const result = await leaveRoom(prisma, 'room-1', 'hash-host', now);

    expect(result).toEqual({
      sessionId: 'room-1',
      status: 'LEFT',
      roomStatus: 'RUNNING',
      actorId: 'host',
      isHost: true,
      hostActorId: 'guest',
      hostTransferredTo: 'guest',
    });
    expect(session.status).toBe('RUNNING');
    expect(session.hostActorId).toBe('guest');
    expect(session.hostTokenHash).toBe('hash-guest');
    const host = session.results.find((r) => r.actorId === 'host')!;
    expect(host.status).toBe('ABANDONED');
    expect(host.credentialExpiresAt.getTime()).toBe(now);
  });

  it('rejects spectators and rooms that are not running on leaveMatch', async () => {
    const running = makeFakeDb('RUNNING');
    await expect(leaveMatch(running.prisma, 'room-1', 'hash-spec', Date.now())).rejects.toMatchObject({ statusCode: 403 });

    const lobby = makeFakeDb('LOBBY');
    await expect(leaveMatch(lobby.prisma, 'room-1', 'hash-host', Date.now())).rejects.toMatchObject({
      statusCode: 409,
      code: 'ROOM_NOT_RUNNING',
    });
  });
});

describe('RoomRuntime leaveMatchActor & handleHostLeaveRunning', () => {
  function makeRuntime() {
    const engine = new SpeedEngine({
      sessionId: 'room-1',
      players: [
        { actorId: 'host', nickname: 'Host' },
        { actorId: 'guest', nickname: 'Guest' },
      ],
      items,
      settings: { ...PVP_SPEED_PRESET, countdownMs: 0, roundCount: 2, roundDurationMs: 10_000 },
      startTime: 0,
      rulesVersion: 'test',
      random: () => 0.25,
      questionIds: () => 'q1',
    });
    engine.sweep(0);

    const hostEvents: Array<[string, unknown]> = [];
    const guestEvents: Array<[string, unknown]> = [];
    const hostSocket: RoomSocket = { id: 'sock-host', emit: (e, p) => hostEvents.push([e, p]), disconnect: vi.fn() };
    const guestSocket: RoomSocket = { id: 'sock-guest', emit: (e, p) => guestEvents.push([e, p]), disconnect: vi.fn() };

    const finalize = vi.fn(async () => undefined);
    const prisma = {
      gameSession: {
        updateMany: async () => ({ count: 1 }),
        findUnique: async () => ({ status: 'FINISHED', hostActorId: 'guest' }),
      },
    } as never;

    const runtime = new RoomRuntime({ prisma, finalizer: { finalize }, now: () => 500 });
    const room: ActiveRoom = {
      sessionId: 'room-1',
      roomCode: 'ABCD',
      hostActorId: 'host',
      engine,
      sockets: new Map([
        ['host', hostSocket],
        ['guest', guestSocket],
      ]),
      spectators: new Map(),
      disconnectCounts: new Map(),
      queue: Promise.resolve(),
      finalizing: false,
      finalized: false,
      terminalStatus: null,
      terminalAt: null,
      hostAbsentSince: null,
      postmatchChecking: false,
      postmatchDirty: false,
      hostTransferAttempted: false,
    };
    const internals = runtime as unknown as {
      rooms: Map<string, ActiveRoom>;
      socketOwner: WeakMap<RoomSocket, { sessionId: string; actorId: string; role?: 'PLAYER' | 'SPECTATOR' }>;
    };
    internals.rooms.set('room-1', room);
    internals.socketOwner.set(hostSocket, { sessionId: 'room-1', actorId: 'host' });
    internals.socketOwner.set(guestSocket, { sessionId: 'room-1', actorId: 'guest' });

    return { runtime, room, hostSocket, guestSocket, hostEvents, guestEvents, finalize };
  }

  it('keeps host privilege on leaveMatchActor while moving host to waiting watcher mode', async () => {
    const { runtime, room, hostSocket, guestSocket, hostEvents, guestEvents } = makeRuntime();

    await runtime.leaveMatchActor('room-1', 'host');

    expect(room.hostActorId).toBe('host');
    expect(room.sockets.has('host')).toBe(false);
    expect(room.spectators.get('host')).toBe(hostSocket);
    expect(room.terminalStatus).toBeNull();

    const hostState = [...hostEvents].reverse().find(([e]) => e === 'room:state')?.[1] as Record<string, unknown>;
    expect(hostState.readOnly).toBe(true);
    expect(hostState.hostActorId).toBe('host');
    expect(hostState.you).toMatchObject({ actorId: 'host', isHost: true, forfeited: true, forfeitReason: 'MATCH_LEFT' });

    const guestState = [...guestEvents].reverse().find(([e]) => e === 'room:state')?.[1] as Record<string, unknown>;
    expect(guestState.hostActorId).toBe('host');
    expect(guestState.you).toMatchObject({ actorId: 'guest', isHost: false });
    expect(guestState.totalAnswerers).toBe(1);

    await expect(
      runtime.answer('room-1', 'host', { questionId: 'q1', choice: 'HIGHER', requestId: 'r1' }, hostSocket),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await runtime.answer('room-1', 'guest', { questionId: 'q1', choice: 'HIGHER', requestId: 'r2' }, guestSocket);
    expect(room.engine.phase).toBe('REVEAL');
  });

  it('notifies the new host via room:host:transferred when host leaves the room during a match', async () => {
    const { runtime, room, hostSocket, guestEvents } = makeRuntime();

    await runtime.handleHostLeaveRunning('room-1', 'host', 'guest');

    expect(hostSocket.disconnect).toHaveBeenCalled();
    expect(room.hostActorId).toBe('guest');
    expect(room.terminalStatus).toBeNull();

    const transferEvent = guestEvents.find(([e]) => e === 'room:host:transferred')?.[1] as Record<string, unknown>;
    expect(transferEvent).toMatchObject({
      sessionId: 'room-1',
      previousHostActorId: 'host',
      hostActorId: 'guest',
    });
    const guestState = [...guestEvents].reverse().find(([e]) => e === 'room:state')?.[1] as Record<string, unknown>;
    expect(guestState.hostActorId).toBe('guest');
    expect(guestState.you).toMatchObject({ actorId: 'guest', isHost: true });
  });

  it('finishes the match early when all players leave the match', async () => {
    const { runtime, room, finalize } = makeRuntime();

    await runtime.leaveMatchActor('room-1', 'host');
    expect(room.terminalStatus).toBeNull();

    await runtime.leaveMatchActor('room-1', 'guest');
    expect(room.engine.phase).toBe('FINISHED');
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(room.terminalStatus).toBe('FINISHED');
  });

  it('starts seeded room countdown from post-load now so countdown never starts at 0s', async () => {
    let clock = 10_000;
    const runtime = new RoomRuntime({
      prisma: {} as never,
      finalizer: { finalize: async () => undefined },
      now: () => clock,
    });
    const room = await runtime.ensureRoom('seeded-1', {
      sessionId: 'seeded-1',
      roomCode: 'SEED99',
      mode: 'PVP_SPEED',
      rulesVersion: 'v1',
      hostActorId: 'host',
      settings: { ...PVP_SPEED_PRESET, countdownMs: 3_000 },
      players: [
        { actorId: 'host', nickname: 'Host', disconnectCount: 0, eliminationReason: null },
        { actorId: 'guest', nickname: 'Guest', disconnectCount: 0, eliminationReason: null },
      ],
      items,
    });
    expect(room).toBeTruthy();
    const state = runtime.stateFor('seeded-1', 'host') as unknown as Record<string, unknown>;
    expect(state.phase).toBe('COUNTDOWN');
    expect(state.startsAt).toBe(13_000);
    expect(state.phaseEndsAt).toBe(13_000);
    expect(state.serverNow).toBe(10_000);
  });
});
