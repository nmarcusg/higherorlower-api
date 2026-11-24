import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { getRoomState, type RoomStateView } from './service';

const MS_PER_DAY = 86_400_000;
const POSTMATCH_TTL_MS = 30 * 60_000;
const HOST_GRACE_MS = 30_000;

function settingsObject(value: Prisma.JsonValue): Record<string, Prisma.JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, Prisma.JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) if (entry !== undefined) result[key] = entry;
  return result;
}

/** Create one successor per finished room, or retrieve an already-created successor. */
export async function createRematch(
  prisma: PrismaClient, sessionId: string, tokenHash: string, now = Date.now(), ttlDays = 7,
): Promise<RoomStateView> {
  const nextId = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "game_sessions" WHERE "id" = ${sessionId} FOR UPDATE
    `;
    if (!locked.length) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUniqueOrThrow({ where: { id: sessionId }, include: { results: true } });
    const member = session.results.find((result) => result.tokenHash === tokenHash);
    if (!member) throw ApiError.forbidden('This game token does not belong to this room.');
    if (member.credentialExpiresAt.getTime() <= now) throw ApiError.unauthorized('This game token has expired or was revoked.');
    if (session.kind !== 'ROOM' || session.status !== 'FINISHED') {
      throw ApiError.conflict('This room has not finished.', 'ROOM_NOT_FINISHED');
    }
    if (member.status !== 'FINALIZED') throw ApiError.forbidden('This participant is no longer active in the room.');
    const settings = settingsObject(session.settings);
    if (typeof settings.nextSessionId === 'string') return settings.nextSessionId;
    if (!session.finishedAt || now - session.finishedAt.getTime() >= POSTMATCH_TTL_MS) {
      throw ApiError.conflict('The rematch window has expired.', 'ROOM_REMATCH_EXPIRED');
    }
    if (member.actorId !== session.hostActorId) throw ApiError.forbidden('Only the host can create a rematch.');
    if (!session.roomCode) throw ApiError.conflict('This room no longer has a room code.', 'ROOM_NOT_JOINABLE');
    const eligible = session.results.filter((result) => result.role === 'PLAYER' && result.status === 'FINALIZED' && result.credentialExpiresAt.getTime() > now);
    // Spectators follow the host's rematch too; without their credential in the
    // successor room they would be stranded on "joining lobby".
    const spectators = session.results.filter((result) => result.role === 'SPECTATOR' && result.credentialExpiresAt.getTime() > now);
    const host =
      eligible.find((result) => result.actorId === session.hostActorId) ??
      spectators.find((result) => result.actorId === session.hostActorId && result.status === 'FINALIZED');
    if (!host) throw ApiError.conflict('The host is not eligible for a rematch.', 'ROOM_NOT_JOINABLE');
    const id = randomUUID();
    const credentialExpiresAt = new Date(now + ttlDays * MS_PER_DAY);
    const code = session.roomCode;
    delete settings.nextSessionId;
    delete settings.previousSessionId;
    const prevSnapshot =
      session.snapshot && typeof session.snapshot === 'object' && !Array.isArray(session.snapshot)
        ? (session.snapshot as Record<string, unknown>)
        : {};
    const lobbySnapshot: Record<string, unknown> = {
      playsetId: typeof prevSnapshot.playsetId === 'string' ? prevSnapshot.playsetId : session.playsetId,
      ...(typeof prevSnapshot.title === 'string' ? { title: prevSnapshot.title } : {}),
      ...(typeof prevSnapshot.metricName === 'string' ? { metricName: prevSnapshot.metricName } : {}),
      ...(typeof prevSnapshot.metricUnit === 'string' ? { metricUnit: prevSnapshot.metricUnit } : {}),
      ...(typeof prevSnapshot.revision === 'number' ? { revision: prevSnapshot.revision } : {}),
      items: [],
      pendingStart: true,
    };
    await tx.gameSession.update({ where: { id: sessionId }, data: {
      roomCode: null, settings: { ...settingsObject(session.settings), nextSessionId: id } as Prisma.InputJsonValue,
    } });
    await tx.gameSession.create({ data: {
      id, playsetId: session.playsetId, mode: session.mode, kind: 'ROOM', status: 'LOBBY',
      rulesVersion: session.rulesVersion, snapshot: lobbySnapshot as Prisma.InputJsonValue,
      hostActorId: host.actorId, hostTokenHash: host.tokenHash, credentialExpiresAt,
      roomCode: code, settings: { ...settings, previousSessionId: sessionId } as Prisma.InputJsonValue,
      createdAt: new Date(now),
    } });
    await tx.gameResult.createMany({ data: [
      ...eligible.map((result) => ({
        sessionId: id, actorId: result.actorId, userId: result.userId, nickname: result.nickname,
        tokenHash: result.tokenHash, credentialExpiresAt, status: 'ACTIVE' as const, role: 'PLAYER' as const,
        score: 0, eliminated: false, createdAt: result.createdAt,
      })),
      ...spectators.map((result) => ({
        sessionId: id, actorId: result.actorId, userId: result.userId, nickname: result.nickname,
        tokenHash: result.tokenHash, credentialExpiresAt, status: 'ACTIVE' as const, role: 'SPECTATOR' as const,
        score: 0, eliminated: false, createdAt: result.createdAt,
      })),
    ] });
    return id;
  });
  return getRoomState(prisma, nextId, tokenHash, now);
}

/** Elect the earliest connected finalized participant after the host grace period. */
export async function transferFinishedHost(
  prisma: PrismaClient, sessionId: string, connectedActorIds: ReadonlySet<string>, now = Date.now(),
): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "game_sessions" WHERE "id" = ${sessionId} FOR UPDATE
    `;
    if (!locked.length) return null;
    const session = await tx.gameSession.findUniqueOrThrow({ where: { id: sessionId }, include: { results: true } });
    if (session.kind !== 'ROOM' || session.status !== 'FINISHED' || !session.finishedAt ||
        now - session.finishedAt.getTime() < HOST_GRACE_MS || connectedActorIds.has(session.hostActorId) ||
        typeof settingsObject(session.settings).nextSessionId === 'string') return null;
    const successor = session.results.filter((result) => result.role === 'PLAYER' && result.status === 'FINALIZED' && connectedActorIds.has(result.actorId) && result.credentialExpiresAt.getTime() > now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.actorId.localeCompare(b.actorId))[0];
    if (!successor) return null;
    await tx.gameSession.update({ where: { id: sessionId }, data: { hostActorId: successor.actorId, hostTokenHash: successor.tokenHash } });
    return successor.actorId;
  });
}

