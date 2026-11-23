import { describe, expect, it } from 'vitest';
import { getRoomState, kickPlayer } from '../src/rooms/service';

function makeFakeRoomDb(options: { playsetTitle?: string; snapshotTitle?: string } = {}) {
  const future = new Date(Date.now() + 86_400_000);
  const session = {
    id: 'room-1',
    kind: 'ROOM',
    status: 'LOBBY',
    mode: 'PVP_SCORE_RACE',
    rulesVersion: 'pvp-score-race-1.1.0',
    playsetId: 'set-movies',
    roomCode: 'P884KQ',
    hostActorId: 'host',
    hostTokenHash: 'hash-host',
    settings: { mode: 'PVP_SCORE_RACE', minPlayers: 2, maxPlayers: 35, lobbyTtlMs: 1_800_000, matchDurationMs: 300_000 },
    snapshot: options.snapshotTitle ? { title: options.snapshotTitle, items: [], pendingStart: true } : { pendingStart: true },
    playset: options.playsetTitle ? { title: options.playsetTitle } : null,
    createdAt: new Date(1_000),
    startedAt: null,
    finishedAt: null,
    results: [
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
    ],
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    $queryRaw: async () => [{ id: session.id }],
    gameSession: {
      findUnique: async () => session,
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
});
