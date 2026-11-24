import type {
  ModerationState,
  PrismaClient,
  ReportReason,
  ReportStatus,
  StaffRole,
} from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { deleteStorageObject } from '../playsets/media';
import { writeAudit } from './audit';
import { hasStaffRole } from './auth';

export type ModerationAction = 'APPROVE' | 'HIDE' | 'REMOVE' | 'RESTORE';

async function getModerationOverview(prisma: PrismaClient) {
  const [
    recentPublishedCount,
    openReportsTotalCount,
    groupedOpenReports,
    autoFlaggedCount,
    unreviewedPublishedCount,
    hiddenOrRemovedCount,
  ] = await Promise.all([
    prisma.playset.count({
      where: {
        status: 'PUBLISHED',
        visibility: { in: ['PUBLIC', 'UNLISTED'] },
        NOT: { id: { startsWith: 'system-' } },
      },
    }),
    prisma.playsetReport.count({ where: { status: 'OPEN' } }),
    prisma.playsetReport.groupBy({
      by: ['playsetId'],
      where: { status: 'OPEN' },
      _count: { id: true },
    }),
    prisma.playset.count({
      where: {
        status: { not: 'ARCHIVED' },
        moderationState: 'UNREVIEWED',
        autoFlags: { isEmpty: false },
        NOT: { id: { startsWith: 'system-' } },
      },
    }),
    prisma.playset.count({
      where: {
        status: 'PUBLISHED',
        visibility: { in: ['PUBLIC', 'UNLISTED'] },
        moderationState: 'UNREVIEWED',
        NOT: { id: { startsWith: 'system-' } },
      },
    }),
    prisma.playset.count({
      where: {
        moderationState: { in: ['HIDDEN', 'REMOVED'] },
      },
    }),
  ]);

  return {
    recentPublishedCount,
    openReportsPlaysetsCount: groupedOpenReports.length,
    openReportsTotalCount,
    autoFlaggedCount,
    unreviewedPublishedCount,
    hiddenOrRemovedCount,
  };
}

export async function listModerationQueue(
  prisma: PrismaClient,
  options: { tab: 'reports' | 'flagged' | 'recent'; limit: number; offset: number },
) {
  const overview = await getModerationOverview(prisma);

  if (options.tab === 'reports') {
    const grouped = await prisma.playsetReport.groupBy({
      by: ['playsetId'],
      where: { status: 'OPEN' },
      _count: { id: true },
      _min: { createdAt: true },
      orderBy: [{ _count: { id: 'desc' } }, { _min: { createdAt: 'asc' } }],
    });

    const total = grouped.length;
    const slice = grouped.slice(options.offset, options.offset + options.limit);
    const playsetIds = slice.map((g) => g.playsetId);

    const [playsets, reports] = playsetIds.length
      ? await Promise.all([
          prisma.playset.findMany({
            where: { id: { in: playsetIds } },
            include: { _count: { select: { items: true } } },
          }),
          prisma.playsetReport.findMany({
            where: { playsetId: { in: playsetIds }, status: 'OPEN' },
            orderBy: { createdAt: 'desc' },
          }),
        ])
      : [[], []];

    const byPlaysetId = new Map(playsets.map((p) => [p.id, p]));
    const reportsByPlayset = new Map<string, typeof reports>();
    for (const r of reports) {
      const list = reportsByPlayset.get(r.playsetId) ?? [];
      list.push(r);
      reportsByPlayset.set(r.playsetId, list);
    }

    const creatorIds = [
      ...new Set(playsets.map((p) => p.creatorId).filter((id): id is string => Boolean(id))),
    ];
    const profiles = creatorIds.length
      ? await prisma.creatorProfile.findMany({
          where: { userId: { in: creatorIds } },
          select: { userId: true, handle: true, displayName: true, tier: true },
        })
      : [];
    const profileById = new Map(profiles.map((p) => [p.userId, p]));

    return {
      tab: options.tab,
      total,
      overview,
      entries: slice.map((g) => {
        const p = byPlaysetId.get(g.playsetId);
        const pReports = reportsByPlayset.get(g.playsetId) ?? [];
        const reasons = [...new Set<ReportReason>(pReports.map((r) => r.reason))];
        const creator = p?.creatorId ? profileById.get(p.creatorId) ?? null : null;
        return {
          playsetId: g.playsetId,
          title: p?.title ?? '(Deleted)',
          visibility: p?.visibility ?? 'PUBLIC',
          status: p?.status ?? 'PUBLISHED',
          moderationState: p?.moderationState ?? 'UNREVIEWED',
          autoFlags: p?.autoFlags ?? [],
          itemCount: p?._count.items ?? 0,
          creator,
          openReportCount: g._count.id,
          oldestReportAt: g._min.createdAt ? g._min.createdAt.toISOString() : null,
          reasons,
          recentReports: pReports.slice(0, 5).map((r) => ({
            id: r.id,
            reason: r.reason,
            details: r.details,
            createdAt: r.createdAt.toISOString(),
          })),
        };
      }),
    };
  }

  const where =
    options.tab === 'flagged'
      ? {
          status: { not: 'ARCHIVED' as const },
          moderationState: 'UNREVIEWED' as const,
          autoFlags: { isEmpty: false },
          NOT: { id: { startsWith: 'system-' } },
        }
      : {
          status: 'PUBLISHED' as const,
          visibility: { in: ['PUBLIC' as const, 'UNLISTED' as const] },
          NOT: { id: { startsWith: 'system-' } },
        };

  const orderBy =
    options.tab === 'recent'
      ? [{ publishedAt: 'desc' as const }, { updatedAt: 'desc' as const }]
      : [{ updatedAt: 'desc' as const }];

  const [rows, total] = await prisma.$transaction([
    prisma.playset.findMany({
      where,
      orderBy,
      skip: options.offset,
      take: options.limit,
      include: {
        _count: { select: { items: true, reports: { where: { status: 'OPEN' } } } },
      },
    }),
    prisma.playset.count({ where }),
  ]);

  const creatorIds = [
    ...new Set(rows.map((p) => p.creatorId).filter((id): id is string => Boolean(id))),
  ];
  const profiles = creatorIds.length
    ? await prisma.creatorProfile.findMany({
        where: { userId: { in: creatorIds } },
        select: { userId: true, handle: true, displayName: true, tier: true },
      })
    : [];
  const profileById = new Map(profiles.map((p) => [p.userId, p]));

  return {
    tab: options.tab,
    total,
    overview,
    entries: rows.map((p) => ({
      playsetId: p.id,
      title: p.title,
      visibility: p.visibility,
      status: p.status,
      moderationState: p.moderationState,
      autoFlags: p.autoFlags,
      itemCount: p._count.items,
      creator: p.creatorId ? profileById.get(p.creatorId) ?? null : null,
      openReportCount: p._count.reports,
      oldestReportAt: p.publishedAt ? p.publishedAt.toISOString() : p.updatedAt.toISOString(),
      reasons: [] as ReportReason[],
      recentReports: [],
    })),
  };
}

