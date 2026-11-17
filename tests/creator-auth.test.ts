import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import {
  createRequireCreator,
  extractCreatorJwt,
  type CreatorVerifier,
} from '../src/middleware/creator-auth';
import { extractBearerToken } from '../src/middleware/game-auth';
import { ApiError } from '../src/middleware/error-handler';
import type { Env } from '../src/env';

const baseEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 1, sessionMax: 1, answerMax: 1, readMax: 1 },
  logLevel: 'fatal',
  supabase: {},
  trustProxy: 0,
  tmdbApiKey: undefined,
  providerKeys: {},
};

/** A syntactically valid compact JWS (not a real Supabase token). */
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2ln';
/** A guest game token: 64 lowercase hex characters. */
const GAME_TOKEN = 'a'.repeat(64);

function fakeReq(authorization?: string): Request {
  return {
    header: (name: string) =>
      name.toLowerCase() === 'authorization' ? authorization : undefined,
  } as unknown as Request;
}

function fakeRes(): Response {
  return { locals: {} } as unknown as Response;
}

async function run(
  mw: (req: Request, res: Response, next: NextFunction) => Promise<void>,
  req: Request,
  res: Response,
): Promise<unknown> {
  let nextArg: unknown = 'NEXT_NOT_CALLED';
  await mw(req, res, ((err?: unknown) => {
    nextArg = err;
  }) as NextFunction);
  return nextArg;
}

function makeStatusError(status: number): Error & { status: number } {
  const err = new Error('upstream') as Error & { status: number };
  err.status = status;
  return err;
}

describe('creator JWT extraction (credential separation)', () => {
  it('accepts a compact JWS and rejects a 64-hex guest game token', () => {
    expect(extractCreatorJwt(`Bearer ${JWT}`)).toBe(JWT);
    expect(extractCreatorJwt(`Bearer ${GAME_TOKEN}`)).toBeUndefined();
    expect(extractCreatorJwt(undefined)).toBeUndefined();
    expect(extractCreatorJwt('Bearer not-a-token')).toBeUndefined();
  });

  it('the guest game-token middleware rejects a JWT', () => {
    // game-auth requires exactly 64 lowercase hex, so a JWT is never accepted.
    expect(extractBearerToken(`Bearer ${JWT}`)).toBeUndefined();
    expect(extractBearerToken(`Bearer ${GAME_TOKEN}`)).toBe(GAME_TOKEN);
  });
});

describe('createRequireCreator', () => {
  it('derives creatorId from the verified Supabase user id', async () => {
    const verify = vi.fn<CreatorVerifier>().mockResolvedValue({ id: 'user-1' });
    const mw = createRequireCreator(baseEnv, { verify });
    const res = fakeRes();

    const err = await run(mw, fakeReq(`Bearer ${JWT}`), res);

    expect(err).toBeUndefined();
    expect(verify).toHaveBeenCalledWith(JWT);
    expect((res.locals as { creatorId?: string }).creatorId).toBe('user-1');
  });

  it('rejects a missing credential without calling the verifier', async () => {
    const verify = vi.fn<CreatorVerifier>();
    const mw = createRequireCreator(baseEnv, { verify });

    const err = await run(mw, fakeReq(undefined), fakeRes());

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).statusCode).toBe(401);
    expect(verify).not.toHaveBeenCalled();
  });

  it('rejects a guest game token shape without calling the verifier', async () => {
    const verify = vi.fn<CreatorVerifier>();
    const mw = createRequireCreator(baseEnv, { verify });

    const err = await run(mw, fakeReq(`Bearer ${GAME_TOKEN}`), fakeRes());

    expect((err as ApiError).statusCode).toBe(401);
    expect(verify).not.toHaveBeenCalled();
  });

  it('maps invalid/expired credentials (400/401/403) to 401', async () => {
    for (const status of [400, 401, 403]) {
      const verify = vi.fn<CreatorVerifier>().mockRejectedValue(makeStatusError(status));
      const mw = createRequireCreator(baseEnv, { verify });

      const err = await run(mw, fakeReq(`Bearer ${JWT}`), fakeRes());

      expect((err as ApiError).statusCode).toBe(401);
      expect((err as ApiError).code).toBe('UNAUTHORIZED');
    }
  });

  it('maps an auth-service outage (network/5xx) to a safe 503, never authenticating', async () => {
    const verify = vi.fn<CreatorVerifier>().mockRejectedValue(new Error('ECONNREFUSED'));
    const mw = createRequireCreator(baseEnv, { verify });
    const res = fakeRes();

    const err = await run(mw, fakeReq(`Bearer ${JWT}`), res);

    expect((err as ApiError).statusCode).toBe(503);
    expect((err as ApiError).code).toBe('IDENTITY_PROVIDER_UNAVAILABLE');
    expect((res.locals as { creatorId?: string }).creatorId).toBeUndefined();
  });

  it('maps upstream rate limiting (429) to 429', async () => {
    const verify = vi.fn<CreatorVerifier>().mockRejectedValue(makeStatusError(429));
    const mw = createRequireCreator(baseEnv, { verify });

    const err = await run(mw, fakeReq(`Bearer ${JWT}`), fakeRes());

    expect((err as ApiError).statusCode).toBe(429);
  });

  it('fails closed (503) when Supabase Auth is not configured', async () => {
    // baseEnv.supabase is empty and no verifier is injected.
    const mw = createRequireCreator(baseEnv);

    const err = await run(mw, fakeReq(`Bearer ${JWT}`), fakeRes());

    expect((err as ApiError).statusCode).toBe(503);
    expect((err as ApiError).code).toBe('CREATOR_AUTH_UNAVAILABLE');
  });
});
