import { randomUUID } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pino, { type Logger } from 'pino';
import type { PrismaClient } from '@prisma/client';
import type { Env } from './env';
import { ApiError, errorHandler, notFoundHandler } from './middleware/error-handler';
import { globalRateLimit } from './middleware/rate-limit';
import type { CreatorVerifier } from './middleware/creator-auth';
import { createCatalogRouter } from './catalog/routes';
import { createPlaysetsRouter } from './playsets/routes';
import { createCreatorPlaysetsRouter } from './playsets/creator-routes';
import { createGamesRouter } from './games/routes';
import { createRoomsRouter } from './rooms/routes';
import type { RoomRuntime } from './rooms/runtime';
import type { GameRuntime } from './games/runtime';
import { buildInfo } from './build-info';

export interface AppDeps {
  env: Env;
  prisma: PrismaClient;
  runtime: GameRuntime;
  /** Live room engine; optional so HTTP-only tests/uses keep working. */
  roomRuntime?: RoomRuntime;
  /** Injection seam for owner-scoped creator routes (tests); defaults to Supabase. */
  verifyCreator?: CreatorVerifier;
}

function requestContext(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const headerId = req.header('x-request-id');
    const requestId =
      headerId && /^[A-Za-z0-9._-]{1,64}$/.test(headerId) ? headerId : randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);

    const log = logger.child({ requestId });
    res.locals.log = log;

    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      // Structured log with no bodies, headers or tokens.
      log.info(
        { method: req.method, path: req.path, status: res.statusCode, durationMs: Math.round(durationMs) },
        'request',
      );
    });
    next();
  };
}

const READY_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function createApp({ env, prisma, runtime, roomRuntime, verifyCreator }: AppDeps): Express {
  const app = express();
  const logger = pino({
    level: env.logLevel,
    redact: {
      paths: ['authorization', 'req.headers.authorization', 'token', 'gameToken', 'password'],
      censor: '[redacted]',
    },
  });
  app.locals.logger = logger;
  app.disable('x-powered-by');

  // Render (and most PaaS) terminate TLS at a proxy. Trust N hops so per-IP rate
  // limiting and logs see the real client address. Default 0 = no trust (local).
  if (env.trustProxy > 0) {
    app.set('trust proxy', env.trustProxy);
  }

  app.use(requestContext(logger));
  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || env.frontendOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(ApiError.forbidden('Origin not allowed.'));
      },
      methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
      maxAge: 600,
    }),
  );

  // The global limiter runs before any body parser. The creator router (mounted
  // before the global 32 KiB parser) brings its own 128 KiB parser, so unrelated
  // routes keep the 32 KiB cap while creator payloads may carry up to 200 items.
  // The creator parser sets `req._body`, so the global parser never re-reads it.
  app.use(globalRateLimit(env));
  app.use('/api/v1/me/playsets', createCreatorPlaysetsRouter({ prisma, env, verifyCreator }));
  app.use(express.json({ limit: '32kb' }));

  app.get('/api/v1/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/v1/ready', async (_req, res) => {
    try {
      await withTimeout(prisma.$queryRaw`SELECT 1`, READY_TIMEOUT_MS);
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.get('/api/v1/version', (_req, res) => {
    // Build identity is safe to expose, but it must never be cached across a
    // deploy or include anything derived from secrets.
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildInfo(env.nodeEnv));
  });

  app.use('/api/v1/categories', createCatalogRouter({ prisma, env }));
  app.use('/api/v1/playsets', createPlaysetsRouter(prisma));
  app.use('/api/v1/rooms', createRoomsRouter({ prisma, env, roomRuntime }));
  app.use('/api/v1', createGamesRouter({ prisma, runtime, env }));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
