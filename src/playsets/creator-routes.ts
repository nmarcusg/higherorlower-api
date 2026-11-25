import express, { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { assertFeatureEnabled } from '../admin/flags';
import { createRequireCreator, type CreatorVerifier } from '../middleware/creator-auth';
import { creatorRateLimit } from '../middleware/rate-limit';
import {
  createCreatorPlaysetSchema,
  deletePlaysetQuerySchema,
  listPlaysetsQuerySchema,
  playsetIdParamSchema,
  revisionBodySchema,
  updateCreatorPlaysetSchema,
} from './schemas';
import {
  archiveCreatorPlayset,
  createCreatorPlayset,
  deleteCreatorPlayset,
  getOwnedPlayset,
  listOwnedPlaysets,
  publishCreatorPlayset,
  unpublishCreatorPlayset,
  updateCreatorPlayset,
} from './service';

/**
 * Creator route body cap. Creator payloads may carry up to 200 items, so they
 * get a larger parser (128 KiB) than the global 32 KiB parser used elsewhere.
 * This is a byte cap on the raw request body and is intentionally separate from
 * the field/item limits in `schemas.ts`.
 */
export const CREATOR_JSON_LIMIT = '128kb';

export interface CreatorRouterDeps {
  prisma: PrismaClient;
  env: Env;
  /** Injection seam for tests; production uses the Supabase-backed verifier. */
  verifyCreator?: CreatorVerifier;
}

function creatorIdOf(res: { locals: Record<string, unknown> }): string {
  const value = res.locals.creatorId;
  if (typeof value !== 'string') {
    // requireCreator always sets this; defensive guard only.
    throw new Error('Creator id missing from request context.');
  }
  return value;
}

/**
 * Owner-scoped creator playset routes, mounted at `/api/v1/me/playsets`.
 *
 * Middleware order is deliberate: authenticate first (so an unauthenticated
 * request never parses a large body), then the 128 KiB JSON parser, then the
 * per-creator limiter (which keys off the verified `creatorId`).
 */
export function createCreatorPlaysetsRouter({
  prisma,
  env,
  verifyCreator,
}: CreatorRouterDeps): Router {
  const router = Router();

  router.use(createRequireCreator(env, { verify: verifyCreator, prisma }));
  router.use(express.json({ limit: CREATOR_JSON_LIMIT }));
  router.use(creatorRateLimit(env));

  router.get('/', async (req, res, next) => {
    try {
      const query = listPlaysetsQuerySchema.parse(req.query);
      const page = await listOwnedPlaysets(prisma, creatorIdOf(res), query);
      res.json(page);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const body = createCreatorPlaysetSchema.parse(req.body);
      const playset = await createCreatorPlayset(prisma, creatorIdOf(res), body, env);
      res.status(201).json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const playset = await getOwnedPlayset(prisma, creatorIdOf(res), id);
      res.json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.put('/:id', async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const body = updateCreatorPlaysetSchema.parse(req.body);
      const playset = await updateCreatorPlayset(prisma, creatorIdOf(res), id, body, env);
      res.json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/publish', async (req, res, next) => {
    try {
      await assertFeatureEnabled(
        prisma,
        env,
        'creator.publish.enabled',
        'Publishing playsets is temporarily disabled by administrators.',
      );
      const { id } = playsetIdParamSchema.parse(req.params);
      const { expectedRevision } = revisionBodySchema.parse(req.body);
      const playset = await publishCreatorPlayset(prisma, creatorIdOf(res), id, expectedRevision);
      res.json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/unpublish', async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const { expectedRevision } = revisionBodySchema.parse(req.body);
      const playset = await unpublishCreatorPlayset(prisma, creatorIdOf(res), id, expectedRevision);
      res.json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/archive', async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const { expectedRevision } = revisionBodySchema.parse(req.body);
      const playset = await archiveCreatorPlayset(prisma, creatorIdOf(res), id, expectedRevision);
      res.json(playset);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const { id } = playsetIdParamSchema.parse(req.params);
      const query = deletePlaysetQuerySchema.parse(req.query);
      let expectedRevision = query.expectedRevision;
      if (expectedRevision === undefined && req.body && typeof req.body === 'object') {
        expectedRevision = revisionBodySchema.partial().parse(req.body).expectedRevision;
      }
      const result = await deleteCreatorPlayset(prisma, creatorIdOf(res), id, expectedRevision, env);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
