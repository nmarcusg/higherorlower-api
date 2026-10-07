import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { requireGameToken } from '../middleware/game-auth';
import { answerRateLimit, sessionCreateRateLimit } from '../middleware/rate-limit';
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
      const body = createSessionSchema.parse(req.body);
      const result = await createSoloSession(prisma, runtime, body, env.gameTokenTtlDays);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/sessions/:id', requireGameToken, async (req, res, next) => {
    try {
      const { id } = sessionIdParamSchema.parse(req.params);
      const state = await getSessionState(prisma, runtime, id, tokenHashOf(res));
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/sessions/:id/answers',
    answerRateLimit(env),
    requireGameToken,
    async (req, res, next) => {
      try {
        const { id } = sessionIdParamSchema.parse(req.params);
        const body = submitAnswerSchema.parse(req.body);
        const view = await submitAnswer(prisma, runtime, id, tokenHashOf(res), body);
        res.json(view);
      } catch (err) {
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

  router.get('/sessions/:id/results', requireGameToken, async (req, res, next) => {
    try {
      const { id } = sessionIdParamSchema.parse(req.params);
      const results = await getResults(prisma, runtime, id, tokenHashOf(res));
      res.json(results);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

function tokenHashOf(res: { locals: Record<string, unknown> }): string {
  const value = res.locals.gameTokenHash;
  if (typeof value !== 'string') {
    // requireGameToken always sets this; this is a defensive guard.
    throw new Error('Game token hash missing from request context.');
  }
  return value;
}