export async function moderatePlayset(
  prisma: PrismaClient,
  input: {
    playsetId: string;
    action: ModerationAction;
    reason: string;
    resolveOpenReports?: boolean;
    allowStaleOverride?: boolean;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const isSystem = input.playsetId.startsWith('system-');
  if (isSystem && !hasStaffRole(input.actorRole, 'ADMIN')) {
    throw new ApiError(
      403,
      'ADMIN_REQUIRED',
      'Administrator role is required to hide or restore official system playsets.',
    );
  }
  const existing = await prisma.playset.findUnique({
    where: { id: input.playsetId },
    select: { id: true, creatorId: true, visibility: true, moderationState: true, status: true },
  });
  if (!existing) throw ApiError.notFound('Playset not found.');

  const targetState: ModerationState =
    input.action === 'APPROVE' || input.action === 'RESTORE'
      ? 'APPROVED'
      : input.action === 'HIDE'
        ? 'HIDDEN'
        : 'REMOVED';

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.playset.update({
      where: { id: input.playsetId },
      data: {
        moderationState: targetState,
        moderationReason: input.reason,
        moderatedAt: now,
        moderatedBy: input.actorUserId,
      },
      select: {
        id: true,
        title: true,
        status: true,
        visibility: true,
        moderationState: true,
        moderationReason: true,
        moderatedAt: true,
      },
    });

    if (isSystem && typeof input.allowStaleOverride === 'boolean') {
      await tx.category.updateMany({
        where: { playsetId: input.playsetId },
        data: { allowStaleOverride: input.allowStaleOverride },
      });
    }

    if (input.resolveOpenReports !== false) {
      await tx.playsetReport.updateMany({
        where: { playsetId: input.playsetId, status: 'OPEN' },
        data: {
          status: input.action === 'APPROVE' || input.action === 'RESTORE' ? 'DISMISSED' : 'RESOLVED',
          resolvedBy: input.actorUserId,
          resolvedAt: now,
          resolutionNote: input.reason,
        },
      });
    }

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: `PLAYSET_${input.action}`,
      targetType: 'playset',
      targetId: input.playsetId,
      reason: input.reason,
      metadata: {
        previousState: existing.moderationState,
        nextState: targetState,
        ...(isSystem ? { isSystem: true, allowStaleOverride: input.allowStaleOverride } : {}),
      },
    });

    if (!isSystem && existing.creatorId) {
      const notifDelegate = (tx as unknown as {
        creatorNotification?: PrismaClient['creatorNotification'];
      }).creatorNotification;
      if (notifDelegate) {
        const notificationByAction: Record<
          ModerationAction,
          { type: string; title: string; message: string }
        > = {
          APPROVE: {
            type: 'PLAYSET_APPROVED',
            title: 'Playset approved',
            message:
              next.visibility === 'PUBLIC'
                ? `"${next.title}" was approved and is now live in Community.`
                : `"${next.title}" was approved by moderation.`,
          },
          RESTORE: {
            type: 'PLAYSET_RESTORED',
            title: 'Playset restored',
            message: `"${next.title}" was restored by moderation${input.reason ? `: ${input.reason}` : '.'}`,
          },
          HIDE: {
            type: 'PLAYSET_HIDDEN',
            title: 'Playset hidden from Community',
            message: `"${next.title}" was hidden from Community${input.reason ? `: ${input.reason}` : '.'}`,
          },
          REMOVE: {
            type: 'PLAYSET_REMOVED',
            title: 'Playset removed by moderation',
            message: `"${next.title}" was removed by moderation${input.reason ? `: ${input.reason}` : '.'}`,
          },
        };
        const notif = notificationByAction[input.action];
        await notifDelegate.create({
          data: {
            userId: existing.creatorId,
            type: notif.type,
            playsetId: input.playsetId,
            title: notif.title,
            message: notif.message,
          },
        });
      }
    }

    return next;
  });

  return {
    ...updated,
    moderatedAt: updated.moderatedAt ? updated.moderatedAt.toISOString() : null,
  };
}

