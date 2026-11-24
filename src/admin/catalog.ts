import type { PrismaClient, StaffRole } from '@prisma/client';
import type { Env } from '../env';
import { listCategories } from '../catalog/service';
import { CATEGORY_DEFINITIONS } from '../catalog/definitions';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';

export async function getAdminCatalogHealth(prisma: PrismaClient, env: Env) {
  const [page, categoryRows] = await Promise.all([
    listCategories(prisma, env),
    prisma.category.findMany({
      select: { id: true, lastRefreshError: true, lastRefreshedAt: true, allowStaleOverride: true },
    }),
  ]);

  const rowById = new Map(categoryRows.map((r) => [r.id, r]));
  const defById = new Map(CATEGORY_DEFINITIONS.map((d) => [d.id, d]));

  const playsetIds = page.categories
    .map((c) => c.playsetId)
    .filter((id): id is string => Boolean(id));

  const [itemCounts, playsetStates] = playsetIds.length
    ? await Promise.all([
        prisma.playsetItem.findMany({
          where: { playsetId: { in: playsetIds } },
          select: { playsetId: true, imageUrl: true },
        }),
        prisma.playset.findMany({
          where: { id: { in: playsetIds } },
          select: { id: true, moderationState: true, moderationReason: true },
        }),
      ])
    : [[], []];

  const storagePrefix = env.supabase.url
    ? `${env.supabase.url.replace(/\/+$/, '')}/storage/v1/object/public/`
    : null;

  const stateByPlaysetId = new Map(playsetStates.map((p) => [p.id, p]));
  const coverageMap = new Map<string, { total: number; compressed: number }>();
  for (const item of itemCounts) {
    const cur = coverageMap.get(item.playsetId) ?? { total: 0, compressed: 0 };
    cur.total += 1;
    if (storagePrefix && item.imageUrl?.startsWith(storagePrefix)) {
      cur.compressed += 1;
    }
    coverageMap.set(item.playsetId, cur);
  }

  const now = Date.now();
  return {
    total: page.total,
    categories: page.categories.map((cat) => {
      const dbRow = rowById.get(cat.id);
      const def = defById.get(cat.id);
      const cov = cat.playsetId ? coverageMap.get(cat.playsetId) : undefined;
      const playsetState = cat.playsetId ? stateByPlaysetId.get(cat.playsetId) : undefined;
      const ageHours = dbRow?.lastRefreshedAt
        ? Number(((now - dbRow.lastRefreshedAt.getTime()) / 3_600_000).toFixed(1))
        : null;
      const refreshSchedule = !def || def.adapter === null
        ? 'UNSUPPORTED'
        : def.id === 'game-players'
          ? 'DAILY'
          : def.id === 'music-monthly-listeners' ||
              def.adapter === 'reviewed-snapshot' ||
              def.adapter === 'musicbrainz-snapshot'
            ? 'MONTHLY'
            : 'WEEKLY';
      return {
        ...cat,
        refreshSchedule,
        ageHours,
        lastRefreshError: dbRow?.lastRefreshError ?? null,
        allowStaleOverride: Boolean(dbRow?.allowStaleOverride ?? cat.allowStaleOverride),
        moderationState: playsetState?.moderationState ?? cat.moderationState ?? null,
        moderationReason: playsetState?.moderationReason ?? null,
        compressedImages: cov?.compressed ?? 0,
        compressedCoveragePct:
          cov && cov.total > 0 ? Math.round((cov.compressed / cov.total) * 100) : 0,
      };
    }),
  };
}

export async function setAdminCatalogAccess(
  prisma: PrismaClient,
  input: {
    categoryId: string;
    action: 'HIDE' | 'RESTORE';
    allowStaleOverride?: boolean;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
  if (!category) throw ApiError.notFound('Catalog category not found.');

  const now = new Date();
  const nextModerationState = input.action === 'HIDE' ? 'HIDDEN' : 'APPROVED';
  const nextOverride =
    typeof input.allowStaleOverride === 'boolean'
      ? input.allowStaleOverride
      : category.allowStaleOverride;

  await prisma.$transaction(async (tx) => {
    await tx.category.update({
      where: { id: input.categoryId },
      data: { allowStaleOverride: nextOverride },
    });

    if (category.playsetId) {
      await tx.playset.updateMany({
        where: { id: category.playsetId },
        data: {
          moderationState: nextModerationState,
          moderationReason: input.reason,
          moderatedAt: now,
          moderatedBy: input.actorUserId,
        },
      });
    }

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'CATALOG_ACCESS_UPDATED',
      targetType: 'category',
      targetId: input.categoryId,
      reason: input.reason,
      metadata: {
        action: input.action,
        playsetId: category.playsetId,
        allowStaleOverride: nextOverride,
        moderationState: nextModerationState,
      },
    });
  });

  return {
    categoryId: category.id,
    playsetId: category.playsetId,
    action: input.action,
    moderationState: nextModerationState,
    allowStaleOverride: nextOverride,
  };
}
