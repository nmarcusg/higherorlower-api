import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import {
  globalRateLimit,
  ipv6SafeKey,
  sessionCreateRateLimit,
} from '../src/middleware/rate-limit';
import { loadEnv, type Env } from '../src/env';

describe('ipv6SafeKey', () => {
  it('returns a stable placeholder for a missing address', () => {
    expect(ipv6SafeKey(undefined)).toBe('unknown');
    expect(ipv6SafeKey('')).toBe('unknown');
  });

  it('passes a plain IPv4 address through unchanged', () => {
    expect(ipv6SafeKey('1.2.3.4')).toBe('1.2.3.4');
    expect(ipv6SafeKey(' 1.2.3.4 ')).toBe('1.2.3.4');
  });

  it('unwraps IPv4-mapped addresses to their IPv4 part', () => {
    expect(ipv6SafeKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(ipv6SafeKey('::FFFF:1.2.3.4')).toBe('1.2.3.4');
  });

  it('collapses a full IPv6 address to its /64 prefix', () => {
    expect(ipv6SafeKey('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe(
      '2001:0db8:85a3:0000::/64',
    );
  });

  it('expands a compressed IPv6 address honouring the "::" zero-run', () => {
    expect(ipv6SafeKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipv6SafeKey('2001:db8::2')).toBe('2001:db8:0:0::/64');
    expect(ipv6SafeKey('2001:db8:0:0:0:0:0:3')).toBe('2001:db8:0:0::/64');
  });

  it('maps one actor rotating its interface ID to the same /64', () => {
    expect(ipv6SafeKey('2001:db8::1')).toBe(ipv6SafeKey('2001:db8::2'));
    expect(ipv6SafeKey('2001:db8::2')).toBe(ipv6SafeKey('2001:db8:0:0:0:0:0:3'));
  });

  it('keeps distinct /64 subnets distinct', () => {
    expect(ipv6SafeKey('2001:db8:1::1')).toBe('2001:db8:1:0::/64');
    expect(ipv6SafeKey('2001:db8:2::1')).toBe('2001:db8:2:0::/64');
    expect(ipv6SafeKey('2001:db8:1::1')).not.toBe(ipv6SafeKey('2001:db8:2::1'));
  });

  it('keeps "::1" stable and treats IPv6 as case-insensitive', () => {
    expect(ipv6SafeKey('::1')).toBe('0:0:0:0::/64');
    expect(ipv6SafeKey('::1')).toBe(ipv6SafeKey('::1'));
    expect(ipv6SafeKey('2001:DB8::1')).toBe(ipv6SafeKey('2001:db8::1'));
  });

  it('strips a %zone scope suffix', () => {
    expect(ipv6SafeKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(ipv6SafeKey('FE80::1%ETH0')).toBe('fe80:0:0:0::/64');
  });

  it('falls back to the full normalized string when it is not eight hextets', () => {
    expect(ipv6SafeKey('2001:db8:1:2:3:4:5:6:7')).toBe('2001:db8:1:2:3:4:5:6:7');
    expect(ipv6SafeKey('2001:db8:::1')).toBe('2001:db8:::1');
  });
});

/**
 * The IP-keyed limiters must derive their key through {@link ipv6SafeKey} so a
 * client cannot rotate its IPv6 interface ID within one /64 to obtain fresh
 * buckets. These tests drive the middleware directly with fake Express
 * request/response objects; they fail against a limiter that keys on the raw
 * `req.ip`.
 */
type LimiterFactory = (env: Env) => ReturnType<typeof globalRateLimit>;

function envWithIpLimit(limit: number): Env {
  const env = loadEnv({ DATABASE_URL: 'postgres://unused' });
  return { ...env, rateLimit: { ...env.rateLimit, max: limit, sessionMax: limit } };
}

function fakeRequest(ip: string): Request {
  return {
    ip,
    headers: {},
    app: { get: () => false },
  } as unknown as Request;
}

function fakeResponse(): { res: Response; statusCode: () => number; body: () => unknown } {
  let statusCode = 200;
  let body: unknown;
  const res = {
    locals: {},
    headersSent: false,
    setHeader: () => res,
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
  };
  return { res: res as unknown as Response, statusCode: () => statusCode, body: () => body };
}

async function hit(mw: ReturnType<typeof globalRateLimit>, ip: string) {
  const { res, statusCode, body } = fakeResponse();
  const next = vi.fn();
  await mw(fakeRequest(ip), res, next as unknown as NextFunction);
  return { next, statusCode: statusCode(), body: body() };
}

describe('IP-keyed limiters collapse IPv6 to /64', () => {
  async function assertSharedBucketAcrossSlash64(create: LimiterFactory): Promise<void> {
    const mw = create(envWithIpLimit(1));

    const first = await hit(mw, '2001:db8::1');
    expect(first.next).toHaveBeenCalledTimes(1);
    expect(first.statusCode).toBe(200);

    // A different interface ID inside the same /64 must reuse the bucket.
    const second = await hit(mw, '2001:db8::2');
    expect(second.next).not.toHaveBeenCalled();
    expect(second.statusCode).toBe(429);
    expect(second.body).toMatchObject({ code: 'RATE_LIMITED' });

    // An address in a different /64 must not be limited by the shared bucket.
    const other = await hit(mw, '2001:db8:1::1');
    expect(other.next).toHaveBeenCalledTimes(1);
    expect(other.statusCode).toBe(200);
  }

  it('sessionCreateRateLimit shares one bucket per /64', async () => {
    await assertSharedBucketAcrossSlash64(sessionCreateRateLimit);
  });

  it('globalRateLimit shares one bucket per /64', async () => {
    await assertSharedBucketAcrossSlash64(globalRateLimit);
  });
});
