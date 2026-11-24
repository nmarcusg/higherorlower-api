import express, { Router } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { createRequireCreator, type CreatorVerifier } from '../middleware/creator-auth';
import { creatorRateLimit, mediaUploadRateLimit } from '../middleware/rate-limit';
import { MAX_MEDIA_UPLOAD_BYTES, uploadCreatorImage } from './media';
import { countActivePlaysetSlots, findLinkedFreeUserIds } from './service';
import { createKofiIntent, createXenditInvoiceUpgrade } from '../payments/service';

const updateProfileSchema = z
  .object({
    displayName: z.string().trim().min(2).max(40).optional(),
    handle: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9_-]{2,29}$/, 'Handle must be 3-30 lowercase alphanumeric, _ or - characters.')
      .optional(),
  })
  .strict();

const readNotificationsSchema = z
  .object({
    ids: z.array(z.string().uuid()).max(50).optional(),
  })
  .strict();

function creatorIdOf(res: { locals: Record<string, unknown> }): string {
  const id = res.locals.creatorId;
  if (typeof id !== 'string' || !id) {
    throw ApiError.unauthorized('A creator session is required.');
  }
  return id;
}

export function createCreatorMediaRouter({
  prisma,
  env,
  verifyCreator,
}: {
  prisma: PrismaClient;
  env: Env;
  verifyCreator?: CreatorVerifier;
}): Router {
  const router = Router();
  router.use(createRequireCreator(env, { verify: verifyCreator, prisma }));
  router.use(mediaUploadRateLimit(env));
  router.use(express.raw({ type: () => true, limit: MAX_MEDIA_UPLOAD_BYTES + 16_384 }));

  router.post('/images', async (req, res, next) => {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const uploaded = await uploadCreatorImage(prisma, env, creatorIdOf(res), raw);
      res.status(201).json(uploaded);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

export function createCreatorProfileRouter({
  prisma,
  env,
  verifyCreator,
}: {
  prisma: PrismaClient;
  env: Env;
  verifyCreator?: CreatorVerifier;
}): Router {
  const router = Router();
  router.use(createRequireCreator(env, { verify: verifyCreator, prisma }));
  router.use(creatorRateLimit(env));

  router.get('/profile', async (req, res, next) => {
    try {
      const userId = creatorIdOf(res);
      const profile = await prisma.creatorProfile.findUnique({ where: { userId } });
      if (!profile) {
        throw ApiError.notFound('Creator profile not found.');
      }

      const [ownSlotsUsed, linkedFreeIds, restrictions, staff] = await Promise.all([
        countActivePlaysetSlots(prisma, [userId]),
        profile.tier === 'FREE' ? findLinkedFreeUserIds(prisma, userId) : Promise.resolve([userId]),
        prisma.creatorRestriction.findMany({
          where: {
            userId,
            liftedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { id: true, type: true, reason: true, expiresAt: true, createdAt: true },
        }),
        prisma.staffMember.findUnique({
          where: { userId },
          select: { role: true, revokedAt: true },
        }),
      ]);

      const devicePoolSlotsUsed =
        profile.tier === 'FREE' && linkedFreeIds.length > 1
          ? await countActivePlaysetSlots(prisma, linkedFreeIds)
          : ownSlotsUsed;

      let analytics: Array<{
        playsetId: string;
        title: string;
        plays30d: number;
        finished30d: number;
        completionRate: number;
        avgScore: number;
      }> = [];

      if (profile.tier === 'PRO') {
        const since30d = new Date(Date.now() - 30 * 86_400_000);
        const ownedSets = await prisma.playset.findMany({
          where: { creatorId: userId, status: { not: 'ARCHIVED' } },
          select: { id: true, title: true },
        });
        if (ownedSets.length > 0) {
          const setIds = ownedSets.map((s) => s.id);
          const [sessions, avgResults] = await Promise.all([
            prisma.gameSession.findMany({
              where: { playsetId: { in: setIds }, createdAt: { gte: since30d } },
              select: { playsetId: true, status: true },
            }),
            prisma.gameResult.findMany({
              where: {
                status: 'FINALIZED',
                role: 'PLAYER',
                session: { playsetId: { in: setIds }, createdAt: { gte: since30d } },
              },
              select: { score: true, session: { select: { playsetId: true } } },
            }),
          ]);

          const playCounts = new Map<string, { total: number; finished: number }>();
          for (const s of sessions) {
            const cur = playCounts.get(s.playsetId) ?? { total: 0, finished: 0 };
            cur.total += 1;
            if (s.status === 'FINISHED') cur.finished += 1;
            playCounts.set(s.playsetId, cur);
          }

          const scoreSums = new Map<string, { sum: number; count: number }>();
          for (const r of avgResults) {
            const pid = r.session.playsetId;
            const cur = scoreSums.get(pid) ?? { sum: 0, count: 0 };
            cur.sum += r.score;
            cur.count += 1;
            scoreSums.set(pid, cur);
          }

          analytics = ownedSets.map((s) => {
            const counts = playCounts.get(s.id) ?? { total: 0, finished: 0 };
            const sc = scoreSums.get(s.id) ?? { sum: 0, count: 0 };
            return {
              playsetId: s.id,
              title: s.title,
              plays30d: counts.total,
              finished30d: counts.finished,
              completionRate:
                counts.total > 0 ? Math.round((counts.finished / counts.total) * 100) : 0,
              avgScore: sc.count > 0 ? Number((sc.sum / sc.count).toFixed(1)) : 0,
            };
          });
        }
      }

      const activeStaffRole = staff && staff.revokedAt === null ? staff.role : null;

      res.json({
        userId: profile.userId,
        handle: profile.handle,
        displayName: profile.displayName,
        email: profile.email,
        authProvider: profile.authProvider,
        tier: profile.tier,
        maxPlaysets: profile.maxPlaysets,
        maxItemsPerSet: profile.maxItemsPerSet,
        activeSlotsUsed: ownSlotsUsed,
        devicePoolSlotsUsed,
        kofiClaimCode: profile.kofiClaimCode,
        proUnlockedAt: profile.proUnlockedAt ? profile.proUnlockedAt.toISOString() : null,
        isStaff: activeStaffRole !== null,
        staffRole: activeStaffRole,
        restrictions: restrictions.map((r) => ({
          id: r.id,
          type: r.type,
          reason: r.reason,
          expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
          createdAt: r.createdAt.toISOString(),
        })),
        analytics,
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/profile', async (req, res, next) => {
    try {
      const userId = creatorIdOf(res);
      const body = updateProfileSchema.parse(req.body);
      if (!body.displayName && !body.handle) {
        throw ApiError.badRequest('Provide displayName or handle to update.');
      }

      if (body.handle) {
        const conflict = await prisma.creatorProfile.findFirst({
          where: { handle: body.handle, userId: { not: userId } },
          select: { userId: true },
        });
        if (conflict) {
          throw ApiError.conflict('That handle is already taken.', 'HANDLE_TAKEN');
        }
      }

      const updated = await prisma.creatorProfile.update({
        where: { userId },
        data: {
          ...(body.displayName ? { displayName: body.displayName } : {}),
          ...(body.handle ? { handle: body.handle } : {}),
        },
        select: {
          userId: true,
          handle: true,
          displayName: true,
          tier: true,
        },
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.post('/upgrade/xendit', async (req, res, next) => {
    try {
      const origin = req.header('origin') ?? undefined;
      const result = await createXenditInvoiceUpgrade(prisma, env, creatorIdOf(res), { origin });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/upgrade/kofi-intent', async (req, res, next) => {
    try {
      const result = await createKofiIntent(prisma, env, creatorIdOf(res));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/notifications', async (_req, res, next) => {
    try {
      const userId = creatorIdOf(res);
      const [rows, unreadCount] = await Promise.all([
        prisma.creatorNotification.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          take: 30,
        }),
        prisma.creatorNotification.count({
          where: { userId, readAt: null },
        }),
      ]);
      res.json({
        unreadCount,
        notifications: rows.map((row) => ({
          id: row.id,
          type: row.type,
          playsetId: row.playsetId,
          title: row.title,
          message: row.message,
          readAt: row.readAt ? row.readAt.toISOString() : null,
          createdAt: row.createdAt.toISOString(),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/notifications/read', async (req, res, next) => {
    try {
      const userId = creatorIdOf(res);
      const body = readNotificationsSchema.parse(req.body ?? {});
      const ids = body.ids;
      await prisma.creatorNotification.updateMany({
        where: {
          userId,
          readAt: null,
          ...(ids && ids.length > 0 ? { id: { in: ids } } : {}),
        },
        data: { readAt: new Date() },
      });
      const unreadCount = await prisma.creatorNotification.count({
        where: { userId, readAt: null },
      });
      res.json({ unreadCount });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
