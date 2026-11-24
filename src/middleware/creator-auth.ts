import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { extractDeviceIdHeader, hashPrivacyKey, utcDayDate } from '../admin/privacy';
import { ipv6SafeKey } from './rate-limit';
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
  email?: string | null;
  emailVerified?: boolean;
  displayName?: string | null;
  username?: string | null;
  authProvider?: string | null;
  authProviders?: string[];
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
    const user = data.user;
    const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
    const customClaims =
      meta.custom_claims && typeof meta.custom_claims === 'object'
        ? (meta.custom_claims as Record<string, unknown>)
        : {};
    const appMeta = (user.app_metadata ?? {}) as Record<string, unknown>;
    const displayNameCandidate =
      (typeof meta.full_name === 'string' && meta.full_name) ||
      (typeof meta.name === 'string' && meta.name) ||
      (typeof customClaims.global_name === 'string' && customClaims.global_name) ||
      (typeof meta.preferred_username === 'string' && meta.preferred_username) ||
      (user.email ? user.email.split('@')[0] : null);
    const providerCandidate =
      (typeof appMeta.provider === 'string' && appMeta.provider) ||
      (Array.isArray(user.identities) && typeof user.identities[0]?.provider === 'string'
        ? user.identities[0].provider
        : 'oauth');
    const authProvidersSet = new Set<string>();
    if (Array.isArray(appMeta.providers)) {
      for (const p of appMeta.providers) {
        if (typeof p === 'string' && p.trim()) authProvidersSet.add(p.toLowerCase());
      }
    }
    if (Array.isArray(user.identities)) {
      for (const idRow of user.identities) {
        if (typeof idRow?.provider === 'string' && idRow.provider.trim()) {
          authProvidersSet.add(idRow.provider.toLowerCase());
        }
      }
    }
    if (providerCandidate && providerCandidate !== 'oauth') {
      authProvidersSet.add(providerCandidate.toLowerCase());
    }
    const emailVerified = Boolean(user.email) && (Boolean(user.email_confirmed_at) || meta.email_verified === true);
    const username =
      (typeof meta.preferred_username === 'string' && meta.preferred_username) ||
      (typeof meta.user_name === 'string' && meta.user_name) ||
      (providerCandidate.toLowerCase() === 'discord' && typeof meta.full_name === 'string'
        ? meta.full_name
        : null) ||
      null;
    return {
      id: user.id,
      email: user.email ?? null,
      emailVerified,
      displayName: displayNameCandidate ?? 'Creator',
      username,
      authProvider: providerCandidate,
      authProviders: Array.from(authProvidersSet),
    };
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
  /** Optional Prisma client to upsert CreatorProfile, link devices, and check suspensions. */
  prisma?: PrismaClient;
  /** Set false to skip profile sync / suspension lookup (defaults true when prisma is provided). */
  syncProfile?: boolean;
}

const CLAIM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateClaimCode(): string {
  const bytes = randomBytes(6);
  let out = 'HL-';
  for (let i = 0; i < 6; i += 1) {
    out += CLAIM_CODE_ALPHABET[bytes[i]! % CLAIM_CODE_ALPHABET.length];
  }
  return out;
}

function slugHandle(creator: VerifiedCreator): string {
  const rawBase =
    (creator.displayName || creator.email?.split('@')[0] || 'creator')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '')
      .slice(0, 18) || 'creator';
  const suffix = creator.id.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 6) || 'user';
  return `${rawBase}-${suffix}`;
}

async function syncCreatorState(
  prisma: PrismaClient,
  env: Env,
  req: Request,
  creator: VerifiedCreator,
): Promise<void> {
  const now = new Date();
  const profileDelegate = (prisma as unknown as { creatorProfile?: PrismaClient['creatorProfile'] }).creatorProfile;
  if (profileDelegate) {
    const existing = await profileDelegate.findUnique({ where: { userId: creator.id } });
    if (existing) {
      await profileDelegate.update({
        where: { userId: creator.id },
        data: {
          lastSeenAt: now,
          ...(creator.email ? { email: creator.email } : {}),
          ...(creator.displayName ? { displayName: creator.displayName } : {}),
          ...(creator.authProvider ? { authProvider: creator.authProvider } : {}),
        },
      });
    } else {
      const ipKey = ipv6SafeKey(typeof req.ip === 'string' ? req.ip : undefined);
      const signupIpHash = ipKey !== 'unknown' ? hashPrivacyKey('ip', ipKey, env.privacySalt) : null;
      const baseHandle = slugHandle(creator);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await profileDelegate.create({
            data: {
              userId: creator.id,
              handle: attempt === 0 ? baseHandle : `${baseHandle.slice(0, 22)}-${randomBytes(2).toString('hex')}`,
              displayName: creator.displayName || 'Creator',
              email: creator.email ?? null,
              authProvider: creator.authProvider || 'oauth',
              tier: 'FREE',
              maxPlaysets: 3,
              maxItemsPerSet: 50,
              kofiClaimCode: generateClaimCode(),
              signupIpHash,
              lastSeenAt: now,
            },
          });
          break;
        } catch (err) {
          const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
          if (code === 'P2002' && attempt < 3) continue;
          // Another concurrent request created the profile for userId first.
          if (code === 'P2002') break;
          throw err;
        }
      }
    }
  }

  const deviceId = extractDeviceIdHeader(req);
  if (deviceId) {
    const deviceHash = hashPrivacyKey('device', deviceId, env.privacySalt);
    const deviceDelegate = (prisma as unknown as { creatorDevice?: PrismaClient['creatorDevice'] }).creatorDevice;
    if (deviceDelegate) {
      await deviceDelegate.upsert({
        where: { userId_deviceHash: { userId: creator.id, deviceHash } },
        create: { userId: creator.id, deviceHash, firstSeen: now, lastSeen: now },
        update: { lastSeen: now },
      });
    }
    const visitorDelegate = (prisma as unknown as { dailyVisitor?: PrismaClient['dailyVisitor'] }).dailyVisitor;
    if (visitorDelegate) {
      const today = utcDayDate(now.getTime());
      await visitorDelegate.upsert({
        where: { day_visitorHash: { day: today, visitorHash: deviceHash } },
        create: { day: today, visitorHash: deviceHash, isCreator: true, firstSeen: now, lastSeen: now },
        update: { isCreator: true, lastSeen: now },
      });
    }
  }

  const restrictionDelegate = (prisma as unknown as { creatorRestriction?: PrismaClient['creatorRestriction'] }).creatorRestriction;
  if (restrictionDelegate) {
    const activeSuspension = await restrictionDelegate.findFirst({
      where: {
        userId: creator.id,
        type: 'SUSPENDED',
        liftedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { reason: true },
    });
    if (activeSuspension) {
      throw new ApiError(
        403,
        'CREATOR_SUSPENDED',
        `Your creator account is suspended: ${activeSuspension.reason}`,
      );
    }
  }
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
  const prisma = options.prisma;
  const shouldSyncProfile = Boolean(prisma && options.syncProfile !== false);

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

    let creator: VerifiedCreator;
    try {
      creator = await withTimeout(verify(jwt), timeoutMs);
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
      return;
    }

    // Server-derived identity only; never from the request body.
    res.locals.creatorId = creator.id;
    res.locals.creator = creator;

    if (shouldSyncProfile && prisma) {
      try {
        await syncCreatorState(prisma, env, req, creator);
      } catch (err) {
        next(err);
        return;
      }
    }

    next();
  };
}
