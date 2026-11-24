import type { PrismaClient, StaffRole } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import type { GameRuntime } from '../games/runtime';
import type { RoomRuntime } from '../rooms/runtime';
import { adminForceEndRoom, adminKickParticipant } from '../rooms/service';
import { writeAudit } from './audit';
import { getSettings } from './flags';

export async function getAdminLiveOverview(
  prisma: PrismaClient,
  env: Env,
  deps: { runtime: GameRuntime; roomRuntime?: RoomRuntime },
) {
  const [settings, dbRooms] = await Promise.all([
    getSettings(prisma, env),
    prisma.gameSession.findMany({
      where: { kind: 'ROOM', status: { in: ['LOBBY', 'RUNNING', 'FINALIZING'] } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        playset: { select: { title: true } },
        results: {
          where: { status: 'ACTIVE' },
          select: { actorId: true, nickname: true, role: true, score: true, eliminated: true },
        },
      },
    }),
  ]);

  const roomSnap = deps.roomRuntime?.adminSnapshot() ?? {
    activeRooms: 0,
    lobbyRooms: 0,
    postmatchRooms: 0,
    connectedSockets: 0,
    rooms: [],
  };
  const soloStats = deps.runtime.stats();
  const runtimeById = new Map(roomSnap.rooms.map((r) => [r.sessionId, r]));

  return {
    summary: {
      activeRooms: roomSnap.activeRooms,
      lobbyRooms: roomSnap.lobbyRooms,
      postmatchRooms: roomSnap.postmatchRooms,
      connectedSockets: roomSnap.connectedSockets,
      liveSoloSessions: soloStats.liveSessions,
      soloRunning: soloStats.running,
    },
    settings: {
      maintenanceBanner: settings.maintenanceBanner,
      features: settings.features,
    },
    rooms: dbRooms.map((row) => {
      const live = runtimeById.get(row.id);
      const players = row.results.filter((r) => r.role === 'PLAYER');
      const spectators = row.results.filter((r) => r.role === 'SPECTATOR');
      const host = players.find((p) => p.actorId === row.hostActorId);
      return {
        sessionId: row.id,
        roomCode: row.roomCode,
        mode: row.mode,
        status: row.status,
        phase: live?.phase ?? row.status,
        playsetId: row.playsetId,
        playsetTitle: row.playset?.title ?? row.playsetId,
        hostActorId: row.hostActorId,
        hostNickname: host?.nickname ?? null,
        playerCount: players.length,
        spectatorCount: spectators.length,
        connectedPlayers: live?.connectedPlayers ?? 0,
        connectedSpectators: live?.connectedSpectators ?? 0,
        createdAt: row.createdAt.toISOString(),
        startedAt: row.startedAt ? row.startedAt.toISOString() : null,
        participants: row.results.map((r) => ({
          actorId: r.actorId,
          nickname: r.nickname,
          role: r.role,
          score: r.score,
          eliminated: r.eliminated,
          isHost: r.actorId === row.hostActorId,
        })),
      };
    }),
  };
}

export async function lookupSession(prisma: PrismaClient, query: string) {
  const q = query.trim();
  if (!q) throw ApiError.badRequest('Enter a session ID or room code.');

  const row = await prisma.gameSession.findFirst({
    where: {
      OR: [{ id: q }, { roomCode: q.toUpperCase() }],
    },
    include: {
      playset: { select: { id: true, title: true } },
      results: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) throw ApiError.notFound('Session not found.');

  return {
    id: row.id,
    roomCode: row.roomCode,
    kind: row.kind,
    mode: row.mode,
    status: row.status,
    playsetId: row.playsetId,
    playsetTitle: row.playset?.title ?? row.playsetId,
    hostActorId: row.hostActorId,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    participants: row.results.map((r) => ({
      actorId: r.actorId,
      nickname: r.nickname,
      role: r.role,
      status: r.status,
      score: r.score,
      eliminated: r.eliminated,
      eliminationReason: r.eliminationReason,
      disconnectCount: r.disconnectCount,
      isHost: r.actorId === row.hostActorId,
    })),
  };
}

export async function adminForceEndRoomAction(
  prisma: PrismaClient,
  roomRuntime: RoomRuntime | undefined,
  input: { sessionId: string; reason: string; actorUserId: string; actorRole: StaffRole },
) {
  const res = await adminForceEndRoom(prisma, input.sessionId, { reason: input.reason });
  roomRuntime?.closeRoom(input.sessionId, 'CANCELLED', {
    endedBy: 'ADMIN',
    endReason: input.reason,
  });
  await writeAudit(prisma, {
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: 'ROOM_FORCE_ENDED',
    targetType: 'game_session',
    targetId: input.sessionId,
    reason: input.reason,
    metadata: { roomCode: res.roomCode, previousStatus: res.previousStatus },
  });
  return res;
}

export async function adminKickParticipantAction(
  prisma: PrismaClient,
  roomRuntime: RoomRuntime | undefined,
  input: {
    sessionId: string;
    actorId: string;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const res = await adminKickParticipant(prisma, input.sessionId, input.actorId);
  roomRuntime?.disconnectActor(input.sessionId, input.actorId, {
    kickedBy: 'ADMIN',
    reason: input.reason,
  });
  await roomRuntime?.notifyLobbyChanged(input.sessionId);
  await writeAudit(prisma, {
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: 'ROOM_PARTICIPANT_KICKED',
    targetType: 'game_session',
    targetId: input.sessionId,
    reason: input.reason,
    metadata: { kickedActorId: input.actorId },
  });
  return res;
}
