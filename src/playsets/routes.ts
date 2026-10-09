import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { listPlaysetsQuerySchema, playsetIdParamSchema } from './schemas';
import { getPublishedPlayset, listPublishedPlaysets } from './service';

export function createPlaysetsRouter(prisma: PrismaClient): Router {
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

  return router;
}
