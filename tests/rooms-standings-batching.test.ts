import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { RoomRuntime, type ActiveRoom, type RoomSocket } from '../src/rooms/runtime';

describe('score race standings batching', () => {
  afterEach(() => vi.useRealTimers());

  function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    let score = 0;
    const emit = vi.fn();
    const socket: RoomSocket = { id: 's', emit, disconnect: vi.fn() };
    const engine = {
      mode: 'PVP_SCORE_RACE', phase: 'QUESTION', rulesVersion: 'v1',
      receiptFor: () => null,
      sweep: () => [],
      answer: () => ({ accepted: true, score: ++score }),
      standings: () => [{ actorId: 'a', nickname: 'A', score, eliminated: false }],
      stateFor: () => ({ you: { actorId: 'a', nickname: 'A' }, stateVersion: 1 }),
    };
    const room = {
      sessionId: 'room', roomCode: 'ABCD', engine, sockets: new Map([['a', socket]]), spectators: new Map(), disconnectCounts: new Map(),
      queue: Promise.resolve(), finalizing: false, finalized: false,
      terminalStatus: null, terminalAt: null,
    } as unknown as ActiveRoom;
    const runtime = new RoomRuntime({ prisma: {} as PrismaClient, finalizer: { finalize: async () => {} } });
    (runtime as unknown as { rooms: Map<string, ActiveRoom> }).rooms.set('room', room);
    const answer = () => runtime.answer('room', 'a', {
      questionId: 'q', choice: 'HIGHER', requestId: String(score),
    }, socket);
    const updates = () => emit.mock.calls.filter(([event]) => event === 'standings:updated');
    return { runtime, room, emit, answer, updates };
  }

  it('returns answers promptly and broadcasts one latest snapshot per window', async () => {
    const { room, answer, updates } = setup();
    expect((await answer()).accepted).toBe(true);
    await answer();
    await answer();
    expect(updates()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(99);
    expect(updates()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await room.queue;
    expect(updates()).toHaveLength(1);
    expect(updates()[0][1]).toEqual({ sessionId: 'room', serverNow: 1_100, standings: [
      { actorId: 'a', nickname: 'A', score: 3, eliminated: false },
    ] });
    await answer();
    await vi.advanceTimersByTimeAsync(100);
    await room.queue;
    expect(updates()).toHaveLength(2);
  });

  it('broadcasts safe shared-round answer progress to every player', async () => {
    const emits = new Map<string, ReturnType<typeof vi.fn>>();
    const sockets = new Map<string, RoomSocket>();
    const answered = new Set<string>();
    for (const actorId of ['a', 'b']) {
      const emit = vi.fn();
      emits.set(actorId, emit);
      sockets.set(actorId, { id: actorId, emit, disconnect: vi.fn() });
    }
    const engine = {
      mode: 'PVP_SPEED', phase: 'QUESTION', rulesVersion: 'v1',
      receiptFor: () => null,
      sweep: () => [],
      answer: ({ actorId }: { actorId: string }) => {
        answered.add(actorId);
        return { accepted: true };
      },
      revealWhenAllEligibleAnswered: () => [],
      standings: () => ['a', 'b'].map((actorId, i) => ({
        rank: i + 1, actorId, nickname: actorId, score: 7, streak: 2, maxStreak: 3,
        hp: 100, eliminated: false, answered: answered.has(actorId),
      })),
      stateFor: (actorId: string) => ({
        mode: 'PVP_SPEED', you: { actorId }, phase: 'QUESTION', question: { id: 'q', right: { id: 'secret' } },
        standings: null, roundResult: null,
      }),
    };
    const room = {
      sessionId: 'shared', roomCode: 'ABCD', engine, sockets, spectators: new Map(), disconnectCounts: new Map(),
      queue: Promise.resolve(), finalizing: false, finalized: false, terminalStatus: null, terminalAt: null,
    } as unknown as ActiveRoom;
    const runtime = new RoomRuntime({ prisma: {} as PrismaClient, finalizer: { finalize: async () => {} } });
    (runtime as unknown as { rooms: Map<string, ActiveRoom> }).rooms.set('shared', room);

    await runtime.answer('shared', 'a', { questionId: 'q', choice: 'HIGHER', requestId: 'a1' }, sockets.get('a')!);

    for (const actorId of ['a', 'b']) {
      const stateCall = emits.get(actorId)!.mock.calls.find(([event]) => event === 'room:state');
      expect(stateCall?.[1]).toMatchObject({ players: [
        { actorId: 'a', answered: true, connected: true },
        { actorId: 'b', answered: false, connected: true },
      ], answeredCount: 1, totalAnswerers: 2 });
      const payload = stateCall?.[1] as Record<string, unknown>;
      expect(payload.standings).toBeNull();
      expect(JSON.stringify(payload)).not.toMatch(/correctChoice|correct|value|score|choice/);
    }

    const socketOwner = (runtime as unknown as { socketOwner: WeakMap<RoomSocket, unknown> }).socketOwner;
    socketOwner.set(sockets.get('a')!, { sessionId: 'shared', actorId: 'a' });
    runtime.detach(sockets.get('a')!);
    const afterDisconnect = emits.get('b')!.mock.calls.filter(([event]) => event === 'room:state').at(-1)?.[1] as Record<string, unknown>;
    expect(afterDisconnect.players).toMatchObject([
      { actorId: 'a', answered: true, connected: false },
      { actorId: 'b', answered: false, connected: true },
    ]);
  });

  it('flushes before finished and discards pending updates on cancellation', async () => {
    const finished = setup();
    await finished.answer();
    finished.runtime.closeRoom('room', 'FINISHED');
    expect(finished.emit.mock.calls.map(([event]) => event)).toEqual([
      'room:state', 'standings:updated', 'room:ended', 'room:state',
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(finished.updates()).toHaveLength(1);

    const cancelled = setup();
    await cancelled.answer();
    cancelled.runtime.closeRoom('room', 'CANCELLED');
    await vi.advanceTimersByTimeAsync(100);
    await cancelled.room.queue;
    expect(cancelled.updates()).toHaveLength(0);
  });

  it('flushes pending standings before the engine finishes', async () => {
    const { runtime, room, answer, emit, updates } = setup();
    await answer();
    const internals = runtime as unknown as {
      finalizeRoom: () => Promise<void>;
      publishEvent: (room: ActiveRoom, event: { type: string }, now: number) => Promise<void>;
    };
    internals.finalizeRoom = vi.fn(async () => {});
    await internals.publishEvent(room, { type: 'FINISHED' }, 1_000);
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      'room:state', 'standings:updated', 'room:state',
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(updates()).toHaveLength(1);
  });

  it('does not publish a timer callback queued before cancellation', async () => {
    const { runtime, room, answer, updates } = setup();
    await answer();
    let release!: () => void;
    room.queue = new Promise<void>((resolve) => { release = resolve; });
    await vi.advanceTimersByTimeAsync(100);
    runtime.closeRoom('room', 'CANCELLED');
    release();
    await room.queue;
    expect(updates()).toHaveLength(0);
  });

  it('flushes and clears pending updates on stop', async () => {
    const { runtime, answer, updates } = setup();
    await answer();
    runtime.stop();
    expect(updates()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(updates()).toHaveLength(1);
  });
});
