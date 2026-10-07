import rateLimit, { type RateLimitRequestHandler } from 'express-rate-limit';
import type { Request, Response } from 'express';
import type { Env } from '../env';

function requestIdOf(res: Response): string | undefined {
  return typeof res.locals.requestId === 'string' ? res.locals.requestId : undefined;
}

function limitedHandler(_req: Request, res: Response): void {
  res.status(429).json({
    code: 'RATE_LIMITED',
    message: 'Too many requests. Please slow down.',
    requestId: requestIdOf(res),
  });
}

function base(env: Env, limit: number): RateLimitRequestHandler {
  return rateLimit({
    windowMs: env.rateLimit.windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitedHandler,
  });
}

/** Application-wide limiter. */
export function globalRateLimit(env: Env): RateLimitRequestHandler {
  return base(env, env.rateLimit.max);
}

/** Stricter limiter for `POST /sessions`. */
export function sessionCreateRateLimit(env: Env): RateLimitRequestHandler {
  return base(env, env.rateLimit.sessionMax);
}

/** Stricter limiter for `POST /sessions/:id/answers`. */
export function answerRateLimit(env: Env): RateLimitRequestHandler {
  return base(env, env.rateLimit.answerMax);
}
