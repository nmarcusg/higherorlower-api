import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { reportRateLimit } from '../middleware/rate-limit';
import {
  listPlaysetsQuerySchema,
  playsetIdParamSchema,
  reportPlaysetSchema,
} from './schemas';
import { createPlaysetReport } from './moderation';
import { getPublishedPlayset, listPublishedPlaysets } from './service';

const FALLBACK_ENV: Env = {
  nodeEnv: 'production',
  port: 3000,
  databaseUrl: '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 300, sessionMax: 20, answerMax: 600, readMax: 1200 },
  logLevel: 'info',
  supabase: {},
  trustProxy: 0,
  providerKeys: {},
};

export function createPlaysetsRouter(prisma: PrismaClient, env: Env = FALLBACK_ENV): Router {
  const router = Router();

  router.get('/', async (req, res, next) => {
    try {
      const query = listPlaysetsQuerySchema.parse(req.query);
      const page = await listPublishedPlaysets(prisma, query);
      res.json(page);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const playset = await getPublishedPlayset(prisma, id);
      if (!playset) {
        throw ApiError.notFound('Playset not found.');
      }
      res.json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/reports', reportRateLimit(env), async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const body = reportPlaysetSchema.parse(req.body);
      const report = await createPlaysetReport(prisma, env, {
        playsetId: id,
        reason: body.reason,
        details: body.details,
        deviceId: body.deviceId ?? req.header('x-device-id') ?? undefined,
        ip: req.ip,
      });
      res.status(201).json(report);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
