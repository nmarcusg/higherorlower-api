import express, { Router } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import type { GameRuntime } from '../games/runtime';
import type { RoomRuntime } from '../rooms/runtime';
import { createRequireCreator, type CreatorVerifier } from '../middleware/creator-auth';
import { ApiError } from '../middleware/error-handler';
import { adminRateLimit } from '../middleware/rate-limit';
import { createRequireStaff, hasStaffRole, staffContextOf } from './auth';
import { getAdminDashboard } from './dashboard';
import {
  blockAndStripMedia,
  listModerationQueue,
  moderatePlayset,
  resolveReport,
} from './moderation';
import { getAdminPlaysetDetail, listAdminPlaysets } from './playsets';
import {
  adminSetCreatorCaps,
  adminSetCreatorPro,
  applyCreatorRestriction,
  getAdminCreatorDetail,
  liftCreatorRestriction,
  listAdminCreators,
  listMultiAccountClusters,
} from './creators';
import { linkUnmatchedPayment, listAdminPayments } from './payments';
import { getSettings, SETTING_KEYS, updateSettings, type SettingKey } from './flags';
import {
  adminForceEndRoomAction,
  adminKickParticipantAction,
  getAdminLiveOverview,
  lookupSession,
} from './live';
import {
  getAdminCatalogHealth,
  getAdminCatalogImageSyncStatus,
  setAdminCatalogAccess,
  startAdminCatalogImageSync,
} from './catalog';
import {
  getAdminSystemOverview,
  grantStaffMember,
  listAuditLogs,
  listStaffMembers,
  revokeStaffInvite,
  revokeStaffMember,
  runAdminCleanup,
  runAdminRollup,
} from './system';

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const paginationQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

const reasonSchema = z.string().trim().min(3).max(400);
const ADMIN_ALLOWED_SETTING_KEYS = new Set<SettingKey>(['maintenance.banner']);

export interface AdminRouterDeps {
  prisma: PrismaClient;
  env: Env;
  runtime: GameRuntime;
  roomRuntime?: RoomRuntime;
  verifyCreator?: CreatorVerifier;
}

