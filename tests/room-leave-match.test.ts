import { describe, expect, it, vi } from 'vitest';
import { SpeedEngine } from '../src/rooms/engine';
import { PVP_SPEED_PRESET } from '../src/rooms/presets';
import { RoomRuntime, type ActiveRoom, type RoomSocket } from '../src/rooms/runtime';
import { leaveMatch } from '../src/rooms/service';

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
    },
    gameResult: {
      update: async ({ where, data }: { where: { id: string }; data: { eliminated?: boolean; eliminationReason?: string } }) => {
        const row = session.results.find((r) => r.id === where.id)!;
        if (data.eliminated !== undefined) row.eliminated = data.eliminated;
        if (data.eliminationReason !== undefined) row.eliminationReason = data.eliminationReason;
        return row;
      },
    },
  } as never;

  return { prisma, session };
}

describe('leaveMatch service', () => {
  it('forfeits a regular player while keeping them active in the room for rematch', async () => {
    const { prisma, session } = makeFakeDb('RUNNING');
    const result = await leaveMatch(prisma, 'room-1', 'hash-guest', Date.now());

    expect(result).toEqual({
      sessionId: 'room-1',
      status: 'LEFT_MATCH',
      roomStatus: 'RUNNING',
      actorId: 'guest',
      wasHost: false,
      hostActorId: 'host',
      hostTransferredTo: null,
    });
    const guest = session.results.find((r) => r.actorId === 'guest')!;
    expect(guest.status).toBe('ACTIVE');
    expect(guest.eliminated).toBe(true);
    expect(guest.eliminationReason).toBe('MATCH_LEFT');
    expect(session.hostActorId).toBe('host');
  });

  it('transfers host privilege to another active player when the host leaves the match', async () => {
    const { prisma, session } = makeFakeDb('RUNNING');
    const result = await leaveMatch(prisma, 'room-1', 'hash-host', Date.now());

    expect(result).toEqual({
      sessionId: 'room-1',
      status: 'LEFT_MATCH',
      roomStatus: 'RUNNING',
      actorId: 'host',
      wasHost: true,
      hostActorId: 'guest',
      hostTransferredTo: 'guest',
    });
    expect(session.hostActorId).toBe('guest');
    expect(session.hostTokenHash).toBe('hash-guest');
    const host = session.results.find((r) => r.actorId === 'host')!;
    expect(host.status).toBe('ACTIVE');
    expect(host.eliminated).toBe(true);
    expect(host.eliminationReason).toBe('MATCH_LEFT');
  });

  it('rejects spectators and rooms that are not running', async () => {
    const running = makeFakeDb('RUNNING');
    await expect(leaveMatch(running.prisma, 'room-1', 'hash-spec', Date.now())).rejects.toMatchObject({ statusCode: 403 });

    const lobby = makeFakeDb('LOBBY');
    await expect(leaveMatch(lobby.prisma, 'room-1', 'hash-host', Date.now())).rejects.toMatchObject({
      statusCode: 409,
      code: 'ROOM_NOT_RUNNING',
    });
  });
});

describe('RoomRuntime.leaveMatchActor', () => {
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
        findUnique: async () => ({ status: 'FINISHED' }),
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

  it('moves departing host to watcher mode, transfers host in live state, and keeps match running', async () => {
    const { runtime, room, hostSocket, guestSocket, hostEvents, guestEvents } = makeRuntime();

    await runtime.leaveMatchActor('room-1', 'host', 'guest');

    expect(room.hostActorId).toBe('guest');
    expect(room.sockets.has('host')).toBe(false);
    expect(room.spectators.get('host')).toBe(hostSocket);
    expect(room.terminalStatus).toBeNull();

    // Departing host gets read-only waiting state with MATCH_LEFT reason.
    const hostState = [...hostEvents].reverse().find(([e]) => e === 'room:state')?.[1] as Record<string, unknown>;
    expect(hostState.readOnly).toBe(true);
    expect(hostState.hostActorId).toBe('guest');
    expect(hostState.you).toMatchObject({ actorId: 'host', isHost: false, forfeited: true, forfeitReason: 'MATCH_LEFT' });

    // Remaining guest sees themselves as the new host and can keep playing.
    const guestState = [...guestEvents].reverse().find(([e]) => e === 'room:state')?.[1] as Record<string, unknown>;
    expect(guestState.hostActorId).toBe('guest');
    expect(guestState.you).toMatchObject({ actorId: 'guest', isHost: true });
    expect(guestState.totalAnswerers).toBe(1);

    // Departing host can no longer answer.
    await expect(
      runtime.answer('room-1', 'host', { questionId: 'q1', choice: 'HIGHER', requestId: 'r1' }, hostSocket),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Remaining guest's answer immediately reveals the round since they are the sole eligible player.
    await runtime.answer('room-1', 'guest', { questionId: 'q1', choice: 'HIGHER', requestId: 'r2' }, guestSocket);
    expect(room.engine.phase).toBe('REVEAL');
  });

  it('finishes the match early when all players leave the match', async () => {
    const { runtime, room, finalize } = makeRuntime();

    await runtime.leaveMatchActor('room-1', 'host', 'guest');
    expect(room.terminalStatus).toBeNull();

    await runtime.leaveMatchActor('room-1', 'guest', 'guest');
    expect(room.engine.phase).toBe('FINISHED');
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(room.terminalStatus).toBe('FINISHED');
  });
});
