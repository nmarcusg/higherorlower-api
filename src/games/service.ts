import { randomBytes, randomUUID } from 'node:crypto';
import type { PrismaClient, Prisma } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { hashesEqual, hashToken } from '../middleware/game-auth';
import { loadSessionContent } from '../playsets/service';
import {
  EngineError,
  GameEngine,
  RULES_VERSION,
  type EngineAnswerResult,
  type EnginePhase,
  type EnginePublicState,
  type EngineStatus,
  type GameMode,
} from './engine';
import {
  GameRuntime,
  RuntimeError,
  type FinalizePayload,
  type RuntimeSession,
  type RuntimeStatus,
  type SessionFinalizer,
} from './runtime';

export interface CreateSessionInput {
  playsetId: string;
  mode: GameMode;
}

export interface CreateSessionResult {
  sessionId: string;
  gameToken: string;
  state: EnginePublicState;
}

/** CANCELLED/FINALIZING are view states the pure engine never emits. */
export type SessionPhase = EnginePhase | 'CANCELLED';
export type SessionStatus = EngineStatus | 'FINALIZING' | 'CANCELLED';

export interface SessionStateView extends Omit<EnginePublicState, 'phase' | 'status'> {
  phase: SessionPhase;
  status: SessionStatus;
  runtimeStatus: RuntimeStatus;
}

export interface AnswerView extends EngineAnswerResult {
  runtimeStatus: RuntimeStatus;
}

export interface ResultsView {
  sessionId: string;
  status: RuntimeStatus;
  score: number;
  eliminated: boolean;
  finishedAt: string | null;
  mode: GameMode;
}

const MS_PER_DAY = 86_400_000;

function mapEngineError(err: unknown): never {
  if (err instanceof ApiError) throw err;
  if (err instanceof EngineError) {
    throw new ApiError(err.statusCode, err.code, err.message);
  }
  if (err instanceof RuntimeError) {
    throw ApiError.notFound(err.message);
  }
  throw err;
}

/** Atomic finalization: results + terminal session status in one transaction. */
export function createPrismaFinalizer(prisma: PrismaClient): SessionFinalizer {
  return {
    async finalize(payload: FinalizePayload): Promise<void> {
      const finishedAt = new Date(payload.finishedAt);
      const credentialExpiresAt = new Date(payload.credentialExpiresAt);
      await prisma.$transaction([
        prisma.gameSession.update({
          where: { id: payload.sessionId },
          data: { status: 'FINISHED', finishedAt, credentialExpiresAt },
        }),
        prisma.gameResult.upsert({
          where: {
            sessionId_actorId: { sessionId: payload.sessionId, actorId: payload.actorId },
          },
          create: {
            sessionId: payload.sessionId,
            actorId: payload.actorId,
            nickname: payload.nickname,
            tokenHash: payload.tokenHash,
            credentialExpiresAt,
            status: 'FINALIZED',
            score: payload.score,
            eliminated: payload.eliminated,
            finishedAt,
          },
          update: {
            score: payload.score,
            eliminated: payload.eliminated,
            status: 'FINALIZED',
            finishedAt,
            credentialExpiresAt,
          },
        }),
      ]);
    },
  };
}

/** Cancel sessions left RUNNING/FINALIZING by a previous process. */
export async function cancelOrphanedSessions(prisma: PrismaClient): Promise<number> {
  const [sessions] = await prisma.$transaction([
    prisma.gameSession.updateMany({
      where: { status: { in: ['RUNNING', 'FINALIZING'] } },
      data: { status: 'CANCELLED' },
    }),
    // Their in-progress membership rows become abandoned in the same transaction.
    prisma.gameResult.updateMany({
      where: { status: 'ACTIVE', session: { status: 'CANCELLED' } },
      data: { status: 'ABANDONED' },
    }),
  ]);
  return sessions.count;
}

