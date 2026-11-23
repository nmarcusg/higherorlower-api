import { describe, expect, it } from 'vitest';
import { SpeedEngine } from '../src/rooms/engine';
import { PVP_SPEED_PRESET } from '../src/rooms/presets';
import { RoomRuntime, type ActiveRoom, type RoomSocket } from '../src/rooms/runtime';

const items = [
  { id: 'secret-a', name: 'Secret Alpha', value: 1, displayValue: '1', imageUrl: null },
  { id: 'secret-b', name: 'Secret Beta', value: 2, displayValue: '2', imageUrl: null },
  { id: 'secret-c', name: 'Secret Gamma', value: 3, displayValue: '3', imageUrl: null },
];

describe('room spectator runtime', () => {
  it('serves a question-free leaderboard state and rejects spectator answers before receipts', async () => {
    const engine = new SpeedEngine({
      sessionId: 'watch-room',
      players: [{ actorId: 'host', nickname: 'Host' }, { actorId: 'guest', nickname: 'Guest' }],
      items,
      settings: { ...PVP_SPEED_PRESET, countdownMs: 0, roundCount: 2 },
      startTime: 0,
      rulesVersion: 'test',
      random: () => 0.25,
      questionIds: () => 'question-secret',
    });
    engine.sweep(0);
    const spectator: RoomSocket = { id: 'watch', emit: () => undefined, disconnect: () => undefined };
    const room = {
      sessionId: 'watch-room', roomCode: 'ABCD', engine, sockets: new Map(), spectators: new Map([['viewer', spectator]]),
      disconnectCounts: new Map([['host', 1], ['guest', 0]]), queue: Promise.resolve(), finalizing: false,
      finalized: false, terminalStatus: null, terminalAt: null, hostAbsentSince: null, postmatchChecking: false,
      postmatchDirty: false, hostTransferAttempted: false,
    } as unknown as ActiveRoom;
    const runtime = new RoomRuntime({ prisma: {} as never, finalizer: { finalize: async () => undefined }, now: () => 10 });
    const internals = runtime as unknown as { rooms: Map<string, ActiveRoom>; socketOwner: WeakMap<RoomSocket, { sessionId: string; actorId: string; role: 'SPECTATOR' }> };
    internals.rooms.set(room.sessionId, room);
    internals.socketOwner.set(spectator, { sessionId: room.sessionId, actorId: 'viewer', role: 'SPECTATOR' });

    const state = runtime.stateFor(room.sessionId, 'viewer', spectator) as unknown as Record<string, unknown>;
    // Spectators follow the same question card as players, but the next value
    // and the correct answer stay hidden until the synchronized reveal.
    const question = state.question as { id?: string; right?: Record<string, unknown> } | null;
    expect(question?.id).toBe('question-secret');
    expect(question?.right).not.toHaveProperty('value');
    expect(question?.right).not.toHaveProperty('displayValue');
    expect(JSON.stringify(state)).not.toContain('correctChoice');
    expect(state.players).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorId: 'host', disconnectCount: 1, connected: false }),
    ]));
    await expect(runtime.answer(room.sessionId, 'viewer', {
      questionId: 'question-secret', choice: 'HIGHER', requestId: 'receipt-secret',
    }, spectator)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('records a genuine disconnect even when the player reconnects before the queued write', async () => {
    let now = 0;
    let disconnectCount = 0;
    let forfeited = false;
    const prisma = {
      gameSession: { findUnique: async () => ({ status: 'RUNNING' }) },
      gameResult: {
        findFirst: async () => ({ disconnectCount }),
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          if ('disconnectCount' in data) disconnectCount += 1;
          if ('eliminationReason' in data) forfeited = true;
          return { count: 1 };
        },
      },
      $transaction: async (callback: (tx: unknown) => unknown) => callback(prisma),
      $queryRaw: async () => [{ id: 'watch-room' }],
    } as never;
    const engine = new SpeedEngine({ sessionId: 'watch-room', players: [{ actorId: 'host', nickname: 'Host' }, { actorId: 'guest', nickname: 'Guest' }],
      items, settings: { ...PVP_SPEED_PRESET }, startTime: 0, rulesVersion: 'test' });
    const room = { sessionId: 'watch-room', roomCode: 'ABCD', engine, sockets: new Map<string, RoomSocket>(),
      spectators: new Map(), disconnectCounts: new Map<string, number>(), queue: Promise.resolve(), finalizing: false,
      finalized: false, terminalStatus: null, terminalAt: null, hostAbsentSince: null, postmatchChecking: false,
      postmatchDirty: false, hostTransferAttempted: false } as unknown as ActiveRoom;
    const events: unknown[] = [];
    const oldSocket: RoomSocket = { id: 'old', emit: () => undefined, disconnect: () => undefined };
    const returned: RoomSocket = { id: 'new', emit: (_event, payload) => events.push(payload), disconnect: () => undefined };
    room.sockets.set('host', oldSocket);
    const runtime = new RoomRuntime({ prisma, finalizer: { finalize: async () => undefined }, now: () => now });
    const internals = runtime as unknown as { rooms: Map<string, ActiveRoom>; socketOwner: WeakMap<RoomSocket, { sessionId: string; actorId: string }>; replaceSocket: (sessionId: string, actorId: string, socket: RoomSocket) => void };
    internals.rooms.set(room.sessionId, room);
    internals.socketOwner.set(oldSocket, { sessionId: room.sessionId, actorId: 'host' });

    runtime.detach(oldSocket);
    // This is a confirmed disconnect followed by a slow reconnect, not socket replacement.
    room.sockets.set('host', returned);
    internals.socketOwner.set(returned, { sessionId: room.sessionId, actorId: 'host' });
    now = 20_000;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disconnectCount).toBe(1);
    expect(room.disconnectCounts.get('host')).toBe(1);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ disconnectCount: 1, reconnected: true })]));
    expect(room.engine.standings().find((player) => player.actorId === 'host')?.eliminated).toBe(false);

    const replaced = { id: 'replaced', emit: () => undefined, disconnect: () => undefined } as RoomSocket;
    const replacement = { id: 'replacement', emit: () => undefined, disconnect: () => undefined } as RoomSocket;
    room.sockets.set('guest', replaced);
    internals.socketOwner.set(replaced, { sessionId: room.sessionId, actorId: 'guest' });
    internals.replaceSocket(room.sessionId, 'guest', replacement);
    runtime.detach(replaced);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disconnectCount).toBe(1);

    runtime.detach(returned);
    now = 21_000;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disconnectCount).toBe(2);
    expect(forfeited).toBe(false);
    expect(room.engine.standings().find((player) => player.actorId === 'host')?.eliminated).toBe(false);
    const returnedAgain: RoomSocket = { id: 'newer', emit: () => undefined, disconnect: () => undefined };
    room.sockets.set('host', returnedAgain);
    internals.socketOwner.set(returnedAgain, { sessionId: room.sessionId, actorId: 'host' });
    runtime.detach(returnedAgain);
    now = 22_000;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disconnectCount).toBe(3);
    expect(forfeited).toBe(true);
    expect(room.engine.standings().find((player) => player.actorId === 'host')?.eliminated).toBe(true);
  });

  it('does not count disconnects or cancel a lobby during graceful shutdown', () => {
    let transactions = 0;
    const prisma = {
      $transaction: async () => { transactions += 1; return false; },
    } as never;
    const engine = new SpeedEngine({ sessionId: 'shutdown-room', players: [{ actorId: 'host', nickname: 'Host' }, { actorId: 'guest', nickname: 'Guest' }],
      items, settings: { ...PVP_SPEED_PRESET }, startTime: 0, rulesVersion: 'test' });
    const room = { sessionId: 'shutdown-room', roomCode: 'ABCD', engine, sockets: new Map<string, RoomSocket>(),
      spectators: new Map(), disconnectCounts: new Map<string, number>(), queue: Promise.resolve(), finalizing: false,
      finalized: false, terminalStatus: null, terminalAt: null, hostAbsentSince: null, postmatchChecking: false,
      postmatchDirty: false, hostTransferAttempted: false } as unknown as ActiveRoom;
    const runtime = new RoomRuntime({ prisma, finalizer: { finalize: async () => undefined } });
    const internals = runtime as unknown as {
      rooms: Map<string, ActiveRoom>;
      lobbySockets: Map<string, Map<string, RoomSocket>>;
      socketOwner: WeakMap<RoomSocket, { sessionId: string; actorId: string }>;
    };
    internals.rooms.set(room.sessionId, room);
    const running = { id: 'running', emit: () => undefined, disconnect: () => undefined } as RoomSocket;
    room.sockets.set('host', running);
    internals.socketOwner.set(running, { sessionId: room.sessionId, actorId: 'host' });

    const lobby = { id: 'lobby', emit: () => undefined, disconnect: () => undefined } as RoomSocket;
    internals.lobbySockets.set('lobby-room', new Map([['host', lobby]]));
    internals.socketOwner.set(lobby, { sessionId: 'lobby-room', actorId: 'host' });
    runtime.stop();
    runtime.detach(running);
    runtime.detach(lobby);

    expect(room.sockets.has('host')).toBe(false);
    expect(internals.lobbySockets.get('lobby-room')?.has('host')).toBe(false);
    expect(transactions).toBe(0);
  });
});
