import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { assertFeatureEnabled } from '../admin/flags';
import { requireGameToken } from '../middleware/game-auth';
import { actorRateLimit, sessionCreateRateLimit } from '../middleware/rate-limit';
import { recordVisitorPing } from '../telemetry/service';
import type { GameRuntime } from './runtime';
import { createSessionSchema, sessionIdParamSchema, submitAnswerSchema } from './schemas';
import {
  createSoloSession,
  endSession,
  getResults,
  getSessionState,
  submitAnswer,
} from './service';

export interface GamesRouterDeps {
  prisma: PrismaClient;
  runtime: GameRuntime;
  env: Env;
}

export function createGamesRouter({ prisma, runtime, env }: GamesRouterDeps): Router {
  const router = Router();

  router.post('/sessions', sessionCreateRateLimit(env), async (req, res, next) => {
    try {
      await assertFeatureEnabled(
        prisma,
        env,
        'solo.create.enabled',
        'New solo sessions are temporarily paused by administrators.',
      );
      const body = createSessionSchema.parse(req.body);
      const result = await createSoloSession(prisma, runtime, body, env.gameTokenTtlDays);
      if ((prisma as unknown as { dailyVisitor?: unknown }).dailyVisitor) {
        void recordVisitorPing(prisma, env, {
          deviceId: body.deviceId ?? req.header('x-device-id') ?? undefined,
          ip: req.ip,
        }).catch(() => undefined);
      }
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/sessions/:id',
    requireGameToken,
    actorRateLimit(env, env.rateLimit.readMax),
    async (req, res, next) => {
      try {
        const { id } = sessionIdParamSchema.parse(req.params);
        const state = await getSessionState(prisma, runtime, id, tokenHashOf(res));
        res.json(state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/sessions/:id/answers',
    // Auth runs first so the actor limiter keys off the verified token hash only.
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      // Captured on ingress for diagnostics; queue-processing time stays authoritative.
      const receivedAt = Date.now();
      try {
        const { id } = sessionIdParamSchema.parse(req.params);
        const body = submitAnswerSchema.parse(req.body);
        const view = await submitAnswer(prisma, runtime, id, tokenHashOf(res), body);
        logAnswer(res, receivedAt, 'answer processed');
        res.json(view);
      } catch (err) {
        logAnswer(res, receivedAt, 'answer rejected');
        next(err);
      }
    },
  );

  router.post('/sessions/:id/end', requireGameToken, async (req, res, next) => {
    try {
      const { id } = sessionIdParamSchema.parse(req.params);
      const state = await endSession(prisma, runtime, id, tokenHashOf(res));
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/sessions/:id/results',
    requireGameToken,
    actorRateLimit(env, env.rateLimit.readMax),
    async (req, res, next) => {
      try {
        const { id } = sessionIdParamSchema.parse(req.params);
        const results = await getResults(prisma, runtime, id, tokenHashOf(res));
        res.json(results);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

function logAnswer(
  res: { locals: Record<string, unknown> },
  receivedAt: number,
  message: string,
): void {
  const log = res.locals.log as { info?: (obj: unknown, msg?: string) => void } | undefined;
  log?.info?.({ receivedAt, processingMs: Date.now() - receivedAt }, message);
}

function tokenHashOf(res: { locals: Record<string, unknown> }): string {
  const value = res.locals.gameTokenHash;
  if (typeof value !== 'string') {
    // requireGameToken always sets this; this is a defensive guard.
    throw new Error('Game token hash missing from request context.');
  }
  return value;
}
