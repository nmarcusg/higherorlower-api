import express, { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { handleKofiWebhook, handleXenditWebhook } from './service';

export function createWebhooksRouter({
  prisma,
  env,
}: {
  prisma: PrismaClient;
  env: Env;
}): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '64kb' }));
  router.use(express.json({ limit: '64kb' }));

  router.post('/xendit', async (req, res, next) => {
    try {
      const token = req.header('x-callback-token');
      const body =
        typeof req.body === 'object' && req.body !== null
          ? (req.body as Record<string, unknown>)
          : {};
      const result = await handleXenditWebhook(prisma, env, token, body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/kofi', async (req, res, next) => {
    try {
      const result = await handleKofiWebhook(prisma, env, req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