/** Cancel only if the disconnected actor is still the sole active lobby member. */
export async function cancelSoleDisconnectedLobby(
  prisma: PrismaClient, sessionId: string, actorId: string, now = Date.now(),
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "game_sessions" WHERE "id" = ${sessionId} FOR UPDATE
    `;
    if (!locked.length) return false;
    const session = await tx.gameSession.findUniqueOrThrow({ where: { id: sessionId }, include: { results: { where: { status: 'ACTIVE' } } } });
    const playerMembers = session.results.filter((result) => result.role === 'PLAYER');
    if (session.kind !== 'ROOM' || session.status !== 'LOBBY' || playerMembers.length !== 1 || playerMembers[0].actorId !== actorId) return false;
    await tx.gameSession.update({ where: { id: sessionId }, data: { status: 'CANCELLED', finishedAt: new Date(now) } });
    await tx.gameResult.updateMany({ where: { sessionId, status: 'ACTIVE' }, data: { status: 'ABANDONED', finishedAt: new Date(now) } });
    return true;
  });
}

/** Transfer a lobby host immediately when the host is absent. */
export async function transferLobbyHost(
  prisma: PrismaClient,
  sessionId: string,
  connectedPlayerActorIds: ReadonlySet<string>,
  now = Date.now(),
  getLivePresence?: () => {
    connectedPlayerActorIds: ReadonlySet<string>;
    confirmedAbsentHostActorId: string | null;
  },
): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "game_sessions" WHERE "id" = ${sessionId} FOR UPDATE
    `;
    if (!locked.length) return null;
    const session = await tx.gameSession.findUniqueOrThrow({ where: { id: sessionId }, include: { results: true } });
    if (session.kind !== 'ROOM' || session.status !== 'LOBBY') return null;
    // The runtime supplies presence after the row lock and membership read, so
    // a reconnect that beat this transaction cannot be overwritten by a stale
    // connected-player snapshot captured when the socket detached.
    const livePresence = getLivePresence?.();
    const connected = livePresence?.connectedPlayerActorIds ?? connectedPlayerActorIds;
    if (connected.has(session.hostActorId)) return null;
    const host = session.results.find((result) => result.actorId === session.hostActorId);
    const confirmedAbsent = host?.status === 'ABANDONED' ||
      livePresence?.confirmedAbsentHostActorId === session.hostActorId;
    if (livePresence && !confirmedAbsent) return null;
    const successor = session.results
      .filter((result) => result.role === 'PLAYER' && result.status === 'ACTIVE' && connected.has(result.actorId) && result.credentialExpiresAt.getTime() > now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.actorId.localeCompare(b.actorId))[0];
    if (!successor) return null;
    await tx.gameSession.update({ where: { id: sessionId }, data: { hostActorId: successor.actorId, hostTokenHash: successor.tokenHash } });
    return successor.actorId;
  });
}

