import type { NextFunction, Request, Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Env } from '../env';
import { ApiError } from './error-handler';

/**
 * Creator authentication via Supabase Auth.
 *
 * The frontend obtains a Supabase **access token** (JWT) for the signed-in
 * creator and sends it as `Authorization: Bearer <jwt>`. We verify it
 * server-side with `supabase.auth.getUser(jwt)`, which asks the Supabase Auth
 * server to validate the token and return the authoritative user file. Identity
 * is therefore never derived from a locally decoded token or a client-supplied
 * id; `creatorId` is taken only from the verified Supabase user id.
 *
 * Token lifetime / revocation: a Supabase access token is a stateless JWT that
 * is accepted until it expires. Signing out or revoking a session prevents new
 * tokens from being issued and invalidates the refresh token, but an
 * **already-issued access token can remain valid until its `exp`**. This
 * middleware does NOT provide, and must not be relied on for, immediate
 * revocation. If the contract later requires instant revocation, that is a
 * separate gap to close (short access-token TTL, a revocation denylist, or an
 * explicit session check).
 *
 * Only the public anon/publishable key is used, so no privileged key is needed
 * for identity verification. The JWT is never logged.
 *
 * This is deliberately distinct from guest game tokens
 * (see `src/middleware/game-auth.ts`): a game token is a 64-character opaque hex
 * value, whereas a Supabase access token is a compact JWS. Neither middleware
 * accepts the other credential's shape, so the two never collide despite both
 * travelling in the `Authorization` header.
 */

/** Compact JWS shape (three base64url segments) of a Supabase access token. */
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const DEFAULT_TIMEOUT_MS = 4_000;

export interface VerifiedCreator {
  /** Supabase user id (`user.id`) — used as the server-derived `creatorId`. */
  id: string;
}

/** Verifies an access token and returns the authenticated creator. */
export type CreatorVerifier = (jwt: string) => Promise<VerifiedCreator>;

/** Extract a well-formed bearer JWT; rejects opaque 64-hex game tokens. */
export function extractCreatorJwt(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const token = match?.[1];
  return token && JWT_PATTERN.test(token) ? token : undefined;
}

/**
 * Build a verifier backed by the Supabase Auth server. Uses the public anon key
 * only. Sessions/auto-refresh are disabled because this client is request-scoped
 * and stateless.
 */
export function createSupabaseVerifier(url: string, anonKey: string): CreatorVerifier {
  const client: SupabaseClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  return async (jwt: string): Promise<VerifiedCreator> => {
    const { data, error } = await client.auth.getUser(jwt);
    if (error || !data.user) {
      const err = new Error('invalid access token') as Error & { status?: number };
      err.status = typeof error?.status === 'number' ? error.status : 401;
      throw err;
    }
    return { id: data.user.id };
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('identity verification timed out')), ms);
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

export interface RequireCreatorOptions {
  /** Injection seam for tests; defaults to the Supabase-backed verifier. */
  verify?: CreatorVerifier;
  timeoutMs?: number;
}

/**
 * Express middleware factory for creator-only routes.
 *
 * Fails closed: `503` when Supabase Auth is not configured or unreachable,
 * `401` when the credential is missing/invalid/expired, `429` when the auth
 * service rate-limits us. Mount it only on owner-scoped creator routes; guest
 * session routes keep using `requireGameToken` and stay account-free.
 */
export function createRequireCreator(
  env: Env,
  options: RequireCreatorOptions = {},
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  const verify =
    options.verify ??
    (env.supabase.url && env.supabase.anonKey
      ? createSupabaseVerifier(env.supabase.url, env.supabase.anonKey)
      : undefined);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async function requireCreator(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (!verify) {
      next(new ApiError(503, 'CREATOR_AUTH_UNAVAILABLE', 'Creator authentication is unavailable.'));
      return;
    }

    const jwt = extractCreatorJwt(req.header('authorization'));
    if (!jwt) {
      next(ApiError.unauthorized('A creator session is required.'));
      return;
    }

    try {
      const creator = await withTimeout(verify(jwt), timeoutMs);
      // Server-derived identity only; never from the request body.
      res.locals.creatorId = creator.id;
      next();
    } catch (err) {
      const status =
        typeof err === 'object' && err !== null
          ? (err as { status?: unknown }).status
          : undefined;

      if (status === 400 || status === 401 || status === 403) {
        next(ApiError.unauthorized('Your creator session is invalid or has expired.'));
        return;
      }
      if (status === 429) {
        next(ApiError.tooManyRequests('Too many authentication requests. Please retry shortly.'));
        return;
      }
      // 5xx, timeout, or network failure: upstream unavailable. Fail closed.
      next(new ApiError(503, 'IDENTITY_PROVIDER_UNAVAILABLE', 'Authentication service unavailable.'));
    }
  };
}