export async function resolveReport(
  prisma: PrismaClient,
  input: {
    reportId: string;
    status: Extract<ReportStatus, 'RESOLVED' | 'DISMISSED'>;
    note: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const report = await prisma.playsetReport.findUnique({ where: { id: input.reportId } });
  if (!report) throw ApiError.notFound('Report not found.');

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const next = await tx.playsetReport.update({
      where: { id: input.reportId },
      data: {
        status: input.status,
        resolvedBy: input.actorUserId,
        resolvedAt: now,
        resolutionNote: input.note,
      },
    });

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: `REPORT_${input.status}`,
      targetType: 'playset_report',
      targetId: input.reportId,
      reason: input.note,
      metadata: { playsetId: report.playsetId, reasonCategory: report.reason },
    });

    return next;
  });

  return {
    id: updated.id,
    playsetId: updated.playsetId,
    status: updated.status,
    resolutionNote: updated.resolutionNote,
    resolvedAt: updated.resolvedAt ? updated.resolvedAt.toISOString() : null,
  };
}

/** Delete an uploaded image, strip it from any playsets, and permanently block its SHA-256 hash. */
export async function blockAndStripMedia(
  prisma: PrismaClient,
  env: Env,
  input: {
    mediaId: string;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const media = await prisma.uploadedMedia.findUnique({ where: { id: input.mediaId } });
  if (!media) throw ApiError.notFound('Uploaded media record not found.');

  const matchingRows = await prisma.uploadedMedia.findMany({
    where: { sha256: media.sha256 },
    select: { id: true, storagePath: true, publicUrl: true },
  });
  const matchingIds = matchingRows.map((m) => m.id);
  const matchingUrls = matchingRows.map((m) => m.publicUrl);

  const clearedCount = await prisma.$transaction(async (tx) => {
    await tx.blockedMediaHash.upsert({
      where: { sha256: media.sha256 },
      create: { sha256: media.sha256, reason: input.reason, blockedBy: input.actorUserId },
      update: { reason: input.reason, blockedBy: input.actorUserId },
    });

    const cleared = await tx.playsetItem.updateMany({
      where: {
        OR: [{ mediaId: { in: matchingIds } }, { imageUrl: { in: matchingUrls } }],
      },
      data: { imageUrl: null, mediaId: null },
    });

    await tx.uploadedMedia.deleteMany({
      where: { id: { in: matchingIds } },
    });

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'MEDIA_BLOCKED',
      targetType: 'uploaded_media',
      targetId: input.mediaId,
      reason: input.reason,
      metadata: {
        sha256: media.sha256,
        creatorId: media.creatorId,
        itemsCleared: cleared.count,
      },
    });

    return cleared.count;
  });

  for (const row of matchingRows) {
    await deleteStorageObject(env, row.storagePath);
  }

  return {
    sha256: media.sha256,
    itemsCleared: clearedCount,
    removedObjects: matchingRows.length,
  };
}
