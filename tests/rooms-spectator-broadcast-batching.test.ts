import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { RoomRuntime, type ActiveRoom, type RoomSocket } from '../src/rooms/runtime';

describe('spectator state broadcast batching', () => {
  afterEach(() => vi.useRealTimers());

  it('builds at most one snapshot per 500ms window and fans out only changed public state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);

    const players = Array.from({ length: 35 }, (_, index) => ({
      actorId: `player-${index}`,
      nickname: `Player ${index}`,
      score: 0,
      eliminated: false,
    }));
    let stateVersion = 1;
    let snapshotBuilds = 0;
    const engine = {
      watchState(now: number) {
        snapshotBuilds += 1;
        return { stateVersion, serverNow: now, phase: 'QUESTION', standings: players.map((player) => ({ ...player })) };
      },
      standings: () => players.map((player) => ({ ...player })),
    };
    const spectatorEmits = Array.from({ length: 10 }, (_, index) => vi.fn());
    const spectators = new Map<string, RoomSocket>(spectatorEmits.map((emit, index) => [
      `spectator-${index}`,
      { id: `socket-${index}`, emit, disconnect: vi.fn() },
    ]));
    const room = {
      sessionId: 'room',
      engine,
      sockets: new Map(players.map((player) => [player.actorId, { id: player.actorId, emit: vi.fn(), disconnect: vi.fn() }])),
      spectators,
      disconnectCounts: new Map<string, number>(),
    } as unknown as ActiveRoom;
    const runtime = new RoomRuntime({ prisma: {} as PrismaClient, finalizer: { finalize: async () => {} } });
    const broadcast = (runtime as unknown as { broadcastWatch: (room: ActiveRoom, now: number) => void }).broadcastWatch;

    // A 500ms burst of player updates should produce one 35-player projection,
    // followed by a single fanout to the ten spectators.
    for (let i = 0; i < 100; i += 1) broadcast.call(runtime, room, 1_000 + i);
    await vi.advanceTimersByTimeAsync(499);
    expect(snapshotBuilds).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshotBuilds).toBe(1);
    expect(spectatorEmits.reduce((sum, emit) => sum + emit.mock.calls.length, 0)).toBe(10);
    expect(spectatorEmits[0].mock.calls[0][1]).toMatchObject({ stateVersion: 1, players: { length: 35 } });

    // A later window with no changed public state still builds at most one
    // candidate snapshot, but avoids sending ten duplicate full snapshots.
    for (let i = 0; i < 100; i += 1) broadcast.call(runtime, room, 1_500 + i);
    await vi.advanceTimersByTimeAsync(500);
    expect(snapshotBuilds).toBe(2);
    expect(spectatorEmits.reduce((sum, emit) => sum + emit.mock.calls.length, 0)).toBe(10);

    // The latest changed score is included in the next bounded update.
    players[0].score = 1;
    stateVersion += 1;
    broadcast.call(runtime, room, 2_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(snapshotBuilds).toBe(3);
    expect(spectatorEmits.reduce((sum, emit) => sum + emit.mock.calls.length, 0)).toBe(20);
    expect(spectatorEmits[0].mock.calls[1][1]).toMatchObject({ stateVersion: 2 });
    expect((spectatorEmits[0].mock.calls[1][1] as { players: Array<{ actorId: string; score: number }> }).players[0])
      .toMatchObject({ actorId: 'player-0', score: 1 });
  });
});
