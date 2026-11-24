import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { createRequireStaff, hasStaffRole, staffContextOf } from '../src/admin/auth';
import { applyCreatorRestriction } from '../src/admin/creators';
import { createAdminRouter } from '../src/admin/routes';
import { grantStaffMember, revokeStaffMember } from '../src/admin/system';
import { ApiError, errorHandler } from '../src/middleware/error-handler';
import { assertFeatureEnabled, getPublicSettings, invalidateSettingsCache } from '../src/admin/flags';
import type { GameRuntime } from '../src/games/runtime';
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
  creator?: Record<string, unknown>,
) {
  const req = {} as Request;
  const res = {
    locals: {
      ...(creatorId ? { creatorId } : {}),
      ...(creator ? { creator } : {}),
    },
  } as unknown as Response;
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

  it('allows MODERATOR on moderator routes and rejects MODERATOR on ADMIN and SUPERADMIN routes', async () => {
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

    const superResult = await runMiddleware(createRequireStaff(prisma, 'SUPERADMIN'), 'mod-1');
    expect((superResult.err as ApiError).statusCode).toBe(403);
    expect((superResult.err as ApiError).code).toBe('SUPERADMIN_REQUIRED');
  });

  it('allows active ADMIN on MODERATOR and ADMIN routes and rejects ADMIN on SUPERADMIN routes', async () => {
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

    const modGate = await runMiddleware(createRequireStaff(prisma, 'MODERATOR'), 'admin-1');
    expect(modGate.err).toBeUndefined();

    const adminGate = await runMiddleware(createRequireStaff(prisma, 'ADMIN'), 'admin-1');
    expect(adminGate.err).toBeUndefined();
    expect((adminGate.res.locals as { staffRole?: string }).staffRole).toBe('ADMIN');

    const superGate = await runMiddleware(createRequireStaff(prisma, 'SUPERADMIN'), 'admin-1');
    expect((superGate.err as ApiError).statusCode).toBe(403);
    expect((superGate.err as ApiError).code).toBe('SUPERADMIN_REQUIRED');
  });

  it('allows active SUPERADMIN on all staff route tiers and populates staffContextOf', async () => {
    const prisma = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'super-1',
          role: 'SUPERADMIN',
          email: 'super@example.com',
          revokedAt: null,
        }),
      },
    } as unknown as PrismaClient;

    expect(hasStaffRole('MODERATOR', 'MODERATOR')).toBe(true);
    expect(hasStaffRole('MODERATOR', 'ADMIN')).toBe(false);
    expect(hasStaffRole('ADMIN', 'ADMIN')).toBe(true);
    expect(hasStaffRole('ADMIN', 'SUPERADMIN')).toBe(false);
    expect(hasStaffRole('SUPERADMIN', 'ADMIN')).toBe(true);
    expect(hasStaffRole('SUPERADMIN', 'SUPERADMIN')).toBe(true);

    const modGate = await runMiddleware(createRequireStaff(prisma, 'MODERATOR'), 'super-1');
    const adminGate = await runMiddleware(createRequireStaff(prisma, 'ADMIN'), 'super-1');
    const superGate = await runMiddleware(createRequireStaff(prisma, 'SUPERADMIN'), 'super-1');
    expect(modGate.err).toBeUndefined();
    expect(adminGate.err).toBeUndefined();
    expect(superGate.err).toBeUndefined();
    expect(staffContextOf(superGate.res as unknown as { locals: Record<string, unknown> })).toEqual({
      actorUserId: 'super-1',
      actorRole: 'SUPERADMIN',
    });
  });
});

