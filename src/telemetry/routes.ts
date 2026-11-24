import { Router } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { telemetryRateLimit } from '../middleware/rate-limit';
import { recordVisitorPing } from './service';

const visitBodySchema = z
  .object({
    deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  })
  .strict();

export function createTelemetryRouter({
  prisma,
  env,
}: {
  prisma: PrismaClient;
  env: Env;
}): Router {
  const router = Router();

  router.post('/visit', telemetryRateLimit(env), async (req, res, next) => {
    try {
      const parsed = visitBodySchema.safeParse(req.body ?? {});
      const deviceId = parsed.success
        ? parsed.data.deviceId ?? req.header('x-device-id') ?? undefined
        : req.header('x-device-id') ?? undefined;
      const result = await recordVisitorPing(prisma, env, {
        deviceId,
        ip: req.ip,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
