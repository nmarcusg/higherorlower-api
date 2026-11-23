import { describe, expect, it } from 'vitest';
import { getRoomState, kickPlayer, transferHostInLobby, updateRoomSettings } from '../src/rooms/service';

function makeFakeRoomDb(options: {
  playsetTitle?: string;
  snapshotTitle?: string;
  mode?: 'PVP_SPEED' | 'PVP_SCORE_RACE' | 'PVP_SPEED_STREAK' | 'PVP_SPEED_HP';
  status?: 'LOBBY' | 'RUNNING' | 'FINISHED' | 'CANCELLED';
  settings?: Record<string, unknown>;
  includeSpectator?: boolean;
} = {}) {
  const future = new Date(Date.now() + 86_400_000);
  const results = [
    {
      id: 'res-host',
      sessionId: 'room-1',
      actorId: 'host',
      nickname: 'HostUser',
      tokenHash: 'hash-host',
      credentialExpiresAt: future,
      status: 'ACTIVE',
      role: 'PLAYER',
      score: 0,
      maxStreak: 0,
      finalHp: null,
      eliminated: false,
      disconnectCount: 0,
      eliminationReason: null,
      createdAt: new Date(1_000),
      finishedAt: null,
    },
    {
      id: 'res-guest',
      sessionId: 'room-1',
      actorId: 'guest',
      nickname: 'Nico',
      tokenHash: 'hash-guest',
      credentialExpiresAt: future,
      status: 'ACTIVE',
      role: 'PLAYER',
      score: 0,
      maxStreak: 0,
      finalHp: null,
      eliminated: false,
      disconnectCount: 0,
      eliminationReason: null,
      createdAt: new Date(2_000),
      finishedAt: null,
    },
  ];
  if (options.includeSpectator) {
    results.push({
      id: 'res-spec',
      sessionId: 'room-1',
      actorId: 'spectator-1',
      nickname: 'Watcher',
      tokenHash: 'hash-spec',
      credentialExpiresAt: future,
      status: 'ACTIVE',
      role: 'SPECTATOR',
      score: 0,
      maxStreak: 0,
      finalHp: null,
      eliminated: false,
      disconnectCount: 0,
      eliminationReason: null,
      createdAt: new Date(3_000),
      finishedAt: null,
    });
  }

  const session = {
    id: 'room-1',
    kind: 'ROOM',
    status: options.status ?? 'LOBBY',
    mode: options.mode ?? 'PVP_SCORE_RACE',
    rulesVersion: 'pvp-score-race-1.1.0',
    playsetId: 'set-movies',
    roomCode: 'P884KQ',
    hostActorId: 'host',
    hostTokenHash: 'hash-host',
    settings: options.settings ?? {
      mode: 'PVP_SCORE_RACE',
      minPlayers: 2,
      maxPlayers: 35,
      lobbyTtlMs: 1_800_000,
      matchDurationMs: 300_000,
      roundCount: 0,
      roundDurationMs: 0,
    },
    snapshot: options.snapshotTitle ? { title: options.snapshotTitle, items: [], pendingStart: true } : { pendingStart: true },
    playset: options.playsetTitle ? { title: options.playsetTitle } : null,
    createdAt: new Date(1_000),
    startedAt: null,
    finishedAt: null,
    results,
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    $queryRaw: async () => [{ id: session.id }],
    gameSession: {
      findUnique: async () => session,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(session, data);
        return session;
      },
    },
    gameResult: {
      findFirst: async ({ where }: { where: { sessionId: string; tokenHash: string } }) => {
        const member = session.results.find((r) => r.sessionId === where.sessionId && r.tokenHash === where.tokenHash);
        if (!member) return null;
        return { ...member, session };
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of session.results) {
          if (where.sessionId && row.sessionId !== where.sessionId) continue;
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

describe('kickPlayer and room playsetTitle state', () => {
  it('exposes playsetTitle from playset relation or snapshot fallback for both host and guest', async () => {
    const withRelation = makeFakeRoomDb({ playsetTitle: 'Top Rated Movies', snapshotTitle: 'Stale Title' });
    const hostState = await getRoomState(withRelation.prisma, 'room-1', 'hash-host', 2_000);
    const guestState = await getRoomState(withRelation.prisma, 'room-1', 'hash-guest', 2_000);
    expect(hostState.playsetTitle).toBe('Top Rated Movies');
    expect(guestState.playsetTitle).toBe('Top Rated Movies');

    const withSnapshotFallback = makeFakeRoomDb({ snapshotTitle: 'YouTube Subscribers' });
    const fallbackState = await getRoomState(withSnapshotFallback.prisma, 'room-1', 'hash-guest', 2_000);
    expect(fallbackState.playsetTitle).toBe('YouTube Subscribers');
  });

  it('allows host to kick a player, revokes their token, and rejects non-host or self-kick', async () => {
    const { prisma, session } = makeFakeRoomDb({ playsetTitle: 'Top Rated Movies' });
    const now = 5_000;

    // Non-host cannot kick.
    await expect(kickPlayer(prisma, 'room-1', 'hash-guest', 'host', now)).rejects.toMatchObject({ statusCode: 403 });

    // Host cannot kick themselves.
    await expect(kickPlayer(prisma, 'room-1', 'hash-host', 'host', now)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CANNOT_KICK_HOST',
    });

    // Host kicks guest.
    const nextState = await kickPlayer(prisma, 'room-1', 'hash-host', 'guest', now);
    const kicked = session.results.find((r) => r.actorId === 'guest')!;
    expect(kicked.status).toBe('ABANDONED');
    expect(kicked.credentialExpiresAt.getTime()).toBe(now);
    expect(nextState.players.map((p) => p.actorId)).toEqual(['host']);
    expect(nextState.capacity.current).toBe(1);
  });

  it('normalizes mode transitions in updateRoomSettings when switching out of score race', async () => {
    const { prisma } = makeFakeRoomDb({
      mode: 'PVP_SCORE_RACE',
      settings: {
        mode: 'PVP_SCORE_RACE',
        minPlayers: 2,
        maxPlayers: 35,
        lobbyTtlMs: 1_800_000,
        matchDurationMs: 300_000,
        roundCount: 0,
        roundDurationMs: 0,
      },
    });
    const now = 5_000;

    // Switching from PVP_SCORE_RACE to PVP_SPEED with only { mode } must use valid round defaults.
    const speedState = await updateRoomSettings(prisma, 'room-1', 'hash-host', { mode: 'PVP_SPEED' }, now);
    expect(speedState.mode).toBe('PVP_SPEED');
    expect(speedState.settings).toMatchObject({ roundCount: 5, roundDurationMs: 15_000 });

    // Switching with explicit round settings persists those exact values.
    const hpState = await updateRoomSettings(
      prisma,
      'room-1',
      'hash-host',
      { mode: 'PVP_SPEED_HP', roundCount: 10, answerTimeSeconds: 5 },
      now + 100,
    );
    expect(hpState.mode).toBe('PVP_SPEED_HP');
    expect(hpState.settings).toMatchObject({ roundCount: 10, roundDurationMs: 5_000 });

    // Switching back to PVP_SCORE_RACE keeps valid match duration.
    const raceState = await updateRoomSettings(prisma, 'room-1', 'hash-host', { mode: 'PVP_SCORE_RACE' }, now + 200);
    expect(raceState.mode).toBe('PVP_SCORE_RACE');
    expect(raceState.settings).toMatchObject({ matchDurationMs: 300_000 });
  });

  it('allows host to transfer host privileges manually in the lobby and enforces guards', async () => {
    const { prisma, session } = makeFakeRoomDb({
      playsetTitle: 'Top Rated Movies',
      includeSpectator: true,
    });
    const now = 5_000;

    // Non-host cannot transfer host.
    await expect(transferHostInLobby(prisma, 'room-1', 'hash-guest', 'host', now)).rejects.toMatchObject({
      statusCode: 403,
    });

    // Host cannot transfer to themselves.
    await expect(transferHostInLobby(prisma, 'room-1', 'hash-host', 'host', now)).rejects.toMatchObject({
      statusCode: 400,
      code: 'ALREADY_HOST',
    });

    // Host cannot transfer to a spectator.
    await expect(transferHostInLobby(prisma, 'room-1', 'hash-host', 'spectator-1', now)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CANNOT_TRANSFER_TO_SPECTATOR',
    });

    // Unknown or inactive target is rejected.
    await expect(transferHostInLobby(prisma, 'room-1', 'hash-host', 'missing-actor', now)).rejects.toMatchObject({
      statusCode: 404,
    });

    // Valid transfer moves ownership while keeping former host active as a player.
    const transferred = await transferHostInLobby(prisma, 'room-1', 'hash-host', 'guest', now);
    expect(transferred.previousHostActorId).toBe('host');
    expect(transferred.hostActorId).toBe('guest');
    expect(transferred.hostNickname).toBe('Nico');
    expect(session.hostActorId).toBe('guest');
    expect(session.hostTokenHash).toBe('hash-guest');
    expect(transferred.state.hostActorId).toBe('guest');
    expect(transferred.state.you?.isHost).toBe(false);
    expect(transferred.state.players.find((p) => p.actorId === 'guest')?.isHost).toBe(true);
    expect(session.results.find((r) => r.actorId === 'host')?.status).toBe('ACTIVE');

    // Former host can no longer update settings; new host can.
    await expect(updateRoomSettings(prisma, 'room-1', 'hash-host', { mode: 'PVP_SPEED' }, now)).rejects.toMatchObject({
      statusCode: 403,
    });
    const updatedByNewHost = await updateRoomSettings(prisma, 'room-1', 'hash-guest', { mode: 'PVP_SPEED' }, now);
    expect(updatedByNewHost.mode).toBe('PVP_SPEED');

    // Manual lobby transfer is rejected outside LOBBY.
    session.status = 'RUNNING';
    await expect(transferHostInLobby(prisma, 'room-1', 'hash-guest', 'host', now)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ROOM_NOT_IN_LOBBY',
    });
  });
});
