import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { RoomRuntime, type RoomSocket, type ActiveRoom } from '../src/rooms/runtime';
import { getRoomState } from '../src/rooms/service';
import { cancelSoleDisconnectedLobby, transferFinishedHost, transferLobbyHost } from '../src/rooms/postmatch';

vi.mock('../src/rooms/service', () => ({ getRoomState: vi.fn(), readRoomSettings: vi.fn() }));
vi.mock('../src/rooms/postmatch', () => ({ cancelSoleDisconnectedLobby: vi.fn(), transferFinishedHost: vi.fn(), transferLobbyHost: vi.fn() }));

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const socket = (id: string): RoomSocket => ({ id, emit: vi.fn(), disconnect: vi.fn() });

describe('postmatch runtime presence', () => {
  let now: number;
  let host: string;
  let runtime: RoomRuntime;
  let status: 'FINISHED' | 'LOBBY';
  const results = [
    { actorId: 'host', nickname: 'Host', status: 'FINALIZED', role: 'PLAYER' },
    { actorId: 'early', nickname: 'Early', status: 'FINALIZED', role: 'PLAYER' },
    { actorId: 'late', nickname: 'Late', status: 'FINALIZED', role: 'PLAYER' },
  ];
  beforeEach(() => {
    vi.clearAllMocks(); now = 1_000; host = 'host'; status = 'FINISHED';
    vi.mocked(getRoomState).mockImplementation(async (_p, _s, token) => ({
      sessionId: 'room', roomCode: 'CODE', status, phase: status,
      finishedAt: new Date(1_000).toISOString(), hostActorId: host,
      you: { actorId: token, nickname: token, isHost: token === host, role: 'PLAYER' }, players: [],
    } as never));
    vi.mocked(transferFinishedHost).mockImplementation(async (_p, _s, connected) => {
      host = ['early', 'late'].find(id => connected.has(id)) ?? host;
      return host;
    });
    vi.mocked(cancelSoleDisconnectedLobby).mockResolvedValue(true);
    vi.mocked(transferLobbyHost).mockResolvedValue(null);
    runtime = new RoomRuntime({ prisma: { gameSession: { findUnique: async () => ({
      status: 'FINISHED', hostActorId: host, results, settings: {},
    }) } } as unknown as PrismaClient, finalizer: { finalize: async () => {} }, now: () => now });
  });

  it('recovers finished presence after restart and transfers to earliest connected after grace', async () => {
    const late = socket('late'), early = socket('early');
    await runtime.attach('room', 'late', late); await flush();
    await runtime.attach('room', 'early', early); await flush();
    expect(late.disconnect).not.toHaveBeenCalled();
    expect(runtime.isPostmatchSocket('room', 'late', late)).toBe(true);
    expect(runtime.isPostmatchSocket('room', 'late', socket('impostor'))).toBe(false);
    now += 29_999; await runtime.sweepOnce(); await flush();
    expect(transferFinishedHost).not.toHaveBeenCalled();
    now += 1; await runtime.sweepOnce(); await flush();
    expect(host).toBe('early');
    expect(early.emit).toHaveBeenCalledWith('room:postmatch', expect.objectContaining({ hostActorId: 'early', connectedActorIds: ['late', 'early'] }));
    const oldHost = socket('host'); await runtime.attach('room', 'host', oldHost); await flush();
    expect(host).toBe('early');
  });

  it('resets absence when the host returns before grace', async () => {
    const guest = socket('early'), hostSocket = socket('host');
    await runtime.attach('room', 'early', guest); await flush();
    now += 20_000; await runtime.attach('room', 'host', hostSocket); await flush();
    now += 20_000; await runtime.sweepOnce(); await flush();
    expect(transferFinishedHost).not.toHaveBeenCalled();
  });

  it('migrates the finished engine after receipt expiry without disconnecting', async () => {
    const guest = socket('early');
    const room = { sessionId: 'room', roomCode: 'CODE', terminalStatus: 'FINISHED', terminalAt: now,
      sockets: new Map([['early', guest]]), spectators: new Map(), disconnectCounts: new Map(), queue: Promise.resolve(), hostAbsentSince: null,
      postmatchChecking: false, postmatchDirty: false, hostTransferAttempted: false,
      engine: { stateFor: () => ({ you: { actorId: 'early', nickname: 'Early' } }) },
    } as unknown as ActiveRoom;
    (runtime as unknown as { rooms: Map<string, ActiveRoom> }).rooms.set('room', room);
    now += 30_000; await runtime.sweepOnce(); await flush();
    expect(runtime.hasRoom('room')).toBe(false);
    expect(guest.disconnect).not.toHaveBeenCalled();
    const replacement = socket('replacement');
    await runtime.attach('room', 'early', replacement); await flush();
    expect(replacement.disconnect).not.toHaveBeenCalled();
    expect(replacement.emit).toHaveBeenCalledWith('room:postmatch', expect.any(Object));
  });

  it('cancels a sole lobby disconnect but not a replaced socket', async () => {
    status = 'LOBBY';
    const first = socket('first'), second = socket('second');
    await runtime.attach('room', 'host', first);
    await runtime.attach('room', 'host', second);
    runtime.detach(first); await flush();
    expect(cancelSoleDisconnectedLobby).not.toHaveBeenCalled();
    runtime.detach(second); await flush();
    expect(cancelSoleDisconnectedLobby).toHaveBeenCalledWith(expect.anything(), 'room', 'host', now);
  });
});
