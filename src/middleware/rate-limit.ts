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

/**
 * Parse an IPv6 address into exactly eight lowercase hextets, honouring a
 * single `::` zero-run. Returns `null` when the address does not resolve to
 * eight hextets so callers can fall back instead of collapsing the prefix.
 */
function expandHextets(address: string): string[] | null {
  const parseGroups = (part: string): string[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    }
    return groups;
  };

  const doubleColonParts = address.split('::');
  if (doubleColonParts.length > 2) return null;

  if (doubleColonParts.length === 1) {
    const hextets = parseGroups(address);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const head = parseGroups(doubleColonParts[0] ?? '');
  const tail = parseGroups(doubleColonParts[1] ?? '');
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...Array<string>(missing).fill('0'), ...tail];
}

/**
 * IPv6-safe client component for a rate-limit key. The pinned
 * `express-rate-limit@7.5.1` does not export the v8 `ipKeyGenerator` helper, so
 * collapse an IPv6 address to its /64 subnet and unwrap IPv4-mapped addresses.
 * This stops one client from rotating inside its own subnet to defeat the bucket.
 */
export function ipv6SafeKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  // Trim, lowercase and drop any `%zone` link-local scope suffix.
  const normalized = ip.trim().toLowerCase().replace(/%.*$/, '');
  // IPv4-mapped dotted form, e.g. `::ffff:1.2.3.4` => `1.2.3.4`.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized);
  if (mapped && mapped[1]) return mapped[1];
  // Plain IPv4 has no colon.
  if (!normalized.includes(':')) return normalized;
  const hextets = expandHextets(normalized);
  if (!hextets) {
    // Unparseable address: keep the full normalized string rather than
    // collapsing an ambiguous prefix into a shared bucket.
    return normalized;
  }
  return `${hextets.slice(0, 4).join(':')}::/64`;
}

function base(env: Env, limit: number): RateLimitRequestHandler {
  return rateLimit({
    windowMs: env.rateLimit.windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitedHandler,
    // All IP-keyed limiters share the IPv6-safe component so a client cannot
    // rotate its interface ID within one /64 to obtain fresh buckets.
    keyGenerator: (req) => ipv6SafeKey(req.ip),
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

/**
 * Per-actor limiter. Mount it AFTER `requireGameToken` so the key derives only
 * from the verified token hash (never from request fields) plus an IPv6-safe IP
 * component. Defaults to the strict answer budget; pass a larger limit for
 * lighter reads.
 */
export function actorRateLimit(
  env: Env,
  limit: number = env.rateLimit.answerMax,
): RateLimitRequestHandler {
  return rateLimit({
    windowMs: env.rateLimit.windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitedHandler,
    keyGenerator: (req, res) => {
      const ipKey = ipv6SafeKey(req.ip);
      const tokenHash =
        typeof res.locals.gameTokenHash === 'string' ? res.locals.gameTokenHash : '';
      return tokenHash ? `${ipKey}|${tokenHash}` : ipKey;
    },
  });
}

/**
 * Per-creator limiter. Mount it AFTER `requireCreator` so the key derives only
 * from the verified `creatorId` (never from request fields) plus an IPv6-safe IP
 * component. Defaults to the read budget; pass a larger limit for heavier writes.
 */
export function creatorRateLimit(
  env: Env,
  limit: number = env.rateLimit.readMax,
): RateLimitRequestHandler {
  return rateLimit({
    windowMs: env.rateLimit.windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: limitedHandler,
    keyGenerator: (req, res) => {
      const ipKey = ipv6SafeKey(req.ip);
      const creatorId = typeof res.locals.creatorId === 'string' ? res.locals.creatorId : '';
      return creatorId ? `${ipKey}|${creatorId}` : ipKey;
    },
  });
}

/** Per-staff admin console limiter (240/min default scaled by windowMs). */
export function adminRateLimit(env: Env): RateLimitRequestHandler {
  return creatorRateLimit(env, Math.max(240, env.rateLimit.readMax));
}

/** Strict IP-keyed limiter for anonymous/visitor playset reporting (20/min default). */
export function reportRateLimit(env: Env): RateLimitRequestHandler {
  return base(env, Math.min(20, env.rateLimit.sessionMax));
}

/** Per-creator limiter for image upload endpoint (30/min default). */
export function mediaUploadRateLimit(env: Env): RateLimitRequestHandler {
  return creatorRateLimit(env, Math.min(60, Math.max(30, env.rateLimit.sessionMax)));
}

/** Light telemetry limiter for daily visitor pings (120/min default). */
export function telemetryRateLimit(env: Env): RateLimitRequestHandler {
  return base(env, Math.max(120, env.rateLimit.max));
}
