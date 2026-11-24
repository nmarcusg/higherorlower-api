import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { createRequireStaff } from '../src/admin/auth';
import { ApiError } from '../src/middleware/error-handler';
import { assertFeatureEnabled, getPublicSettings, invalidateSettingsCache } from '../src/admin/flags';
import type { Env } from '../src/env';

const testEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 100, sessionMax: 20, answerMax: 100, readMax: 100 },
  logLevel: 'fatal',
  supabase: {},
  trustProxy: 0,
  providerKeys: {},
};

function runMiddleware(
  mw: (req: Request, res: Response, next: NextFunction) => Promise<void>,
  creatorId?: string,
) {
  const req = {} as Request;
  const res = { locals: creatorId ? { creatorId } : {} } as unknown as Response;
  let captured: unknown = 'NOT_CALLED';
  return mw(req, res, ((err?: unknown) => {
    captured = err;
  }) as NextFunction).then(() => ({ err: captured, res }));
}

describe('createRequireStaff', () => {
  it('rejects missing staff membership with 403 STAFF_REQUIRED', async () => {
    const prisma = {
      staffMember: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    const { err } = await runMiddleware(createRequireStaff(prisma, 'MODERATOR'), 'user-1');
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).statusCode).toBe(403);
    expect((err as ApiError).code).toBe('STAFF_REQUIRED');
  });

  it('immediately rejects revoked staff members', async () => {
    const prisma = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'user-1',
          role: 'ADMIN',
          email: 'admin@example.com',
          revokedAt: new Date(),
        }),
      },
    } as unknown as PrismaClient;

    const { err } = await runMiddleware(createRequireStaff(prisma, 'MODERATOR'), 'user-1');
    expect((err as ApiError).statusCode).toBe(403);
    expect((err as ApiError).code).toBe('STAFF_REQUIRED');
  });

  it('allows MODERATOR on moderator routes and rejects MODERATOR on ADMIN routes', async () => {
    const prisma = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'mod-1',
          role: 'MODERATOR',
          email: 'mod@example.com',
          revokedAt: null,
        }),
      },
    } as unknown as PrismaClient;

    const modResult = await runMiddleware(createRequireStaff(prisma, 'MODERATOR'), 'mod-1');
    expect(modResult.err).toBeUndefined();
    expect((modResult.res.locals as { staffRole?: string }).staffRole).toBe('MODERATOR');

    const adminResult = await runMiddleware(createRequireStaff(prisma, 'ADMIN'), 'mod-1');
    expect((adminResult.err as ApiError).statusCode).toBe(403);
    expect((adminResult.err as ApiError).code).toBe('ADMIN_REQUIRED');
  });

  it('allows active ADMIN on all staff routes', async () => {
    const prisma = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'admin-1',
          role: 'ADMIN',
          email: 'admin@example.com',
          revokedAt: null,
        }),
      },
    } as unknown as PrismaClient;

    const result = await runMiddleware(createRequireStaff(prisma, 'ADMIN'), 'admin-1');
    expect(result.err).toBeUndefined();
    expect((result.res.locals as { staffRole?: string }).staffRole).toBe('ADMIN');
  });
});

describe('feature flags & public settings', () => {
  it('defaults ads off and gameplay features on, and honors kill-switch overrides', async () => {
    invalidateSettingsCache();
    const prisma = {
      appSetting: {
        findMany: vi.fn().mockResolvedValue([
          { key: 'rooms.create.enabled', value: false },
          { key: 'ads.txt', value: 'google.com, pub-123, DIRECT, f08c47fec0942fa0' },
        ]),
      },
    } as unknown as PrismaClient;

    const pub = await getPublicSettings(prisma, testEnv);
    expect(pub.ads.enabled).toBe(false);
    expect(pub.ads.adsTxt).toContain('pub-123');
    expect(pub.features.roomsCreateEnabled).toBe(false);
    expect(pub.features.soloCreateEnabled).toBe(true);

    await expect(
      assertFeatureEnabled(prisma, testEnv, 'rooms.create.enabled', 'Rooms paused.'),
    ).rejects.toMatchObject({ statusCode: 503, code: 'FEATURE_DISABLED' });
  });
});
