import { randomBytes, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { hashToken } from '../middleware/game-auth';
import { LOBBY_TTL_MS } from './presets';
import { getRoomState, type RoomCredentialResult } from './service';

const MS_PER_DAY = 86_400_000;
const POSTMATCH_TTL_MS = 30 * 60_000;
const MAX_SPECTATORS = 10;

export interface CreateSpectatorInput {
  code: string;
  nickname: string;
}

/** Join an existing room as a read-only spectator, without consuming a player slot. */
export async function createSpectator(
  prisma: PrismaClient,
  input: CreateSpectatorInput,
  ttlDays: number,
  now = Date.now(),
): Promise<RoomCredentialResult> {
  const code = input.code.trim().toUpperCase();
  const nickname = input.nickname.trim();
  const actorId = randomUUID();
  const gameToken = randomBytes(32).toString('hex');
  const tokenHash = hashToken(gameToken);
  const credentialExpiresAt = new Date(now + ttlDays * MS_PER_DAY);

  const sessionId = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "game_sessions" WHERE "roomCode" = ${code} FOR UPDATE
    `;
    const id = locked[0]?.id;
    if (!id) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({ where: { id }, include: { results: true } });
    if (!session || session.kind !== 'ROOM' || !session.roomCode) throw ApiError.notFound('Room not found.');
    const postmatchOpen = session.status === 'FINISHED' && !!session.finishedAt && now - session.finishedAt.getTime() < POSTMATCH_TTL_MS;
    if (session.status !== 'LOBBY' && session.status !== 'RUNNING' && !postmatchOpen) {
      throw ApiError.conflict('This room is no longer accepting spectators.', 'ROOM_NOT_JOINABLE');
    }
    if (session.status === 'LOBBY') {
      const settings = (session.settings ?? {}) as Record<string, Prisma.JsonValue>;
      const ttl = typeof settings.lobbyTtlMs === 'number' ? settings.lobbyTtlMs : LOBBY_TTL_MS;
      if (session.createdAt.getTime() + ttl <= now) {
        throw ApiError.conflict('This room has expired.', 'ROOM_EXPIRED');
      }
    }
    const count = session.results.filter((result) => result.role === 'SPECTATOR' &&
      (result.status === 'ACTIVE' || result.status === 'FINALIZED') && result.credentialExpiresAt.getTime() > now).length;
    if (count >= MAX_SPECTATORS) throw ApiError.conflict('This room has reached its spectator limit.', 'ROOM_SPECTATORS_FULL');
    if (session.results.some((result) => result.status === 'ACTIVE' && result.nickname.toLocaleLowerCase() === nickname.toLocaleLowerCase())) {
      throw ApiError.conflict('That nickname is already in use in this room.', 'ROOM_NICKNAME_TAKEN');
    }
    await tx.gameResult.create({ data: {
      sessionId: id, actorId, nickname, tokenHash, credentialExpiresAt,
      status: 'ACTIVE', role: 'SPECTATOR', score: 0, eliminated: false, finishedAt: null,
    } });
    return id;
  });
  const state = await getRoomState(prisma, sessionId, tokenHash, now);
  return { sessionId, roomCode: state.roomCode, gameToken, state };
}