export async function createSoloSession(
  prisma: PrismaClient,
  runtime: GameRuntime,
  input: CreateSessionInput,
  ttlDays: number,
): Promise<CreateSessionResult> {
  const now = runtime.now();
  const content = await loadSessionContent(prisma, input.playsetId, now);
  if (!content) {
    throw ApiError.notFound('Playset not found or not available.');
  }

  const sessionId = randomUUID();
  let engine: GameEngine;
  try {
    engine = new GameEngine({
      sessionId,
      mode: input.mode,
      items: content.items,
      startTime: now,
    });
  } catch (err) {
    mapEngineError(err);
    throw err; // unreachable; satisfies control-flow analysis
  }

  const gameToken = randomBytes(32).toString('hex');
  const hostTokenHash = hashToken(gameToken);
  const actorId = randomUUID();
  const credentialExpiresAt = now + ttlDays * MS_PER_DAY;

  const snapshot = {
    playsetId: content.playsetId,
    revision: content.revision,
    title: content.title,
    metricName: content.metricName,
    metricUnit: content.metricUnit,
    items: content.items,
  } as unknown as Prisma.InputJsonValue;

  const settings = {
    mode: input.mode,
    rulesVersion: RULES_VERSION,
  } as unknown as Prisma.InputJsonValue;

  // Insert membership first, atomically with the session. The unique
  // (sessionId, actorId) constraint keeps finalization retry-safe.
  await prisma.$transaction([
    prisma.gameSession.create({
      data: {
        id: sessionId,
        playsetId: content.playsetId,
        mode: input.mode,
        kind: 'SOLO',
        status: 'RUNNING',
        rulesVersion: RULES_VERSION,
        snapshot,
        hostActorId: actorId,
        hostTokenHash,
        credentialExpiresAt: new Date(credentialExpiresAt),
        settings,
      },
    }),
    prisma.gameResult.create({
      data: {
        sessionId,
        actorId,
        nickname: 'Guest',
        tokenHash: hostTokenHash,
        credentialExpiresAt: new Date(credentialExpiresAt),
        status: 'ACTIVE',
        score: 0,
        eliminated: false,
        finishedAt: null,
      },
    }),
  ]);

  const session: RuntimeSession = {
    sessionId,
    actorId,
    nickname: 'Guest',
    playsetId: content.playsetId,
    kind: 'SOLO',
    hostTokenHash,
    credentialExpiresAt,
    createdAt: now,
    lastActivityAt: now,
    engine,
    persistence: 'PENDING',
  };
  runtime.register(session);
  // Session creation counts as participant activity.
  runtime.touch(sessionId, now);

  return { sessionId, gameToken, state: engine.publicState(now) };
}

function authorize(session: RuntimeSession, tokenHash: string, now: number): void {
  if (!hashesEqual(session.hostTokenHash, tokenHash)) {
    throw ApiError.forbidden('This game token does not belong to this session.');
  }
  if (session.credentialExpiresAt <= now) {
    throw ApiError.unauthorized('This game token has expired.');
  }
}

interface TerminalView {
  status: SessionStatus;
  phase: SessionPhase;
  runtimeStatus: RuntimeStatus;
}

/**
 * Single terminal vocabulary for a session that is no longer live in this
 * process. An inactive RUNNING row belongs to a dead process, so it reports
 * CANCELLED rather than pretending to be FINISHED.
 */
function toTerminalView(dbStatus: string): TerminalView {
  switch (dbStatus) {
    case 'FINISHED':
      return { status: 'FINISHED', phase: 'FINISHED', runtimeStatus: 'FINISHED' };
    case 'FINALIZING':
      return { status: 'FINALIZING', phase: 'FINISHED', runtimeStatus: 'FINALIZING' };
    case 'CANCELLED':
      return { status: 'CANCELLED', phase: 'CANCELLED', runtimeStatus: 'CANCELLED' };
    default:
      return { status: 'CANCELLED', phase: 'CANCELLED', runtimeStatus: 'CANCELLED' };
  }
}

export async function getSessionState(
  prisma: PrismaClient,
  runtime: GameRuntime,
  sessionId: string,
  tokenHash: string,
): Promise<SessionStateView> {
  const session = runtime.get(sessionId);
  if (!session) {
    return getInactiveSessionState(prisma, sessionId, tokenHash);
  }
  authorize(session, tokenHash, runtime.now());
  runtime.touch(sessionId);
  const state = await runtime.enqueue(
    sessionId,
    (current, now) => {
      current.engine.sweep(now);
      return current.engine.publicState(now);
    },
  );
  return { ...state, runtimeStatus: runtime.statusOf(session) };
}