describe('3-tier privilege boundaries & last-superadmin protection', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    invalidateSettingsCache();
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it('allows ADMIN and SUPERADMIN to apply SUSPENDED restriction, rejecting MODERATOR', async () => {
    await expect(
      applyCreatorRestriction({} as PrismaClient, {
        userId: 'creator-1',
        type: 'SUSPENDED',
        reason: 'Abuse',
        actorUserId: 'mod-1',
        actorRole: 'MODERATOR',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'ADMIN_REQUIRED' });

    const txMock = {
      creatorRestriction: {
        create: vi.fn().mockResolvedValue({
          id: 'r-1',
          type: 'SUSPENDED',
          reason: 'Abuse',
          createdAt: new Date('2026-11-24T00:00:00Z'),
          expiresAt: null,
        }),
      },
      playset: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
    };
    const prisma = {
      creatorProfile: { findUnique: vi.fn().mockResolvedValue({ userId: 'creator-1' }) },
      $transaction: vi.fn((fn: (tx: typeof txMock) => unknown) => Promise.resolve(fn(txMock))),
    } as unknown as PrismaClient;

    const adminSuspend = await applyCreatorRestriction(prisma, {
      userId: 'creator-1',
      type: 'SUSPENDED',
      reason: 'Support suspension',
      actorUserId: 'admin-1',
      actorRole: 'ADMIN',
    });
    expect(adminSuspend.type).toBe('SUSPENDED');

    const superSuspend = await applyCreatorRestriction(prisma, {
      userId: 'creator-1',
      type: 'SUSPENDED',
      reason: 'Executive suspension',
      actorUserId: 'super-1',
      actorRole: 'SUPERADMIN',
    });
    expect(superSuspend.type).toBe('SUSPENDED');
  });

  it('protects the last remaining active SUPERADMIN from both revocation and demotion', async () => {
    const prismaRevoke = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'super-1',
          role: 'SUPERADMIN',
          revokedAt: null,
        }),
        count: vi.fn().mockResolvedValue(1),
      },
    } as unknown as PrismaClient;

    await expect(
      revokeStaffMember(prismaRevoke, {
        userId: 'super-1',
        actorUserId: 'super-1',
        actorRole: 'SUPERADMIN',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'LAST_SUPERADMIN_PROTECTED' });

    const txDemote = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'super-1',
          role: 'SUPERADMIN',
          revokedAt: null,
        }),
        count: vi.fn().mockResolvedValue(1),
      },
    };
    const prismaDemote = {
      $transaction: vi.fn((fn: (tx: typeof txDemote) => unknown) => Promise.resolve(fn(txDemote))),
    } as unknown as PrismaClient;

    await expect(
      grantStaffMember(prismaDemote, {
        userId: 'super-1',
        role: 'ADMIN',
        actorUserId: 'super-1',
        actorRole: 'SUPERADMIN',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'LAST_SUPERADMIN_PROTECTED' });
  });

  it('enforces SUPERADMIN on stripped routes and separates maintenance.banner vs sensitive settings', async () => {
    const appSettingsRows = new Map<string, unknown>();
    const txObj = {
      appSetting: {
        upsert: vi.fn(async ({ where, create }: { where: { key: string }; create: { value: unknown } }) => {
          appSettingsRows.set(where.key, create.value);
          return { key: where.key, value: create.value };
        }),
      },
      adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
    };
    const prisma = {
      staffMember: {
        findUnique: vi.fn(async ({ where }: { where: { userId: string } }) => {
          if (where.userId === 'admin-1') {
            return { userId: 'admin-1', role: 'ADMIN', email: 'a@x.com', revokedAt: null };
          }
          if (where.userId === 'super-1') {
            return { userId: 'super-1', role: 'SUPERADMIN', email: 's@x.com', revokedAt: null };
          }
          return null;
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      appSetting: {
        findMany: vi.fn(async () =>
          Array.from(appSettingsRows.entries()).map(([key, value]) => ({ key, value })),
        ),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'creator-1',
          tier: 'FREE',
          maxPlaysets: 3,
          maxItemsPerSet: 50,
          proUnlockedAt: null,
        }),
        update: vi.fn().mockResolvedValue({
          userId: 'creator-1',
          tier: 'PRO',
          maxPlaysets: 25,
          maxItemsPerSet: 200,
          proUnlockedAt: new Date(),
        }),
      },
      payment: { create: vi.fn().mockResolvedValue({}) },
      adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn(async (fn: (tx: typeof txObj & typeof prisma) => unknown) =>
        fn({ ...prisma, ...txObj } as unknown as typeof txObj & typeof prisma),
      ),
    } as unknown as PrismaClient;

    const app = express();
    app.use(
      '/api/v1/admin',
      createAdminRouter({
        prisma,
        env: testEnv,
        runtime: { size: () => 0 } as unknown as GameRuntime,
        verifyCreator: async (jwt) => {
          if (jwt === 'aaa.bbb.admin') return { id: 'admin-1' };
          if (jwt === 'aaa.bbb.super') return { id: 'super-1' };
          throw new Error('unauthorized');
        },
      }),
    );
    app.use(errorHandler);

    const server = createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api/v1/admin`;

    const call = (path: string, jwt: string, method = 'GET', body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${jwt}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

    // ADMIN blocked on stripped routes
    expect((await call('/staff', 'aaa.bbb.admin')).status).toBe(403);
    expect(((await (await call('/system', 'aaa.bbb.admin')).json()) as { code: string }).code).toBe(
      'SUPERADMIN_REQUIRED',
    );
    expect(
      (
        await call('/creators/creator-1/pro', 'aaa.bbb.admin', 'POST', {
          action: 'GRANT',
          reason: 'Should fail for admin',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('/creators/creator-1/caps', 'aaa.bbb.admin', 'POST', {
          maxPlaysets: 10,
          maxItemsPerSet: 100,
          reason: 'Should fail for admin',
        })
      ).status,
    ).toBe(403);

    // ADMIN can update maintenance.banner ONLY, blocked on ads/payments/kill-switches
    const bannerOk = await call('/settings', 'aaa.bbb.admin', 'PATCH', {
      updates: { 'maintenance.banner': 'Planned maintenance' },
      reason: 'Notice update',
    });
    expect(bannerOk.status).toBe(200);

    const adsBlocked = await call('/settings', 'aaa.bbb.admin', 'PATCH', {
      updates: { 'ads.enabled': true },
      reason: 'Should fail for admin',
    });
    expect(adsBlocked.status).toBe(403);
    expect(((await adsBlocked.json()) as { code: string }).code).toBe('SUPERADMIN_REQUIRED');

    const killBlocked = await call('/settings', 'aaa.bbb.admin', 'PATCH', {
      updates: { 'maintenance.banner': 'Ok', 'rooms.create.enabled': false },
    });
    expect(killBlocked.status).toBe(403);

    // SUPERADMIN succeeds on stripped endpoints
    expect((await call('/staff', 'aaa.bbb.super')).status).toBe(200);
    expect(
      (
        await call('/creators/creator-1/pro', 'aaa.bbb.super', 'POST', {
          action: 'GRANT',
          reason: 'Executive promo',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call('/settings', 'aaa.bbb.super', 'PATCH', {
          updates: { 'ads.enabled': true },
          reason: 'Enable ads on custom domain',
        })
      ).status,
    ).toBe(200);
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

describe('email staff invites & verified auto-claim', () => {
  it('auto-claims a pending email invite on verified Google login and audits it', async () => {
    const inviteRow = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'alice@example.com',
      role: 'ADMIN' as const,
      provider: 'google',
      invitedBy: 'super-1',
      reason: 'Trusted ops',
      createdAt: new Date('2026-11-24T10:00:00Z'),
      claimedAt: null,
      claimedById: null,
      revokedAt: null,
    };
    const updateManyInvite = vi.fn().mockResolvedValue({ count: 1 });
    const upsertStaff = vi.fn().mockResolvedValue({
      userId: 'user-alice',
      role: 'ADMIN',
      email: 'alice@example.com',
      displayName: 'Alice',
      username: null,
      authProvider: 'google',
      revokedAt: null,
    });
    const auditCreate = vi.fn().mockResolvedValue({});

    const prisma = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue(null),
        update: vi.fn().mockResolvedValue({}),
      },
      staffInvite: {
        findFirst: vi.fn().mockResolvedValue(inviteRow),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          staffInvite: { updateMany: updateManyInvite },
          staffMember: { upsert: upsertStaff },
          adminAuditLog: { create: auditCreate },
        }),
      ),
    } as unknown as PrismaClient;

    const { err, res } = await runMiddleware(createRequireStaff(prisma, 'ADMIN'), 'user-alice', {
      id: 'user-alice',
      email: 'Alice@Example.com',
      emailVerified: true,
      displayName: 'Alice',
      username: null,
      authProvider: 'google',
      authProviders: ['google'],
    });

    expect(err).toBeUndefined();
    expect((res.locals as { staffRole?: string }).staffRole).toBe('ADMIN');
    expect(updateManyInvite).toHaveBeenCalledTimes(1);
    expect(upsertStaff).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'STAFF_INVITE_CLAIMED',
          targetId: 'user-alice',
        }),
      }),
    );
  });

  it('rejects invite auto-claim when email is unverified or provider mismatches', async () => {
    const inviteRow = {
      id: '22222222-2222-4222-8222-222222222222',
      email: 'alice@example.com',
      role: 'MODERATOR' as const,
      provider: 'google',
      invitedBy: 'super-1',
      reason: null,
      createdAt: new Date('2026-11-24T10:00:00Z'),
      claimedAt: null,
      claimedById: null,
      revokedAt: null,
    };
    const txSpy = vi.fn();
    const prisma = {
      staffMember: { findUnique: vi.fn().mockResolvedValue(null) },
      staffInvite: { findFirst: vi.fn().mockResolvedValue(inviteRow) },
      $transaction: txSpy,
    } as unknown as PrismaClient;

    const unverified = await runMiddleware(
      createRequireStaff(prisma, 'MODERATOR'),
      'user-alice',
      {
        id: 'user-alice',
        email: 'alice@example.com',
        emailVerified: false,
        authProvider: 'google',
        authProviders: ['google'],
      },
    );
    expect((unverified.err as ApiError).statusCode).toBe(403);
    expect((unverified.err as ApiError).code).toBe('STAFF_REQUIRED');

    const wrongProvider = await runMiddleware(
      createRequireStaff(prisma, 'MODERATOR'),
      'user-alice',
      {
        id: 'user-alice',
        email: 'alice@example.com',
        emailVerified: true,
        authProvider: 'discord',
        authProviders: ['discord'],
      },
    );
    expect((wrongProvider.err as ApiError).statusCode).toBe(403);
    expect((wrongProvider.err as ApiError).code).toBe('STAFF_REQUIRED');
    expect(txSpy).not.toHaveBeenCalled();
  });

  it('creates PENDING_INVITE for unknown emails and grants ACTIVE when email matches a CreatorProfile', async () => {
    const prismaPending = {
      creatorProfile: { findMany: vi.fn().mockResolvedValue([]) },
      staffMember: { findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          staffInvite: {
            upsert: vi.fn().mockResolvedValue({
              id: 'inv-1',
              email: 'newmod@example.com',
              role: 'MODERATOR',
              provider: 'discord',
              invitedBy: 'super-1',
              reason: 'New mod',
              createdAt: new Date('2026-11-24T12:00:00Z'),
            }),
          },
          adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
        }),
      ),
    } as unknown as PrismaClient;

    const pendingRes = await grantStaffMember(prismaPending, {
      email: 'NewMod@Example.com',
      role: 'MODERATOR',
      provider: 'discord',
      reason: 'New mod',
      actorUserId: 'super-1',
      actorRole: 'SUPERADMIN',
    });
    expect(pendingRes.status).toBe('PENDING_INVITE');
    if (pendingRes.status === 'PENDING_INVITE') {
      expect(pendingRes.invite.email).toBe('newmod@example.com');
      expect(pendingRes.invite.provider).toBe('discord');
    }

    const prismaActive = {
      creatorProfile: {
        findMany: vi.fn().mockResolvedValue([{ userId: 'existing-u1' }]),
        findUnique: vi.fn().mockResolvedValue({
          email: 'bob@example.com',
          displayName: 'BobDisc',
          handle: 'bob-disc',
          authProvider: 'discord',
        }),
      },
      staffMember: { findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          staffMember: {
            findUnique: vi.fn().mockResolvedValue(null),
            upsert: vi.fn().mockResolvedValue({
              userId: 'existing-u1',
              role: 'ADMIN',
              email: 'bob@example.com',
              displayName: 'BobDisc',
              username: 'bob-disc',
              authProvider: 'discord',
            }),
          },
          staffInvite: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
        }),
      ),
    } as unknown as PrismaClient;

    const activeRes = await grantStaffMember(prismaActive, {
      email: 'bob@example.com',
      role: 'ADMIN',
      actorUserId: 'super-1',
      actorRole: 'SUPERADMIN',
    });
    expect(activeRes.status).toBe('ACTIVE');
    if (activeRes.status === 'ACTIVE') {
      expect(activeRes.userId).toBe('existing-u1');
      expect(activeRes.authProvider).toBe('discord');
    }
  });
});