/** Leave the finished session without changing its recorded result or successor credential. */
export async function leaveFinishedRoom(
  prisma: PrismaClient, sessionId: string, tokenHash: string, now = Date.now(),
): Promise<{ sessionId: string; status: 'LEFT'; roomStatus: 'FINISHED'; actorId: string; isHost: boolean; hostTransferredTo?: string | null }> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "game_sessions" WHERE "id" = ${sessionId} FOR UPDATE
    `;
    if (!locked.length) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUniqueOrThrow({ where: { id: sessionId }, include: { results: true } });
    const member = session.results.find((result) => result.tokenHash === tokenHash);
    if (!member) throw ApiError.forbidden('This game token does not belong to this room.');
    if (member.credentialExpiresAt.getTime() <= now) throw ApiError.unauthorized('This game token has expired or was revoked.');
    if (session.kind !== 'ROOM' || session.status !== 'FINISHED') {
      throw ApiError.conflict('This room has not finished.', 'ROOM_NOT_FINISHED');
    }
    if (member.status !== 'FINALIZED') throw ApiError.forbidden('This participant is no longer active in the room.');
    await tx.gameResult.update({ where: { id: member.id }, data: { credentialExpiresAt: new Date(now) } });
    const isHost = member.actorId === session.hostActorId;
    let hostTransferredTo: string | null = null;
    if (isHost && typeof settingsObject(session.settings).nextSessionId !== 'string') {
      const successor = session.results
        .filter((result) =>
          result.role === 'PLAYER' &&
          result.status === 'FINALIZED' &&
          result.actorId !== member.actorId &&
          result.credentialExpiresAt.getTime() > now)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.actorId.localeCompare(b.actorId))[0];
      if (successor) {
        await tx.gameSession.update({
          where: { id: sessionId },
          data: { hostActorId: successor.actorId, hostTokenHash: successor.tokenHash },
        });
        hostTransferredTo = successor.actorId;
      }
    }
    return { sessionId, status: 'LEFT' as const, roomStatus: 'FINISHED' as const, actorId: member.actorId, isHost, hostTransferredTo };
  });
}