async function getInactiveSessionState(
  prisma: PrismaClient,
  sessionId: string,
  tokenHash: string,
): Promise<SessionStateView> {
  const row = await prisma.gameSession.findUnique({ where: { id: sessionId } });
  if (!row) throw ApiError.notFound('Session not found.');
  if (!hashesEqual(row.hostTokenHash, tokenHash)) {
    throw ApiError.forbidden('This game token does not belong to this session.');
  }
  if (row.credentialExpiresAt.getTime() <= Date.now()) {
    throw ApiError.unauthorized('This game token has expired.');
  }
  const terminal = toTerminalView(row.status);
  const result = await prisma.gameResult.findFirst({
    where: { sessionId, status: 'FINALIZED' },
  });
  return {
    sessionId,
    questionId: null,
    stateVersion: 0,
    serverNow: runtimeSafeNow(),
    phase: terminal.phase,
    status: terminal.status,
    mode: row.mode as GameMode,
    score: result?.score ?? 0,
    expiresAt: null,
    revealEndsAt: null,
    revealed: false,
    left: null,
    right: null,
    runtimeStatus: terminal.runtimeStatus,
  };
}

function runtimeSafeNow(): number {
  return Date.now();
}

export async function submitAnswer(
  prisma: PrismaClient,
  runtime: GameRuntime,
  sessionId: string,
  tokenHash: string,
  input: { questionId: string; choice: 'HIGHER' | 'LOWER'; requestId: string },
): Promise<AnswerView> {
  const session = runtime.get(sessionId);
  if (!session) {
    const row = await prisma.gameSession.findUnique({ where: { id: sessionId } });
    if (!row) throw ApiError.notFound('Session not found.');
    if (!hashesEqual(row.hostTokenHash, tokenHash)) {
      throw ApiError.forbidden('This game token does not belong to this session.');
    }
    if (row.credentialExpiresAt.getTime() <= Date.now()) {
      throw ApiError.unauthorized('This game token has expired.');
    }
    throw ApiError.conflict('This session is no longer active.', 'SESSION_NOT_ACTIVE');
  }
  authorize(session, tokenHash, runtime.now());
  runtime.touch(sessionId);
  try {
    const result = await runtime.enqueue(sessionId, (current, now) =>
      current.engine.answer(input, now),
    );
    return { ...result, runtimeStatus: runtime.statusOf(session) };
  } catch (err) {
    mapEngineError(err);
    throw err;
  }
}

export async function endSession(
  prisma: PrismaClient,
  runtime: GameRuntime,
  sessionId: string,
  tokenHash: string,
): Promise<SessionStateView> {
  const session = runtime.get(sessionId);
  if (!session) {
    return getInactiveSessionState(prisma, sessionId, tokenHash);
  }
  authorize(session, tokenHash, runtime.now());
  runtime.touch(sessionId);
  const state = await runtime.enqueue(sessionId, (current, now) => {
    current.engine.end();
    return current.engine.publicState(now);
  });
  return { ...state, runtimeStatus: runtime.statusOf(session) };
}

export async function getResults(
  prisma: PrismaClient,
  runtime: GameRuntime,
  sessionId: string,
  tokenHash: string,
): Promise<ResultsView> {
  const session = runtime.get(sessionId);
  if (!session) {
    const row = await prisma.gameSession.findUnique({ where: { id: sessionId } });
    if (!row) throw ApiError.notFound('Session not found.');
    if (!hashesEqual(row.hostTokenHash, tokenHash)) {
      throw ApiError.forbidden('This game token does not belong to this session.');
    }
    if (row.credentialExpiresAt.getTime() <= Date.now()) {
      throw ApiError.unauthorized('This game token has expired.');
    }
    const terminal = toTerminalView(row.status);
    const result = await prisma.gameResult.findFirst({
      where: { sessionId, status: 'FINALIZED' },
    });
    return {
      sessionId,
      status: terminal.runtimeStatus,
      score: result?.score ?? 0,
      eliminated: result?.eliminated ?? false,
      finishedAt: result?.finishedAt ? result.finishedAt.toISOString() : null,
      mode: row.mode as GameMode,
    };
  }

  authorize(session, tokenHash, runtime.now());
  runtime.touch(sessionId);
  const status = runtime.statusOf(session);

  if (status === 'RUNNING') {
    return {
      sessionId,
      status,
      score: session.engine.score,
      eliminated: session.engine.eliminated,
      finishedAt: null,
      mode: session.engine.mode,
    };
  }

  if (status === 'FINALIZING') {
    return {
      sessionId,
      status,
      score: session.engine.score,
      eliminated: session.engine.eliminated,
      finishedAt: null,
      mode: session.engine.mode,
    };
  }

  const result = await prisma.gameResult.findFirst({
    where: { sessionId, status: 'FINALIZED' },
  });
  return {
    sessionId,
    status,
    score: result?.score ?? session.engine.score,
    eliminated: result?.eliminated ?? session.engine.eliminated,
    finishedAt: result?.finishedAt ? result.finishedAt.toISOString() : null,
    mode: session.engine.mode,
  };
}