export function createAdminRouter({
  prisma,
  env,
  runtime,
  roomRuntime,
  verifyCreator,
}: AdminRouterDeps): Router {
  const router = Router();
  const requireMod = createRequireStaff(prisma, 'MODERATOR');
  const requireAdmin = createRequireStaff(prisma, 'ADMIN');
  const requireSuperAdmin = createRequireStaff(prisma, 'SUPERADMIN');

  router.use(createRequireCreator(env, { verify: verifyCreator, prisma, syncProfile: false }));
  router.use(requireMod);
  router.use(express.json({ limit: '64kb' }));
  router.use(adminRateLimit(env));

  router.get('/me', (_req, res) => {
    const creator = (res.locals.creator ?? {}) as {
      email?: string | null;
      displayName?: string | null;
      username?: string | null;
      authProvider?: string | null;
    };
    res.json({
      userId: res.locals.creatorId,
      role: res.locals.staffRole,
      email: (res.locals.staffEmail as string | null | undefined) ?? creator.email ?? null,
      displayName: creator.displayName ?? null,
      username: (res.locals.staffUsername as string | null | undefined) ?? creator.username ?? null,
      authProvider:
        (res.locals.staffProvider as string | null | undefined) ?? creator.authProvider ?? null,
    });
  });

  // 1. Dashboard & Audience
  router.get('/dashboard', async (req, res, next) => {
    try {
      const days = req.query.days === '30' ? 30 : 7;
      res.json(await getAdminDashboard(prisma, env, { runtime, roomRuntime }, days));
    } catch (err) {
      next(err);
    }
  });

  // 2. Moderation
  router.get('/moderation/queue', async (req, res, next) => {
    try {
      const q = paginationQuery
        .extend({ tab: z.enum(['recent', 'reports', 'flagged']).default('recent') })
        .parse(req.query);
      res.json(await listModerationQueue(prisma, q));
    } catch (err) {
      next(err);
    }
  });

  router.post('/moderation/playsets/:id', async (req, res, next) => {
    try {
      const { id } = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
      const body = z
        .object({
          action: z.enum(['APPROVE', 'HIDE', 'REMOVE', 'RESTORE']),
          reason: reasonSchema,
          resolveOpenReports: z.boolean().optional(),
          allowStaleOverride: z.boolean().optional(),
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await moderatePlayset(prisma, {
          playsetId: id,
          action: body.action,
          reason: body.reason,
          resolveOpenReports: body.resolveOpenReports,
          allowStaleOverride: body.allowStaleOverride,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/moderation/reports/:reportId', async (req, res, next) => {
    try {
      const { reportId } = z.object({ reportId: z.string().uuid() }).parse(req.params);
      const body = z
        .object({
          status: z.enum(['RESOLVED', 'DISMISSED']),
          note: reasonSchema,
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await resolveReport(prisma, {
          reportId,
          status: body.status,
          note: body.note,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/moderation/media/:mediaId/block', async (req, res, next) => {
    try {
      const { mediaId } = z.object({ mediaId: z.string().uuid() }).parse(req.params);
      const body = z.object({ reason: reasonSchema }).strict().parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await blockAndStripMedia(prisma, env, {
          mediaId,
          reason: body.reason,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // 3. Playsets Inspector
  router.get('/playsets', async (req, res, next) => {
    try {
      const q = paginationQuery
        .extend({
          q: z.preprocess(emptyToUndefined, z.string().trim().max(100).optional()),
          kind: z.enum(['all', 'system', 'custom']).default('all'),
          status: z.preprocess(emptyToUndefined, z.enum(['DRAFT', 'PUBLISHED', 'ARCHIVED']).optional()),
          visibility: z.preprocess(emptyToUndefined, z.enum(['PUBLIC', 'UNLISTED', 'PRIVATE']).optional()),
          moderationState: z.preprocess(
            emptyToUndefined,
            z.enum(['UNREVIEWED', 'APPROVED', 'HIDDEN', 'REMOVED']).optional(),
          ),
          sortBy: z.preprocess(
            emptyToUndefined,
            z
              .enum([
                'title',
                'status',
                'visibility',
                'moderationState',
                'items',
                'reports',
                'plays',
                'updatedAt',
              ])
              .optional(),
          ),
          sortDir: z.preprocess(emptyToUndefined, z.enum(['asc', 'desc']).optional()),
        })
        .parse(req.query);
      res.json(await listAdminPlaysets(prisma, q));
    } catch (err) {
      next(err);
    }
  });

  router.get('/playsets/:id', async (req, res, next) => {
    try {
      const { id } = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
      res.json(await getAdminPlaysetDetail(prisma, id));
    } catch (err) {
      next(err);
    }
  });

  // 4. Creators & Anti-Alt
  router.get('/creators', async (req, res, next) => {
    try {
      const q = paginationQuery
        .extend({
          q: z.preprocess(emptyToUndefined, z.string().trim().max(100).optional()),
          tier: z.preprocess(emptyToUndefined, z.enum(['FREE', 'PRO']).optional()),
        })
        .parse(req.query);
      res.json(await listAdminCreators(prisma, q));
    } catch (err) {
      next(err);
    }
  });

  router.get('/creators/clusters', async (_req, res, next) => {
    try {
      res.json(await listMultiAccountClusters(prisma));
    } catch (err) {
      next(err);
    }
  });

  router.get('/creators/:userId', async (req, res, next) => {
    try {
      const { userId } = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
      res.json(await getAdminCreatorDetail(prisma, userId));
    } catch (err) {
      next(err);
    }
  });

  router.post('/creators/:userId/pro', requireSuperAdmin, async (req, res, next) => {
    try {
      const { userId } = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
      const body = z
        .object({
          action: z.enum(['GRANT', 'REVOKE']),
          reason: reasonSchema,
          maxPlaysets: z.number().int().min(1).max(500).optional(),
          maxItemsPerSet: z.number().int().min(5).max(500).optional(),
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(await adminSetCreatorPro(prisma, { userId, ...body, actorUserId, actorRole }));
    } catch (err) {
      next(err);
    }
  });

  router.post('/creators/:userId/caps', requireSuperAdmin, async (req, res, next) => {
    try {
      const { userId } = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
      const body = z
        .object({
          maxPlaysets: z.number().int().min(1).max(500),
          maxItemsPerSet: z.number().int().min(5).max(500),
          reason: reasonSchema,
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(await adminSetCreatorCaps(prisma, { userId, ...body, actorUserId, actorRole }));
    } catch (err) {
      next(err);
    }
  });

  router.post('/creators/:userId/restrictions', async (req, res, next) => {
    try {
      const { userId } = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
      const body = z
        .object({
          type: z.enum(['PUBLISH_BAN', 'SUSPENDED']),
          reason: reasonSchema,
          expiresAt: z.string().datetime().nullable().optional(),
          unpublishAllPublic: z.boolean().optional(),
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.status(201).json(
        await applyCreatorRestriction(prisma, {
          userId,
          type: body.type,
          reason: body.reason,
          expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
          unpublishAllPublic: body.unpublishAllPublic,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.delete('/creators/:userId/restrictions/:restrictionId', async (req, res, next) => {
    try {
      const { userId, restrictionId } = z
        .object({ userId: z.string().min(1).max(128), restrictionId: z.string().uuid() })
        .parse(req.params);
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim().length >= 3
          ? req.body.reason.trim()
          : 'Restriction lifted by staff';
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await liftCreatorRestriction(prisma, {
          userId,
          restrictionId,
          reason,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // 5. Payments & Platform Settings (Admin: payments + maintenance.banner; Superadmin: pricing, ads, kill-switches)
  router.get('/payments', requireAdmin, async (req, res, next) => {
    try {
      const q = paginationQuery
        .extend({
          status: z.preprocess(
            emptyToUndefined,
            z.enum(['PENDING', 'COMPLETED', 'UNMATCHED', 'FAILED', 'REFUNDED']).optional(),
          ),
          provider: z.preprocess(
            emptyToUndefined,
            z.enum(['XENDIT', 'KOFI', 'ADMIN_GRANT']).optional(),
          ),
        })
        .parse(req.query);
      res.json(await listAdminPayments(prisma, q));
    } catch (err) {
      next(err);
    }
  });

  router.post('/payments/:id/link', requireAdmin, async (req, res, next) => {
    try {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const body = z
        .object({
          userId: z.string().min(1).max(128),
          reason: reasonSchema,
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await linkUnmatchedPayment(prisma, {
          paymentId: id,
          userId: body.userId,
          reason: body.reason,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.get('/settings', requireAdmin, async (_req, res, next) => {
    try {
      res.json(await getSettings(prisma, env));
    } catch (err) {
      next(err);
    }
  });

  router.patch('/settings', requireAdmin, async (req, res, next) => {
    try {
      const body = z
        .object({
          reason: z.string().trim().max(400).optional(),
          updates: z
            .partialRecord(
              z.enum(SETTING_KEYS as unknown as [SettingKey, ...SettingKey[]]),
              z.union([z.boolean(), z.number().finite(), z.string().max(20_000)]),
            )
            .refine((obj) => Object.keys(obj).length > 0, 'Provide at least one setting update.'),
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      const keys = Object.keys(body.updates) as SettingKey[];
      const requiresSuperAdmin = keys.some((key) => !ADMIN_ALLOWED_SETTING_KEYS.has(key));
      if (requiresSuperAdmin && !hasStaffRole(actorRole, 'SUPERADMIN')) {
        throw new ApiError(
          403,
          'SUPERADMIN_REQUIRED',
          'Superadmin role is required to modify payment, ad, or feature kill-switch settings.',
        );
      }
      res.json(
        await updateSettings(prisma, env, body.updates, {
          actorUserId,
          actorRole,
          reason: body.reason,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // 6. Live Ops
  router.get('/live', async (_req, res, next) => {
    try {
      res.json(await getAdminLiveOverview(prisma, env, { runtime, roomRuntime }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/sessions/lookup', async (req, res, next) => {
    try {
      const { q } = z.object({ q: z.string().trim().min(1).max(64) }).parse(req.query);
      res.json(await lookupSession(prisma, q));
    } catch (err) {
      next(err);
    }
  });

  router.post('/rooms/:id/force-end', async (req, res, next) => {
    try {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const body = z.object({ reason: reasonSchema }).strict().parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await adminForceEndRoomAction(prisma, roomRuntime, {
          sessionId: id,
          reason: body.reason,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post('/rooms/:id/kick', async (req, res, next) => {
    try {
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const body = z
        .object({ actorId: z.string().uuid(), reason: reasonSchema })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await adminKickParticipantAction(prisma, roomRuntime, {
          sessionId: id,
          actorId: body.actorId,
          reason: body.reason,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // 7. Catalog Health
  router.get('/catalog', async (_req, res, next) => {
    try {
      res.json(await getAdminCatalogHealth(prisma, env));
    } catch (err) {
      next(err);
    }
  });

  router.get('/catalog/sync-images', (_req, res) => {
    res.json(getAdminCatalogImageSyncStatus());
  });

  router.post('/catalog/sync-images', requireAdmin, (req, res, next) => {
    try {
      const { actorUserId, actorRole } = staffContextOf(res);
      const status = startAdminCatalogImageSync(prisma, env, { actorUserId, actorRole });
      res.status(202).json(status);
    } catch (err) {
      next(err);
    }
  });

  router.post('/catalog/:categoryId/access', requireAdmin, async (req, res, next) => {
    try {
      const { categoryId } = z.object({ categoryId: z.string().min(1).max(64) }).parse(req.params);
      const body = z
        .object({
          action: z.enum(['HIDE', 'RESTORE']),
          allowStaleOverride: z.boolean().optional(),
          reason: reasonSchema,
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(
        await setAdminCatalogAccess(prisma, {
          categoryId,
          action: body.action,
          allowStaleOverride: body.allowStaleOverride,
          reason: body.reason,
          actorUserId,
          actorRole,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  // 8. System, Rollup, Cleanup & Staff (Superadmin only)
  router.get('/system', requireSuperAdmin, async (_req, res, next) => {
    try {
      res.json(await getAdminSystemOverview(prisma, env));
    } catch (err) {
      next(err);
    }
  });

  router.post('/system/rollup', requireSuperAdmin, async (_req, res, next) => {
    try {
      const actor = staffContextOf(res);
      res.json(await runAdminRollup(prisma, actor));
    } catch (err) {
      next(err);
    }
  });

  router.post('/system/cleanup', requireSuperAdmin, async (req, res, next) => {
    try {
      const body = z
        .object({
          days: z.coerce.number().int().min(1).max(3650).default(30),
          apply: z.boolean().default(false),
        })
        .strict()
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(await runAdminCleanup(prisma, { ...body, actorUserId, actorRole }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/staff', requireSuperAdmin, async (_req, res, next) => {
    try {
      res.json(await listStaffMembers(prisma));
    } catch (err) {
      next(err);
    }
  });

  router.post('/staff', requireSuperAdmin, async (req, res, next) => {
    try {
      const body = z
        .object({
          userId: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(128).optional()),
          role: z.enum(['MODERATOR', 'ADMIN', 'SUPERADMIN']),
          email: z.preprocess(emptyToUndefined, z.string().trim().email().max(254).optional()),
          provider: z.preprocess(emptyToUndefined, z.enum(['google', 'discord']).optional()),
          reason: z.preprocess(emptyToUndefined, z.string().trim().max(400).optional()),
        })
        .strict()
        .refine((v) => Boolean(v.userId || v.email), {
          message: 'Provide either an email address or a Supabase user ID.',
        })
        .parse(req.body);
      const { actorUserId, actorRole } = staffContextOf(res);
      res.status(201).json(await grantStaffMember(prisma, { ...body, actorUserId, actorRole }));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/staff/invites/:inviteId', requireSuperAdmin, async (req, res, next) => {
    try {
      const { inviteId } = z.object({ inviteId: z.string().uuid() }).parse(req.params);
      const reason =
        typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 400) : undefined;
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(await revokeStaffInvite(prisma, { inviteId, reason, actorUserId, actorRole }));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/staff/:userId', requireSuperAdmin, async (req, res, next) => {
    try {
      const { userId } = z.object({ userId: z.string().min(1).max(128) }).parse(req.params);
      const reason =
        typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 400) : undefined;
      const { actorUserId, actorRole } = staffContextOf(res);
      res.json(await revokeStaffMember(prisma, { userId, reason, actorUserId, actorRole }));
    } catch (err) {
      next(err);
    }
  });

  // 9. Audit Log
  router.get('/audit', async (req, res, next) => {
    try {
      const q = paginationQuery
        .extend({
          action: z.preprocess(emptyToUndefined, z.string().trim().max(64).optional()),
          targetType: z.preprocess(emptyToUndefined, z.string().trim().max(64).optional()),
          actorUserId: z.preprocess(emptyToUndefined, z.string().trim().max(128).optional()),
        })
        .parse(req.query);
      res.json(await listAuditLogs(prisma, q));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
