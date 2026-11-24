import { isPlaysetFresh } from '../catalog/freshness';
import { sizedImageUrl } from '../catalog/image-url';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { hashToken } from '../middleware/game-auth';
import { loadSessionContent, type SessionContent } from '../playsets/service';
import {
  isRoomMode,
  LOBBY_TTL_MS,
  presetForMode,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type RoomMode,
  type RoomSettings,
} from './presets';
import type { CreateRoomBody, JoinRoomBody, UpdateRoomSettingsBody } from './schemas';

const MS_PER_DAY = 86_400_000;
const MAX_CODE_ATTEMPTS = 6;

export type RoomStatus = 'LOBBY' | 'RUNNING' | 'FINALIZING' | 'CANCELLED' | 'FINISHED';
export type RoomEndedBy = 'HOST' | 'ADMIN' | 'EXPIRED';

export function isForfeitedReason(reason: string | null | undefined): boolean {
  return reason === 'DISCONNECT_FORFEIT' || reason === 'MATCH_LEFT';
}

export interface RoomPlayerView {
  actorId: string;
  nickname: string;
  isHost: boolean;
  status: string;
  score: number;
  maxStreak: number;
  finalHp: number | null;
  eliminated: boolean;
  role: 'PLAYER' | 'SPECTATOR';
  disconnectCount: number;
  eliminationReason: string | null;
  joinedAt: string;
}

export interface RoomStateView {
  sessionId: string;
  roomCode: string;
  status: RoomStatus;
  phase: RoomStatus;
  mode: RoomMode;
  rulesVersion: string;
  playsetId: string;
  playsetTitle: string | null;
  hostActorId: string;
  you: {
    actorId: string;
    nickname: string;
    isHost: boolean;
    role: 'PLAYER' | 'SPECTATOR';
    eliminated?: boolean;
    forfeited?: boolean;
    forfeitReason?: string | null;
  };
  players: RoomPlayerView[];
  capacity: { minPlayers: number; maxPlayers: number; current: number };
  settings: RoomSettings;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  endedBy?: RoomEndedBy | null;
  endReason?: string | null;
  serverNow: number;
}

export interface RoomPreviewView {
  sessionId: string;
  roomCode: string;
  status: RoomStatus;
  phase: string;
  mode: RoomMode;
  playsetId: string;
  playsetTitle: string | null;
  metricName: string | null;
  hostNickname: string | null;
  playerCount: number;
  spectatorCount: number;
  minPlayers: number;
  maxPlayers: number;
  joinableAsPlayer: boolean;
  watchable: boolean;
  endedBy: RoomEndedBy | null;
  endReason: string | null;
  settings: {
    roundCount?: number;
    answerTimeSeconds?: number;
    matchDurationMinutes?: number;
  };
  currentRound: number;
  totalRounds: number;
  topScore: number | null;
  leaders: Array<{ nickname: string; score: number; eliminated: boolean }>;
  createdAt: string;
  startedAt: string | null;
}

export interface RoomCredentialResult {
  sessionId: string;
  roomCode: string;
  gameToken: string;
  state: RoomStateView;
}

export interface RoomResultsView {
  sessionId: string;
  roomCode: string;
  status: RoomStatus;
  mode: RoomMode;
  finishedAt: string | null;
  players: Array<{
    actorId: string;
    nickname: string;
    isHost: boolean;
    status: string;
    score: number;
    eliminated: boolean;
  }>;
}

type SessionWithResults = Prisma.GameSessionGetPayload<{ include: { results: true } }> & {
  playset?: { title: string } | null;
};
type MembershipWithSession = Prisma.GameResultGetPayload<{
  include: { session: { include: { results: true } } };
}> & {
  session: SessionWithResults;
};
type Tx = Prisma.TransactionClient;

class RoomExpiredError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super('This room has expired.');
    this.name = 'RoomExpiredError';
    this.sessionId = sessionId;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

