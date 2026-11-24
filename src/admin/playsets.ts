import type { ModerationState, PlaysetStatus, PlaysetVisibility, Prisma, PrismaClient } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';

export type AdminPlaysetSortBy =
  | 'title'
  | 'status'
  | 'visibility'
  | 'moderationState'
  | 'items'
  | 'reports'
  | 'plays'
  | 'updatedAt';

export async function listAdminPlaysets(
  prisma: PrismaClient,
  query: {
    q?: string;
    kind: 'all' | 'system' | 'custom';
    status?: PlaysetStatus;
    visibility?: PlaysetVisibility;
    moderationState?: ModerationState;
    sortBy?: AdminPlaysetSortBy;
    sortDir?: 'asc' | 'desc';
    limit: number;
    offset: number;
  },
) {
  const where: Prisma.PlaysetWhereInput = {};
  if (query.kind === 'system') where.id = { startsWith: 'system-' };
  if (query.kind === 'custom') where.NOT = { id: { startsWith: 'system-' } };
  if (query.status) where.status = query.status;
  if (query.visibility) where.visibility = query.visibility;
  if (query.moderationState) where.moderationState = query.moderationState;

  if (query.q) {
    const matchingCreators = await prisma.creatorProfile.findMany({
      where: {
        OR: [
          { handle: { contains: query.q, mode: 'insensitive' } },
          { displayName: { contains: query.q, mode: 'insensitive' } },
          { email: { contains: query.q, mode: 'insensitive' } },
        ],
      },
      select: { userId: true },
      take: 25,
    });
    const creatorIds = matchingCreators.map((c) => c.userId);
    where.OR = [
      { id: { contains: query.q, mode: 'insensitive' } },
      { title: { contains: query.q, mode: 'insensitive' } },
      { description: { contains: query.q, mode: 'insensitive' } },
      ...(creatorIds.length > 0 ? [{ creatorId: { in: creatorIds } }] : []),
    ];
  }

  const since30d = new Date(Date.now() - 30 * 86_400_000);
  const sortBy: AdminPlaysetSortBy = query.sortBy ?? 'updatedAt';
  const sortDir: 'asc' | 'desc' = query.sortDir ?? 'desc';
  const inMemorySort = sortBy === 'reports' || sortBy === 'plays';

  const dbOrderBy: Prisma.PlaysetOrderByWithRelationInput[] =
    sortBy === 'title'
      ? [{ title: sortDir }, { id: 'asc' }]
      : sortBy === 'status'
        ? [{ status: sortDir }, { visibility: sortDir }, { id: 'asc' }]
        : sortBy === 'visibility'
          ? [{ visibility: sortDir }, { id: 'asc' }]
          : sortBy === 'moderationState'
            ? [{ moderationState: sortDir }, { id: 'asc' }]
            : sortBy === 'items'
              ? [{ items: { _count: sortDir } }, { id: 'asc' }]
              : [{ updatedAt: sortDir }, { id: 'asc' }];

  const [fetchedRows, total] = await prisma.$transaction([
    prisma.playset.findMany({
      where,
      orderBy: dbOrderBy,
      ...(inMemorySort ? {} : { skip: query.offset, take: query.limit }),
      include: {
        _count: {
          select: {
            items: true,
            reports: { where: { status: 'OPEN' } },
            sessions: { where: { createdAt: { gte: since30d } } },
          },
        },
      },
    }),
    prisma.playset.count({ where }),
  ]);

  let rows = fetchedRows;
  if (inMemorySort) {
    const dir = sortDir === 'asc' ? 1 : -1;
    rows = [...fetchedRows]
      .sort((a, b) => {
        const diff =
          sortBy === 'reports'
            ? a._count.reports - b._count.reports
            : a._count.sessions - b._count.sessions;
        if (diff !== 0) return diff * dir;
        return a.title.localeCompare(b.title);
      })
      .slice(query.offset, query.offset + query.limit);
  }

  const creatorIds = [
    ...new Set(rows.map((r) => r.creatorId).filter((id): id is string => Boolean(id))),
  ];
  const profiles = creatorIds.length
    ? await prisma.creatorProfile.findMany({
        where: { userId: { in: creatorIds } },
        select: { userId: true, handle: true, displayName: true, tier: true },
      })
    : [];
  const profileById = new Map(profiles.map((p) => [p.userId, p]));

  return {
    total,
    limit: query.limit,
    offset: query.offset,
    playsets: rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      metricName: row.metricName,
      metricUnit: row.metricUnit,
      visibility: row.visibility,
      status: row.status,
      moderationState: row.moderationState,
      moderationReason: row.moderationReason,
      autoFlags: row.autoFlags,
      revision: row.revision,
      itemCount: row._count.items,
      openReports: row._count.reports,
      plays30d: row._count.sessions,
      creator: row.creatorId ? profileById.get(row.creatorId) ?? null : null,
      publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
      updatedAt: row.updatedAt.toISOString(),
    })),
  };
}

