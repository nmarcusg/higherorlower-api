import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { categoryIdParamSchema } from './schemas';
import { getCategory, listCategories } from './service';

export interface CatalogRouterDeps {
  prisma: PrismaClient;
  env: Env;
}

/** Public, backend-owned category catalog. */
export function createCatalogRouter({ prisma, env }: CatalogRouterDeps): Router {
  const router = Router();

  router.get('/', async (_req, res, next) => {
    try {
      res.json(await listCategories(prisma, env));
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const { id } = categoryIdParamSchema.parse(req.params);
      const category = await getCategory(prisma, env, id);
      if (!category) throw ApiError.notFound('Category not found.');
      res.json(category);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
