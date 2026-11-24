import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

const DEFAULT_PRIVACY_SALT = 'higher-or-lower-privacy-salt-v1';
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Compute a deterministic, non-reversible HMAC-SHA256 digest within a namespace. */
export function hashPrivacyKey(
  namespace: string,
  raw: string,
  salt: string = DEFAULT_PRIVACY_SALT,
): string {
  return createHmac('sha256', salt).update(`${namespace}:${raw}`).digest('hex');
}

/** Validate and extract an optional `X-Device-Id` header or body value. */
export function normalizeDeviceId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return DEVICE_ID_RE.test(trimmed) ? trimmed : undefined;
}

/** Extract a validated `X-Device-Id` header from an incoming HTTP request. */
export function extractDeviceIdHeader(req: Request): string | undefined {
  return normalizeDeviceId(req.header('x-device-id'));
}

/** Constant-time string comparison for webhook/callback tokens. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Normalize an epoch timestamp (ms) into UTC midnight Date (`@db.Date`). */
export function utcDayDate(now: number = Date.now()): Date {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