export function generateRoomCode(): string {
  let code = '';
  for (let index = 0; index < ROOM_CODE_LENGTH; index += 1) {
    code += ROOM_CODE_ALPHABET[randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

export function readRoomSettings(session: { settings: Prisma.JsonValue }): RoomSettings {
  const raw = (session.settings ?? {}) as Partial<RoomSettings>;
  const mode: RoomMode = isRoomMode(raw.mode) ? raw.mode : 'PVP_SPEED';
  const base = presetForMode(mode);
  return {
    ...base,
    ...raw,
    mode,
    rulesVersion: typeof raw.rulesVersion === 'string' ? raw.rulesVersion : base.rulesVersion,
    minPlayers:
      typeof raw.minPlayers === 'number' && raw.minPlayers >= 1
        ? raw.minPlayers
        : base.minPlayers,
    maxPlayers:
      typeof raw.maxPlayers === 'number' && raw.maxPlayers >= 2
        ? raw.maxPlayers
        : base.maxPlayers,
    lobbyTtlMs:
      typeof raw.lobbyTtlMs === 'number' && raw.lobbyTtlMs > 0
        ? raw.lobbyTtlMs
        : LOBBY_TTL_MS,
  };
}

function lobbyExpiresAt(session: SessionWithResults): number {
  return session.createdAt.getTime() + readRoomSettings(session).lobbyTtlMs;
}

function isLobbyExpired(session: SessionWithResults, now: number): boolean {
  return session.status === 'LOBBY' && lobbyExpiresAt(session) <= now;
}

function readPlaysetTitle(session: {
  snapshot: Prisma.JsonValue;
  playset?: { title?: string } | null;
}): string | null {
  const relationTitle = session.playset?.title?.trim();
  if (relationTitle) return relationTitle;
  const rawSnapshot = session.snapshot;
  if (rawSnapshot && typeof rawSnapshot === 'object' && !Array.isArray(rawSnapshot)) {
    const snapTitle = (rawSnapshot as Record<string, unknown>).title;
    if (typeof snapTitle === 'string' && snapTitle.trim()) return snapTitle.trim();
  }
  return null;
}

function buildState(
  session: SessionWithResults,
  membership: MembershipWithSession,
  now: number,
): RoomStateView {
  const settings = readRoomSettings(session);
  const active = session.results.filter((result) => result.status === 'ACTIVE' && result.role === 'PLAYER');
  const status = session.status as RoomStatus;
  // Lobbies only list people who are still in the room; match views keep the
  // full history so standings can show who forfeited or left.
  // Internal bookkeeping (device ids) must never reach a client payload.
  const {
    deviceIds: _deviceIds,
    endedBy: rawEndedBy,
    endReason: rawEndReason,
    ...publicSettings
  } = settings as RoomSettings & {
    deviceIds?: Record<string, string>;
    endedBy?: RoomEndedBy | null;
    endReason?: string | null;
  };
  const endedBy: RoomEndedBy | null =
    status === 'CANCELLED'
      ? rawEndedBy === 'ADMIN' || rawEndedBy === 'EXPIRED' || rawEndedBy === 'HOST'
        ? rawEndedBy
        : 'HOST'
      : null;
  const endReason: string | null =
    status === 'CANCELLED' && typeof rawEndReason === 'string' && rawEndReason.trim()
      ? rawEndReason.trim()
      : null;
  const visibleResults = status === 'LOBBY'
    ? session.results.filter((result) => result.status === 'ACTIVE')
    : session.results;
  const isParticipantHost = (result: { actorId: string; role: 'PLAYER' | 'SPECTATOR' }) =>
    status === 'LOBBY' || status === 'FINISHED'
      ? result.actorId === session.hostActorId
      : result.role === 'PLAYER' && result.actorId === session.hostActorId;
  const players = [...visibleResults]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.actorId.localeCompare(b.actorId))
    .map((result) => ({
      actorId: result.actorId,
      nickname: result.nickname,
      isHost: isParticipantHost(result),
      status: result.status,
      score: result.score,
      maxStreak: result.maxStreak,
      finalHp: result.finalHp,
      eliminated: result.eliminated,
      role: result.role,
      disconnectCount: result.disconnectCount,
      eliminationReason: result.eliminationReason,
      joinedAt: result.createdAt.toISOString(),
    }));

  return {
    sessionId: session.id,
    roomCode: session.roomCode ?? '',
    status,
    // Pass 5 has no round engine; phase mirrors lifecycle status. Pass 6 adds
    // COUNTDOWN/QUESTION/REVEAL without changing the lifecycle fields.
    phase: status,
    mode: session.mode as RoomMode,
    rulesVersion: session.rulesVersion,
    playsetId: session.playsetId,
    playsetTitle: readPlaysetTitle(session),
    hostActorId: session.hostActorId,
    you: {
      actorId: membership.actorId,
      nickname: membership.nickname,
      isHost: isParticipantHost(membership),
      role: membership.role,
      eliminated: membership.eliminated,
      forfeited: isForfeitedReason(membership.eliminationReason),
      forfeitReason: membership.eliminationReason,
    },
    players,
    capacity: {
      minPlayers: Math.max(2, settings.minPlayers),
      maxPlayers: settings.maxPlayers,
      current: active.length,
    },
    settings: publicSettings,
    createdAt: session.createdAt.toISOString(),
    startedAt: session.startedAt ? session.startedAt.toISOString() : null,
    finishedAt: session.finishedAt ? session.finishedAt.toISOString() : null,
    expiresAt:
      status === 'LOBBY' ? new Date(lobbyExpiresAt(session)).toISOString() : null,
    ...(status === 'CANCELLED' ? { endedBy, endReason } : {}),
    serverNow: now,
  };
}

async function lockSessionById(tx: Tx, sessionId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "game_sessions" WHERE "id" = ${sessionId} FOR UPDATE
  `;
  return rows.length > 0;
}

async function lockSessionByCode(tx: Tx, code: string): Promise<string | null> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "game_sessions" WHERE "roomCode" = ${code} FOR UPDATE
  `;
  return rows[0]?.id ?? null;
}

/**
 * Lock and read the playset that will be frozen at start.
 *
 * The row lock serializes this read against creator edits/unpublish/archive. The
 * playset metadata and its items are read inside the same start transaction, so
 * the snapshot is one consistent revision.
 */
async function loadStartContent(tx: Tx, playsetId: string, now: number): Promise<SessionContent> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "playsets"
    WHERE "id" = ${playsetId}
      AND "status" = 'PUBLISHED'
      AND "visibility" IN ('PUBLIC', 'UNLISTED')
      AND "moderationState" != 'REMOVED'
      AND NOT ("id" LIKE 'system-%' AND "moderationState" = 'HIDDEN')
    FOR UPDATE
  `;
  if (!rows[0]) {
    throw ApiError.conflict(
      'This playset is no longer available for guest rooms.',
      'ROOM_CONTENT_UNAVAILABLE',
    );
  }
  if (!(await isPlaysetFresh(tx, playsetId, now))) {
    throw ApiError.conflict('This playset has stale provider data.', 'ROOM_CONTENT_UNAVAILABLE');
  }
  const row = await tx.playset.findUnique({
    where: { id: playsetId },
    include: { items: { orderBy: { sortOrder: 'asc' } } },
  });
  if (!row) {
    throw ApiError.conflict(
      'This playset is no longer available for guest rooms.',
      'ROOM_CONTENT_UNAVAILABLE',
    );
  }
  const items = row.items.map((item) => ({
    id: item.id,
    name: item.name,
    value: Number(item.value),
    displayValue: item.displayValue,
    imageUrl: sizedImageUrl(item.imageUrl),
    attribution: item.attribution,
    sourceLabel: item.sourceLabel,
    sourceYear: item.sourceYear,
  }));
  if (items.length < 2 || new Set(items.map((item) => item.value)).size < 2) {
    throw ApiError.conflict(
      'This playset no longer has at least two distinct values.',
      'ROOM_CONTENT_UNAVAILABLE',
    );
  }
  return {
    playsetId: row.id,
    title: row.title,
    description: row.description,
    metricName: row.metricName,
    metricUnit: row.metricUnit,
    revision: row.revision,
    items,
  };
}

async function cancelRoomInTransaction(
  tx: Tx,
  sessionId: string,
  now: number,
  options?: { revokeActorId?: string; endedBy?: RoomEndedBy; endReason?: string | null },
): Promise<void> {
  let nextSettings: Prisma.InputJsonValue | undefined;
  if (options?.endedBy !== undefined || options?.endReason !== undefined) {
    const existing =
      typeof tx.gameSession?.findUnique === 'function'
        ? await tx.gameSession.findUnique({
            where: { id: sessionId },
            select: { settings: true },
          })
        : null;
    const prevSettings =
      existing?.settings && typeof existing.settings === 'object' && !Array.isArray(existing.settings)
        ? (existing.settings as Record<string, unknown>)
        : {};
    nextSettings = {
      ...prevSettings,
      endedBy: options.endedBy ?? 'HOST',
      ...(options.endReason !== undefined ? { endReason: options.endReason } : {}),
    } as Prisma.InputJsonValue;
  }

  await tx.gameSession.updateMany({
    where: { id: sessionId, status: { in: ['LOBBY', 'RUNNING', 'FINALIZING'] } },
    data: {
      status: 'CANCELLED',
      finishedAt: new Date(now),
      ...(nextSettings !== undefined ? { settings: nextSettings } : {}),
    },
  });
  await tx.gameResult.updateMany({
    where: { sessionId, status: 'ACTIVE' },
    data: { status: 'ABANDONED', finishedAt: new Date(now) },
  });
  if (options?.revokeActorId) {
    await tx.gameResult.updateMany({
      where: { sessionId, actorId: options.revokeActorId },
      data: { credentialExpiresAt: new Date(now) },
    });
  }
}

async function loadMembership(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
): Promise<MembershipWithSession> {
  const membership = await prisma.gameResult.findFirst({
    where: { sessionId, tokenHash },
    include: {
      session: {
        include: {
          results: true,
          playset: { select: { title: true } },
        },
      },
    },
  });
  if (!membership) {
    throw ApiError.forbidden('This game token does not belong to this room.');
  }
  return membership;
}

function authorizeMembership(
  membership: MembershipWithSession,
  now: number,
  requireActive: boolean,
): void {
  if (membership.credentialExpiresAt.getTime() <= now) {
    throw ApiError.unauthorized('This game token has expired or was revoked.');
  }
  const terminal =
    membership.session.status === 'CANCELLED' || membership.session.status === 'FINISHED';
  if ((requireActive || !terminal) && membership.status !== 'ACTIVE') {
    throw ApiError.forbidden('This participant is no longer active in the room.');
  }
}

function authorizeHost(membership: MembershipWithSession): void {
  if (membership.role !== 'PLAYER') {
    throw ApiError.forbidden('Spectators cannot perform player actions.');
  }
  if (membership.actorId !== membership.session.hostActorId) {
    throw ApiError.forbidden('Only the host can perform this action.');
  }
}

async function cancelExpiredRoom(
  prisma: PrismaClient,
  sessionId: string,
  now: number,
): Promise<void> {
  await prisma.$transaction((tx) =>
    cancelRoomInTransaction(tx, sessionId, now, {
      endedBy: 'EXPIRED',
      endReason: 'This lobby expired due to inactivity.',
    }),
  );
}

/** Host-only edits while the room is still a lobby. Recomputes the preset. */
export async function updateRoomSettings(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  input: UpdateRoomSettingsBody,
  now = Date.now(),
): Promise<RoomStateView> {
  const session = await prisma.gameSession.findUnique({ where: { id: sessionId } });
  if (!session || session.kind !== 'ROOM') throw ApiError.notFound('Room not found.');
  if (session.hostTokenHash !== tokenHash) throw ApiError.forbidden('Only the host can change room settings.');
  if (session.status !== 'LOBBY') {
    throw ApiError.conflict('Room settings are locked once the match starts.', 'ROOM_ALREADY_STARTED');
  }

  const current = (session.settings && typeof session.settings === 'object' && !Array.isArray(session.settings)
    ? session.settings
    : {}) as Record<string, unknown>;
  const mode = (input.mode ?? session.mode) as RoomMode;
  const preset = presetForMode(mode);
  const currentMinutesRaw = Math.round(Number(current.matchDurationMs) / 60_000);
  const currentMinutes =
    Number.isInteger(currentMinutesRaw) && currentMinutesRaw >= 1 && currentMinutesRaw <= 15
      ? currentMinutesRaw
      : Math.round((preset.matchDurationMs ?? 300_000) / 60_000) || 5;
  const currentRoundsRaw = Number(current.roundCount);
  const currentRounds =
    Number.isInteger(currentRoundsRaw) && currentRoundsRaw >= 5 && currentRoundsRaw <= 30
      ? currentRoundsRaw
      : preset.roundCount;
  const currentSecondsRaw = Math.round(Number(current.roundDurationMs) / 1_000);
  const currentSeconds =
    currentSecondsRaw === 3 ||
    currentSecondsRaw === 5 ||
    currentSecondsRaw === 10 ||
    currentSecondsRaw === 15
      ? currentSecondsRaw
      : Math.round(preset.roundDurationMs / 1_000) || 15;
  const settings: RoomSettings = mode === 'PVP_SCORE_RACE'
    ? { ...preset, matchDurationMs: (input.matchDurationMinutes ?? currentMinutes) * 60_000 }
    : {
        ...preset,
        roundCount: input.roundCount ?? currentRounds,
        roundDurationMs: (input.answerTimeSeconds ?? currentSeconds) * 1_000,
      };
  if (current.deviceIds && typeof current.deviceIds === 'object' && !Array.isArray(current.deviceIds)) {
    (settings as unknown as Record<string, unknown>).deviceIds = current.deviceIds;
  }

  let playsetId = session.playsetId;
  let snapshot = session.snapshot;
  if (input.playsetId && input.playsetId !== session.playsetId) {
    const content = await loadSessionContent(prisma, input.playsetId);
    if (!content) throw ApiError.notFound('Playset not found or not available.');
    playsetId = content.playsetId;
    snapshot = {
      playsetId: content.playsetId,
      revision: content.revision,
      title: content.title,
      metricName: content.metricName,
      metricUnit: content.metricUnit,
      items: [],
      pendingStart: true,
    } as unknown as typeof session.snapshot;
  }

  await prisma.gameSession.update({
    where: { id: sessionId },
    data: {
      mode,
      playsetId,
      settings: settings as unknown as Prisma.InputJsonValue,
      snapshot: (snapshot ?? {}) as Prisma.InputJsonValue,
    },
  });
  return getRoomState(prisma, sessionId, tokenHash, now);
}

export async function createRoom(
  prisma: PrismaClient,
  input: CreateRoomBody,
  ttlDays: number,
): Promise<RoomCredentialResult> {
  const content = await loadSessionContent(prisma, input.playsetId);
  if (!content) throw ApiError.notFound('Playset not found or not available.');

  const now = Date.now();
  const preset = presetForMode(input.mode);
  const settings: RoomSettings = input.mode === 'PVP_SCORE_RACE'
    ? { ...preset, matchDurationMs: (input.matchDurationMinutes ?? 5) * 60_000 }
    : {
        ...preset,
        roundCount: input.roundCount ?? preset.roundCount,
        roundDurationMs: (input.answerTimeSeconds ?? 15) * 1_000,
      };
  const sessionId = randomUUID();
  const actorId = randomUUID();
  if (input.deviceId) {
    (settings as unknown as Record<string, unknown>).deviceIds = { [actorId]: input.deviceId };
  }
  const gameToken = randomBytes(32).toString('hex');
  const tokenHash = hashToken(gameToken);
  const nickname = input.nickname.trim();
  const credentialExpiresAt = new Date(now + ttlDays * MS_PER_DAY);

  // Creation checks eligibility but does not freeze playable content. The start
  // transaction revalidates and replaces this placeholder with the current
  // revision/items. Numeric snapshot data is never public.
  const snapshot = {
    playsetId: content.playsetId,
    revision: content.revision,
    title: content.title,
    metricName: content.metricName,
    metricUnit: content.metricUnit,
    items: [],
    pendingStart: true,
  } as unknown as Prisma.InputJsonValue;

  let roomCode = '';
  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
    roomCode = generateRoomCode();
    try {
      await prisma.$transaction([
        prisma.gameSession.create({
          data: {
            id: sessionId,
            playsetId: content.playsetId,
            mode: input.mode,
            kind: 'ROOM',
            status: 'LOBBY',
            rulesVersion: settings.rulesVersion,
            snapshot,
            hostActorId: actorId,
            hostTokenHash: tokenHash,
            credentialExpiresAt,
            roomCode,
            settings: settings as unknown as Prisma.InputJsonValue,
          },
        }),
        prisma.gameResult.create({
          data: {
            sessionId,
            actorId,
            nickname,
            tokenHash,
            credentialExpiresAt,
            status: 'ACTIVE',
            score: 0,
            eliminated: false,
            finishedAt: null,
          },
        }),
      ]);
      break;
    } catch (err) {
      if (isUniqueViolation(err) && attempt < MAX_CODE_ATTEMPTS - 1) continue;
      if (isUniqueViolation(err)) {
        throw new ApiError(503, 'ROOM_CODE_UNAVAILABLE', 'Could not allocate a room code.');
      }
      throw err;
    }
  }

  const state = await getRoomState(prisma, sessionId, tokenHash, now);
  return { sessionId, roomCode, gameToken, state };
}

export async function joinRoom(
  prisma: PrismaClient,
  input: JoinRoomBody,
  ttlDays: number,
): Promise<RoomCredentialResult> {
  const now = Date.now();
  const code = input.code.toUpperCase();
  const actorId = randomUUID();
  const gameToken = randomBytes(32).toString('hex');
  const tokenHash = hashToken(gameToken);
  const nickname = input.nickname.trim();
  const credentialExpiresAt = new Date(now + ttlDays * MS_PER_DAY);

  let sessionId = '';
  try {
    sessionId = await prisma.$transaction(async (tx) => {
      const lockedId = await lockSessionByCode(tx, code);
      if (!lockedId) throw ApiError.notFound('Room not found.');
      const session = await tx.gameSession.findUnique({
        where: { id: lockedId },
        include: { results: true },
      });
      if (!session) throw ApiError.notFound('Room not found.');
      if (session.status !== 'LOBBY') {
        throw ApiError.conflict('This room is no longer accepting players.', 'ROOM_NOT_JOINABLE');
      }
      if (isLobbyExpired(session, now)) throw new RoomExpiredError(session.id);
      if (session.results.some((result) => result.status === 'ACTIVE' && result.nickname.toLocaleLowerCase() === nickname.toLocaleLowerCase())) {
        throw ApiError.conflict('That nickname is already in use in this room.', 'ROOM_NICKNAME_TAKEN');
      }
      const rawSettings = (session.settings && typeof session.settings === 'object' && !Array.isArray(session.settings)
        ? session.settings
        : {}) as Record<string, unknown>;
      const deviceIds = (rawSettings.deviceIds && typeof rawSettings.deviceIds === 'object' && !Array.isArray(rawSettings.deviceIds)
        ? rawSettings.deviceIds
        : {}) as Record<string, unknown>;
      if (input.deviceId && Object.values(deviceIds).includes(input.deviceId)) {
        throw ApiError.conflict(
          'This browser is already playing in this room. Use another device or window to join as a second player.',
          'ROOM_DEVICE_ALREADY_JOINED',
        );
      }
      const settings = readRoomSettings(session);
      const active = session.results.filter((result) => result.status === 'ACTIVE' && result.role === 'PLAYER').length;
      if (active >= settings.maxPlayers) {
        throw ApiError.conflict('This room is full.', 'ROOM_FULL');
      }

      await tx.gameResult.create({
        data: {
          sessionId: session.id,
          actorId,
          nickname,
          tokenHash,
          credentialExpiresAt,
          status: 'ACTIVE',
          score: 0,
          eliminated: false,
          finishedAt: null,
        },
      });
      if (input.deviceId) {
        const mergedSettings = { ...rawSettings, deviceIds: { ...deviceIds, [actorId]: input.deviceId } };
        await tx.gameSession.update({
          where: { id: session.id },
          data: { settings: mergedSettings as Prisma.InputJsonValue },
        });
      }
      return session.id;
    });
  } catch (err) {
    if (err instanceof RoomExpiredError) {
      await cancelExpiredRoom(prisma, err.sessionId, now);
      throw ApiError.conflict('This room has expired.', 'ROOM_EXPIRED');
    }
    throw err;
  }

  const state = await getRoomState(prisma, sessionId, tokenHash, now);
  return { sessionId, roomCode: state.roomCode, gameToken, state };
}

export async function previewRoomByCode(
  prisma: PrismaClient,
  rawCode: string,
  liveStatsProvider?: (sessionId: string) => {
    phase: string;
    currentRound: number;
    totalRounds: number;
    topScore: number | null;
    leaders: Array<{ nickname: string; score: number; eliminated: boolean }>;
  } | null,
  now: number = Date.now(),
): Promise<RoomPreviewView> {
  const code = rawCode.trim().toUpperCase();
  let session = await prisma.gameSession.findFirst({
    where: { roomCode: code, kind: 'ROOM' },
    include: {
      playset: { select: { title: true, metricName: true } },
      results: { orderBy: [{ score: 'desc' }, { createdAt: 'asc' }] },
    },
  });
  if (!session) {
    throw new ApiError(404, 'ROOM_NOT_FOUND', 'No room found with that code.');
  }
  if (isLobbyExpired(session, now)) {
    await cancelExpiredRoom(prisma, session.id, now);
    session = await prisma.gameSession.findUnique({
      where: { id: session.id },
      include: {
        playset: { select: { title: true, metricName: true } },
        results: { orderBy: [{ score: 'desc' }, { createdAt: 'asc' }] },
      },
    });
    if (!session) throw new ApiError(404, 'ROOM_NOT_FOUND', 'No room found with that code.');
  }

  const status = session.status as RoomStatus;
  const settings = readRoomSettings(session);
  const rawSettings = (session.settings && typeof session.settings === 'object' && !Array.isArray(session.settings)
    ? session.settings
    : {}) as Record<string, unknown>;
  const activeResults = session.results.filter((r) => r.status === 'ACTIVE' || status === 'FINISHED');
  const players = activeResults.filter((r) => r.role === 'PLAYER');
  const spectators = activeResults.filter((r) => r.role === 'SPECTATOR');
  const host = activeResults.find((r) => r.actorId === session.hostActorId) ?? null;

  const liveStats = liveStatsProvider?.(session.id) ?? null;
  const fallbackLeaders = [...players]
    .sort((a, b) => b.score - a.score || a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, 3)
    .map((p) => ({ nickname: p.nickname, score: p.score, eliminated: p.eliminated }));

  const endedByRaw = rawSettings.endedBy;
  const endedBy: RoomEndedBy | null =
    status === 'CANCELLED'
      ? endedByRaw === 'ADMIN' || endedByRaw === 'EXPIRED' || endedByRaw === 'HOST'
        ? endedByRaw
        : 'HOST'
      : null;
  const endReason =
    status === 'CANCELLED' && typeof rawSettings.endReason === 'string' && rawSettings.endReason.trim()
      ? rawSettings.endReason.trim()
      : null;

  const rawSnap = session.snapshot && typeof session.snapshot === 'object' && !Array.isArray(session.snapshot)
    ? (session.snapshot as Record<string, unknown>)
    : null;
  const metricName =
    session.playset?.metricName ??
    (rawSnap && typeof rawSnap.metricName === 'string' ? rawSnap.metricName : null);

  return {
    sessionId: session.id,
    roomCode: session.roomCode ?? code,
    status,
    phase: liveStats?.phase ?? status,
    mode: session.mode as RoomMode,
    playsetId: session.playsetId,
    playsetTitle: readPlaysetTitle(session),
    metricName,
    hostNickname: host?.nickname ?? null,
    playerCount: players.length,
    spectatorCount: spectators.length,
    minPlayers: Math.max(2, settings.minPlayers),
    maxPlayers: settings.maxPlayers,
    joinableAsPlayer: status === 'LOBBY' && players.length < settings.maxPlayers,
    watchable: status === 'RUNNING' || status === 'FINALIZING' || status === 'FINISHED',
    endedBy,
    endReason,
    settings:
      session.mode === 'PVP_SCORE_RACE'
        ? {
            matchDurationMinutes: Math.max(
              1,
              Math.round((settings.matchDurationMs ?? 300_000) / 60_000),
            ),
          }
        : {
            roundCount: settings.roundCount,
            answerTimeSeconds: Math.max(1, Math.round(settings.roundDurationMs / 1_000)),
          },
    currentRound: liveStats?.currentRound ?? 0,
    totalRounds:
      liveStats?.totalRounds ?? (session.mode === 'PVP_SCORE_RACE' ? 0 : settings.roundCount),
    topScore:
      liveStats?.topScore ??
      (fallbackLeaders.length > 0 && status !== 'LOBBY' ? fallbackLeaders[0].score : null),
    leaders: liveStats?.leaders ?? (status !== 'LOBBY' ? fallbackLeaders : []),
    createdAt: session.createdAt.toISOString(),
    startedAt: session.startedAt ? session.startedAt.toISOString() : null,
  };
}

export async function setLobbyRole(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  nextRole: 'PLAYER' | 'SPECTATOR',
  now: number = Date.now(),
): Promise<{ state: RoomStateView; actorId: string; role: 'PLAYER' | 'SPECTATOR' }> {
  let actorId = '';
  try {
    actorId = await prisma.$transaction(async (tx) => {
      if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
      const session = await tx.gameSession.findUnique({
        where: { id: sessionId },
        include: { results: true },
      });
      if (!session || session.kind !== 'ROOM') throw ApiError.notFound('Room not found.');
      const membership = session.results.find((result) => result.tokenHash === tokenHash);
      if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
      if (membership.credentialExpiresAt.getTime() <= now) {
        throw ApiError.unauthorized('This game token has expired or was revoked.');
      }
      if (membership.status !== 'ACTIVE') {
        throw ApiError.forbidden('This participant is no longer active in the room.');
      }
      if (isLobbyExpired(session, now)) throw new RoomExpiredError(session.id);
      if (session.status !== 'LOBBY') {
        throw ApiError.conflict(
          'You can only switch between Playing and Spectating while in the lobby.',
          'ROOM_NOT_IN_LOBBY',
        );
      }

      if (membership.role !== nextRole) {
        if (nextRole === 'PLAYER') {
          const settings = readRoomSettings(session);
          const activePlayers = session.results.filter(
            (r) => r.status === 'ACTIVE' && r.role === 'PLAYER',
          ).length;
          if (activePlayers >= settings.maxPlayers) {
            throw ApiError.conflict('This room already has the maximum number of players.', 'ROOM_FULL');
          }
        }
        await tx.gameResult.update({
          where: { id: membership.id },
          data: { role: nextRole },
        });
      }
      return membership.actorId;
    });
  } catch (err) {
    if (err instanceof RoomExpiredError) {
      await cancelExpiredRoom(prisma, err.sessionId, now);
      throw ApiError.conflict('This room has expired.', 'ROOM_EXPIRED');
    }
    throw err;
  }

  const state = await getRoomState(prisma, sessionId, tokenHash, now);
  return { state, actorId, role: nextRole };
}

export async function getRoomState(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<RoomStateView> {
  let membership = await loadMembership(prisma, sessionId, tokenHash);
  if (isLobbyExpired(membership.session, now)) {
    await cancelExpiredRoom(prisma, sessionId, now);
    membership = await loadMembership(prisma, sessionId, tokenHash);
  }
  authorizeMembership(membership, now, false);
  return buildState(membership.session, membership, now);
}

export interface StartedRoomSeed {
  sessionId: string;
  roomCode: string;
  mode: RoomMode;
  rulesVersion: string;
  hostActorId: string;
  settings: RoomSettings;
  players: Array<{ actorId: string; nickname: string; disconnectCount: number; eliminationReason: string | null }>;
  items: SessionContent['items'];
}

export async function startRoomWithSeed(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<{ state: RoomStateView; seed: StartedRoomSeed }> {
  try {
    const started = await prisma.$transaction(async (tx) => {
      if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
      const session = await tx.gameSession.findUnique({
        where: { id: sessionId },
        include: { results: true },
      });
      if (!session) throw ApiError.notFound('Room not found.');
      const membership = session.results.find((result) => result.tokenHash === tokenHash);
      if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
      if (membership.credentialExpiresAt.getTime() <= now) {
        throw ApiError.unauthorized('This game token has expired or was revoked.');
      }
      if (membership.status !== 'ACTIVE') {
        throw ApiError.forbidden('This participant is no longer active in the room.');
      }
      if (session.hostActorId !== membership.actorId) {
        throw ApiError.forbidden('Only the host can start the room.');
      }
      if (session.status === 'RUNNING') {
        throw ApiError.conflict('This room has already started.', 'ROOM_ALREADY_STARTED');
      }
      if (session.status !== 'LOBBY') {
        throw ApiError.conflict('This room is no longer available.', 'ROOM_NOT_JOINABLE');
      }
      if (isLobbyExpired(session, now)) throw new RoomExpiredError(session.id);
      const settings = readRoomSettings(session);
      const activePlayers = session.results.filter((result) => result.status === 'ACTIVE' && result.role === 'PLAYER');
      const minPlayers = Math.max(2, settings.minPlayers);
      if (activePlayers.length < minPlayers) {
        throw ApiError.conflict(
          `At least ${minPlayers} participants must be set to Playing to start.`,
          'ROOM_NOT_ENOUGH_PLAYERS',
        );
      }
      const content = await loadStartContent(tx, session.playsetId, now);
      const snapshot = {
        playsetId: content.playsetId,
        revision: content.revision,
        title: content.title,
        description: content.description,
        metricName: content.metricName,
        metricUnit: content.metricUnit,
        items: content.items,
      } as unknown as Prisma.InputJsonValue;
      const startedAt = new Date(now);
      const updated = await tx.gameSession.updateMany({
        where: { id: sessionId, status: 'LOBBY' },
        data: { status: 'RUNNING', startedAt, snapshot },
      });
      if (updated.count === 0) {
        throw ApiError.conflict('This room has already started.', 'ROOM_ALREADY_STARTED');
      }
      const nextSession = { ...session, status: 'RUNNING' as const, startedAt, snapshot: snapshot as Prisma.JsonValue };
      const state = buildState(nextSession, { ...membership, session: nextSession }, now);
      const seed: StartedRoomSeed = {
        sessionId: session.id,
        roomCode: session.roomCode ?? '',
        mode: session.mode as RoomMode,
        rulesVersion: session.rulesVersion,
        hostActorId: session.hostActorId,
        settings,
        players: activePlayers.map((player) => ({
          actorId: player.actorId,
          nickname: player.nickname,
          disconnectCount: player.disconnectCount,
          eliminationReason: player.eliminationReason,
        })),
        items: content.items,
      };
      return { state, seed };
    });
    return started;
  } catch (err) {
    if (err instanceof RoomExpiredError) {
      await cancelExpiredRoom(prisma, err.sessionId, now);
      throw ApiError.conflict('This room has expired.', 'ROOM_EXPIRED');
    }
    throw err;
  }
}

export async function startRoom(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<RoomStateView> {
  const { state } = await startRoomWithSeed(prisma, sessionId, tokenHash, now);
  return state;
}

export async function leaveRoom(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<{
  sessionId: string;
  status: 'LEFT';
  roomStatus: RoomStatus;
  actorId: string;
  isHost: boolean;
  hostActorId?: string;
  hostTransferredTo?: string | null;
}> {
  const result = await prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session) throw ApiError.notFound('Room not found.');
    const membership = session.results.find((result) => result.tokenHash === tokenHash);
    if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
    if (membership.credentialExpiresAt.getTime() <= now) {
      throw ApiError.unauthorized('This game token has expired or was revoked.');
    }
    if (membership.status !== 'ACTIVE') {
      throw ApiError.forbidden('This participant is no longer active in the room.');
    }

    if (session.hostActorId === membership.actorId && (session.status === 'LOBBY' || membership.role === 'PLAYER')) {
      const otherPlayers = session.results
        .filter(
          (result) =>
            result.role === 'PLAYER' &&
            result.status === 'ACTIVE' &&
            result.actorId !== membership.actorId &&
            result.credentialExpiresAt.getTime() > now,
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.actorId.localeCompare(b.actorId));

      if (session.status === 'LOBBY') {
        if (otherPlayers.length > 0) {
          await tx.gameResult.update({
            where: { id: membership.id },
            data: { status: 'ABANDONED', finishedAt: new Date(now), credentialExpiresAt: new Date(now) },
          });
          return { roomStatus: 'LOBBY' as RoomStatus, actorId: membership.actorId, isHost: true };
        }
      } else if ((session.status === 'RUNNING' || session.status === 'FINALIZING') && otherPlayers.length > 0) {
        // Host leaving an active room transfers host privilege to the earliest
        // remaining active player (preferring players still in the match) so
        // the match continues running without them.
        const successor =
          otherPlayers.find((entry) => !entry.eliminated && !isForfeitedReason(entry.eliminationReason)) ??
          otherPlayers[0];
        await tx.gameSession.update({
          where: { id: sessionId },
          data: { hostActorId: successor.actorId, hostTokenHash: successor.tokenHash },
        });
        await tx.gameResult.update({
          where: { id: membership.id },
          data: { status: 'ABANDONED', finishedAt: new Date(now), credentialExpiresAt: new Date(now) },
        });
        return {
          roomStatus: session.status as RoomStatus,
          actorId: membership.actorId,
          isHost: true,
          hostActorId: successor.actorId,
          hostTransferredTo: successor.actorId,
        };
      }
      await cancelRoomInTransaction(tx, sessionId, now, {
        revokeActorId: membership.actorId,
        endedBy: 'HOST',
      });
      return {
        roomStatus: 'CANCELLED' as RoomStatus,
        actorId: membership.actorId,
        isHost: true,
      };
    }

    const updated = await tx.gameResult.updateMany({
      where: { sessionId, actorId: membership.actorId, status: 'ACTIVE' },
      data: {
        status: 'ABANDONED',
        finishedAt: new Date(now),
        credentialExpiresAt: new Date(now),
      },
    });
    if (updated.count === 0) {
      throw ApiError.notFound('Participant not found.');
    }
    return {
      roomStatus: session.status as RoomStatus,
      actorId: membership.actorId,
      isHost: false,
    };
  });

  return { sessionId, status: 'LEFT', ...result };
}

/**
 * Forfeit the active match while keeping the player in the room for the next match.
 * Host privilege is NEVER transferred by leaving a match; only leaving the room
 * transfers host ownership.
 */
export async function leaveMatch(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<{
  sessionId: string;
  status: 'LEFT_MATCH';
  roomStatus: RoomStatus;
  actorId: string;
  isHost: boolean;
  hostActorId: string;
}> {
  const result = await prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session || session.kind !== 'ROOM') throw ApiError.notFound('Room not found.');
    const membership = session.results.find((entry) => entry.tokenHash === tokenHash);
    if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
    if (membership.credentialExpiresAt.getTime() <= now) {
      throw ApiError.unauthorized('This game token has expired or was revoked.');
    }
    if (membership.status !== 'ACTIVE') {
      throw ApiError.forbidden('This participant is no longer active in the room.');
    }
    if (membership.role !== 'PLAYER') {
      throw ApiError.forbidden('Spectators are not participating in the match.');
    }
    if (session.status !== 'RUNNING') {
      throw ApiError.conflict('This match is not currently running.', 'ROOM_NOT_RUNNING');
    }

    if (!isForfeitedReason(membership.eliminationReason)) {
      await tx.gameResult.update({
        where: { id: membership.id },
        data: {
          eliminated: true,
          eliminationReason: 'MATCH_LEFT',
        },
      });
    }

    return {
      roomStatus: session.status as RoomStatus,
      actorId: membership.actorId,
      isHost: session.hostActorId === membership.actorId,
      hostActorId: session.hostActorId,
    };
  });

  return { sessionId, status: 'LEFT_MATCH', ...result };
}

export async function kickPlayer(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  targetActorId: string,
  now: number = Date.now(),
): Promise<RoomStateView> {
  await prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session) throw ApiError.notFound('Room not found.');
    const membership = session.results.find((result) => result.tokenHash === tokenHash);
    if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
    if (membership.credentialExpiresAt.getTime() <= now) {
      throw ApiError.unauthorized('This game token has expired or was revoked.');
    }
    if (membership.status !== 'ACTIVE') {
      throw ApiError.forbidden('This participant is no longer active in the room.');
    }
    const allowedHost =
      (session.status === 'LOBBY' || membership.role === 'PLAYER') &&
      session.hostActorId === membership.actorId;
    if (!allowedHost) {
      throw ApiError.forbidden('Only the host can kick a player.');
    }
    if (targetActorId === session.hostActorId) {
      throw ApiError.badRequest('The host cannot be kicked.', 'CANNOT_KICK_HOST');
    }
    const updated = await tx.gameResult.updateMany({
      where: { sessionId, actorId: targetActorId, status: 'ACTIVE' },
      data: {
        status: 'ABANDONED',
        finishedAt: new Date(now),
        credentialExpiresAt: new Date(now),
      },
    });
    if (updated.count === 0) {
      throw ApiError.notFound('Participant not found.');
    }
  });

  return getRoomState(prisma, sessionId, tokenHash, now);
}

/** Host-only manual transfer of host privileges to another active player in the lobby. */
export async function transferHostInLobby(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  targetActorId: string,
  now: number = Date.now(),
): Promise<{
  state: RoomStateView;
  previousHostActorId: string;
  hostActorId: string;
  hostNickname: string;
}> {
  const transferred = await prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session || session.kind !== 'ROOM') throw ApiError.notFound('Room not found.');
    const membership = session.results.find((result) => result.tokenHash === tokenHash);
    if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
    if (membership.credentialExpiresAt.getTime() <= now) {
      throw ApiError.unauthorized('This game token has expired or was revoked.');
    }
    if (membership.status !== 'ACTIVE') {
      throw ApiError.forbidden('This participant is no longer active in the room.');
    }
    if (session.hostActorId !== membership.actorId) {
      throw ApiError.forbidden('Only the host can transfer host privileges.');
    }
    if (session.status !== 'LOBBY') {
      throw ApiError.conflict('Host privileges can only be transferred manually in the lobby.', 'ROOM_NOT_IN_LOBBY');
    }
    if (targetActorId === session.hostActorId) {
      throw ApiError.badRequest('You are already the host of this room.', 'ALREADY_HOST');
    }

    const target = session.results.find((result) => result.actorId === targetActorId);
    if (!target || target.status !== 'ACTIVE' || target.credentialExpiresAt.getTime() <= now) {
      throw ApiError.notFound('Target player is not active in this room.');
    }
    if (target.role !== 'PLAYER') {
      throw ApiError.badRequest(
        'Host privileges can only be transferred to a player, not a spectator.',
        'CANNOT_TRANSFER_TO_SPECTATOR',
      );
    }

    await tx.gameSession.update({
      where: { id: sessionId },
      data: {
        hostActorId: target.actorId,
        hostTokenHash: target.tokenHash,
      },
    });

    return {
      previousHostActorId: membership.actorId,
      hostActorId: target.actorId,
      hostNickname: target.nickname,
    };
  });

  const state = await getRoomState(prisma, sessionId, tokenHash, now);
  return { state, ...transferred };
}

export async function endRoom(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<RoomStateView> {
  await prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session) throw ApiError.notFound('Room not found.');
    const membership = session.results.find((result) => result.tokenHash === tokenHash);
    if (!membership) throw ApiError.forbidden('This game token does not belong to this room.');
    if (membership.credentialExpiresAt.getTime() <= now) {
      throw ApiError.unauthorized('This game token has expired or was revoked.');
    }
    if (session.hostActorId !== membership.actorId) {
      throw ApiError.forbidden('Only the host can end the room.');
    }
    // Terminal rooms are read-only/idempotent for the host.
    if (session.status === 'CANCELLED' || session.status === 'FINISHED') return;
    if (membership.status !== 'ACTIVE') {
      throw ApiError.forbidden('This participant is no longer active in the room.');
    }
    await cancelRoomInTransaction(tx, sessionId, now, { endedBy: 'HOST' });
  });

  return getRoomState(prisma, sessionId, tokenHash, now);
}

export async function getRoomResults(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
  now: number = Date.now(),
): Promise<RoomResultsView> {
  const membership = await loadMembership(prisma, sessionId, tokenHash);
  authorizeMembership(membership, now, false);
  const session = membership.session;
  return {
    sessionId: session.id,
    roomCode: session.roomCode ?? '',
    status: session.status as RoomStatus,
    mode: session.mode as RoomMode,
    finishedAt: session.finishedAt ? session.finishedAt.toISOString() : null,
    players: [...session.results].filter((result) => result.role === 'PLAYER')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.actorId.localeCompare(b.actorId))
      .map((result) => ({
        actorId: result.actorId,
        nickname: result.nickname,
        isHost: result.actorId === session.hostActorId,
        status: result.status,
        score: result.score,
        eliminated: result.eliminated,
      })),
  };
}

/** Cancel LOBBY rooms older than the fixed lobby TTL. Safe to call periodically. */
export async function cancelExpiredLobbies(
  prisma: PrismaClient,
  now: number = Date.now(),
): Promise<number> {
  const cutoff = new Date(now - LOBBY_TTL_MS);
  const expired = await prisma.gameSession.findMany({
    where: { kind: 'ROOM', status: 'LOBBY', createdAt: { lt: cutoff } },
    select: { id: true },
  });
  for (const session of expired) {
    await cancelExpiredRoom(prisma, session.id, now);
  }
  return expired.length;
}

/** Atomically count a running player's disconnect; lobby/finished/spectator events do not count. */
export async function recordDisconnect(
  prisma: PrismaClient,
  sessionId: string,
  actorId: string,
  now = Date.now(),
): Promise<number | null> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) return null;
    const session = await tx.gameSession.findUnique({ where: { id: sessionId }, select: { status: true } });
    if (session?.status !== 'RUNNING') return null;
    const eligibleReason = { OR: [{ eliminationReason: null }, { eliminationReason: { notIn: ['DISCONNECT_FORFEIT', 'MATCH_LEFT'] } }] };
    const result = await tx.gameResult.findFirst({ where: { sessionId, actorId, role: 'PLAYER', status: 'ACTIVE', ...eligibleReason }, select: { disconnectCount: true } });
    if (!result) return null;
    const updated = await tx.gameResult.updateMany({
      where: { sessionId, actorId, role: 'PLAYER', status: 'ACTIVE', ...eligibleReason },
      data: { disconnectCount: { increment: 1 } },
    });
    return updated.count ? result.disconnectCount + 1 : null;
  });
}

/** Keep forfeiting players active for credentialed read-only access until finalization. */
export async function markDisconnectForfeit(
  prisma: PrismaClient,
  sessionId: string,
  actorId: string,
  now = Date.now(),
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) return false;
    const session = await tx.gameSession.findUnique({ where: { id: sessionId }, select: { status: true } });
    if (session?.status !== 'RUNNING') return false;
    const updated = await tx.gameResult.updateMany({
      where: { sessionId, actorId, role: 'PLAYER', status: 'ACTIVE', OR: [{ eliminationReason: null }, { eliminationReason: { notIn: ['DISCONNECT_FORFEIT', 'MATCH_LEFT'] } }] },
      data: { eliminated: true, eliminationReason: 'DISCONNECT_FORFEIT' },
    });
    return updated.count > 0;
  });
}

/** Admin moderation intervention: force-cancel any non-terminal room. */
export async function adminForceEndRoom(
  prisma: PrismaClient,
  sessionId: string,
  options?: { reason?: string | null },
  now: number = Date.now(),
): Promise<{ sessionId: string; roomCode: string | null; previousStatus: string }> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      select: { id: true, kind: true, status: true, roomCode: true },
    });
    if (!session || session.kind !== 'ROOM') throw ApiError.notFound('Room not found.');
    if (session.status === 'FINISHED' || session.status === 'CANCELLED') {
      throw ApiError.conflict(`Room is already ${session.status.toLowerCase()}.`, 'ROOM_ALREADY_TERMINAL');
    }
    await cancelRoomInTransaction(tx, sessionId, now, {
      endedBy: 'ADMIN',
      endReason: options?.reason ?? null,
    });
    return { sessionId: session.id, roomCode: session.roomCode, previousStatus: session.status };
  });
}

/** Admin intervention: remove/revoke a participant from a room. */
export async function adminKickParticipant(
  prisma: PrismaClient,
  sessionId: string,
  targetActorId: string,
  now: number = Date.now(),
): Promise<{ sessionId: string; actorId: string }> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockSessionById(tx, sessionId))) throw ApiError.notFound('Room not found.');
    const session = await tx.gameSession.findUnique({
      where: { id: sessionId },
      select: { id: true, kind: true, hostActorId: true, status: true },
    });
    if (!session || session.kind !== 'ROOM') throw ApiError.notFound('Room not found.');
    const updated = await tx.gameResult.updateMany({
      where: { sessionId, actorId: targetActorId, status: 'ACTIVE' },
      data: {
        status: 'ABANDONED',
        finishedAt: new Date(now),
        credentialExpiresAt: new Date(now),
      },
    });
    if (updated.count === 0) {
      throw ApiError.notFound('Active participant not found in this room.');
    }
    if (session.hostActorId === targetActorId) {
      const nextHost = await tx.gameResult.findFirst({
        where: { sessionId, role: 'PLAYER', status: 'ACTIVE', actorId: { not: targetActorId } },
        orderBy: { createdAt: 'asc' },
      });
      if (nextHost) {
        await tx.gameSession.update({
          where: { id: sessionId },
          data: { hostActorId: nextHost.actorId, hostTokenHash: nextHost.tokenHash },
        });
      }
    }
    return { sessionId, actorId: targetActorId };
  });
}
