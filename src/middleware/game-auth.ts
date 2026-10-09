import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ApiError } from './error-handler';

/** Opaque game tokens are 32 random bytes rendered as 64 lowercase hex chars. */
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

/** Store only the SHA-256 hash of a token. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Constant-time comparison of two hex-encoded SHA-256 digests. */
export function hashesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Extract a well-formed bearer token, or undefined. */
export function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+([A-Za-z0-9]+)$/i.exec(header.trim());
  if (!match) return undefined;
  const token = match[1] ?? '';
  return TOKEN_PATTERN.test(token) ? token : undefined;
}

/**
 * Require a syntactically valid bearer game token. The raw token and its hash
 * are placed on `res.locals` for the route to compare against stored hashes.
 */
export function requireGameToken(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req.header('authorization'));
  if (!token) {
    next(ApiError.unauthorized('A valid game token is required.'));
    return;
  }
  res.locals.gameToken = token;
  res.locals.gameTokenHash = hashToken(token);
  next();
}