export async function getAdminPlaysetDetail(prisma: PrismaClient, id: string) {
  const row = await prisma.playset.findUnique({
    where: { id },
    include: {
      items: {
        orderBy: { sortOrder: 'asc' },
        include: { media: { select: { id: true, sha256: true, byteSize: true, width: true, height: true } } },
      },
      reports: { orderBy: { createdAt: 'desc' }, take: 50 },
    },
  });
  if (!row) throw ApiError.notFound('Playset not found.');

  const since30d = new Date(Date.now() - 30 * 86_400_000);
  const [creator, sessionsTotal30d, sessionsFinished30d, auditLogs, categoryRow] = await Promise.all([
    row.creatorId
      ? prisma.creatorProfile.findUnique({
          where: { userId: row.creatorId },
        })
      : Promise.resolve(null),
    prisma.gameSession.count({
      where: { playsetId: id, createdAt: { gte: since30d } },
    }),
    prisma.gameSession.count({
      where: { playsetId: id, status: 'FINISHED', createdAt: { gte: since30d } },
    }),
    prisma.adminAuditLog.findMany({
      where: { targetType: 'playset', targetId: id },
      orderBy: { createdAt: 'desc' },
      take: 30,
    }),
    id.startsWith('system-') && typeof prisma.category?.findFirst === 'function'
      ? prisma.category.findFirst({
          where: { playsetId: id },
          select: {
            id: true,
            allowStaleOverride: true,
            lastRefreshedAt: true,
            lastRefreshStatus: true,
          },
        })
      : Promise.resolve(null),
  ]);

  return {
    id: row.id,
    title: row.title,
    description: row.description,
    metricName: row.metricName,
    metricUnit: row.metricUnit,
    visibility: row.visibility,
    status: row.status,
    revision: row.revision,
    moderationState: row.moderationState,
    moderationReason: row.moderationReason,
    moderatedAt: row.moderatedAt ? row.moderatedAt.toISOString() : null,
    moderatedBy: row.moderatedBy,
    autoFlags: row.autoFlags,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    category: categoryRow
      ? {
          id: categoryRow.id,
          allowStaleOverride: categoryRow.allowStaleOverride,
          lastRefreshedAt: categoryRow.lastRefreshedAt
            ? categoryRow.lastRefreshedAt.toISOString()
            : null,
          lastRefreshStatus: categoryRow.lastRefreshStatus,
        }
      : null,
    creator: creator
      ? {
          userId: creator.userId,
          handle: creator.handle,
          displayName: creator.displayName,
          email: creator.email,
          authProvider: creator.authProvider,
          tier: creator.tier,
        }
      : null,
    stats: {
      plays30d: sessionsTotal30d,
      finished30d: sessionsFinished30d,
    },
    items: row.items.map((item) => ({
      id: item.id,
      name: item.name,
      value: Number(item.value),
      displayValue: item.displayValue,
      imageUrl: item.imageUrl,
      mediaId: item.mediaId,
      media: item.media,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear,
      sortOrder: item.sortOrder,
    })),
    reports: row.reports.map((r) => ({
      id: r.id,
      reason: r.reason,
      details: r.details,
      status: r.status,
      resolutionNote: r.resolutionNote,
      resolvedBy: r.resolvedBy,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    })),
    audit: auditLogs.map((a) => ({
      id: a.id,
      actorUserId: a.actorUserId,
      actorRole: a.actorRole,
      action: a.action,
      reason: a.reason,
      metadata: a.metadata,
      createdAt: a.createdAt.toISOString(),
    })),
  };
}
