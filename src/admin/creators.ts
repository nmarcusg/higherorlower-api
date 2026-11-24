import type {
  CreatorRestrictionType,
  CreatorTier,
  Prisma,
  PrismaClient,
  StaffRole,
} from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';
import { hasStaffRole } from './auth';

export async function listAdminCreators(
  prisma: PrismaClient,
  query: { q?: string; tier?: CreatorTier; limit: number; offset: number },
) {
  const where: Prisma.CreatorProfileWhereInput = {};
  if (query.tier) where.tier = query.tier;
  if (query.q) {
    where.OR = [
      { userId: { contains: query.q, mode: 'insensitive' } },
      { handle: { contains: query.q, mode: 'insensitive' } },
      { displayName: { contains: query.q, mode: 'insensitive' } },
      { email: { contains: query.q, mode: 'insensitive' } },
    ];
  }

  const [profiles, total] = await prisma.$transaction([
    prisma.creatorProfile.findMany({
      where,
      orderBy: { lastSeenAt: 'desc' },
      skip: query.offset,
      take: query.limit,
    }),
    prisma.creatorProfile.count({ where }),
  ]);

  const userIds = profiles.map((p) => p.userId);
  const [playsets, mediaAgg, activeRestrictions, staffMembers] = userIds.length
    ? await Promise.all([
        prisma.playset.findMany({
          where: { creatorId: { in: userIds } },
          select: { id: true, creatorId: true, status: true, moderationState: true },
        }),
        prisma.uploadedMedia.groupBy({
          by: ['creatorId'],
          where: { creatorId: { in: userIds } },
          _sum: { byteSize: true },
          _count: { id: true },
        }),
        prisma.creatorRestriction.findMany({
          where: {
            userId: { in: userIds },
            liftedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { userId: true, type: true },
        }),
        typeof prisma.staffMember?.findMany === 'function'
          ? prisma.staffMember.findMany({
              where: { userId: { in: userIds }, revokedAt: null },
              select: { userId: true, role: true },
            })
          : Promise.resolve([]),
      ])
    : [[], [], [], []];

  const staffRoleByUser = new Map<string, StaffRole>(staffMembers.map((s) => [s.userId, s.role]));

  const activeSlotsByUser = new Map<string, number>();
  const totalSetsByUser = new Map<string, number>();
  for (const s of playsets) {
    if (!s.creatorId) continue;
    totalSetsByUser.set(s.creatorId, (totalSetsByUser.get(s.creatorId) ?? 0) + 1);
    if (s.status === 'DRAFT' || s.status === 'PUBLISHED' || s.moderationState === 'REMOVED') {
      activeSlotsByUser.set(s.creatorId, (activeSlotsByUser.get(s.creatorId) ?? 0) + 1);
    }
  }

  const mediaByUser = new Map(
    mediaAgg.map((m) => [m.creatorId, { bytes: m._sum.byteSize ?? 0, count: m._count.id }]),
  );
  const restrictionsByUser = new Map<string, CreatorRestrictionType[]>();
  for (const r of activeRestrictions) {
    const arr = restrictionsByUser.get(r.userId) ?? [];
    arr.push(r.type);
    restrictionsByUser.set(r.userId, arr);
  }

  return {
    total,
    limit: query.limit,
    offset: query.offset,
    creators: profiles.map((p) => ({
      userId: p.userId,
      handle: p.handle,
      displayName: p.displayName,
      email: p.email,
      authProvider: p.authProvider,
      tier: p.tier,
      maxPlaysets: p.maxPlaysets,
      maxItemsPerSet: p.maxItemsPerSet,
      activeSlotsUsed: activeSlotsByUser.get(p.userId) ?? 0,
      totalPlaysets: totalSetsByUser.get(p.userId) ?? 0,
      storageBytes: mediaByUser.get(p.userId)?.bytes ?? 0,
      mediaCount: mediaByUser.get(p.userId)?.count ?? 0,
      activeRestrictions: restrictionsByUser.get(p.userId) ?? [],
      staffRole: staffRoleByUser.get(p.userId) ?? null,
      proUnlockedAt: p.proUnlockedAt ? p.proUnlockedAt.toISOString() : null,
      createdAt: p.createdAt.toISOString(),
      lastSeenAt: p.lastSeenAt.toISOString(),
    })),
  };
}

export async function listMultiAccountClusters(prisma: PrismaClient) {
  const deviceRows = await prisma.creatorDevice.findMany({
    select: { userId: true, deviceHash: true, lastSeen: true },
  });
  const byDevice = new Map<string, string[]>();
  for (const row of deviceRows) {
    const list = byDevice.get(row.deviceHash) ?? [];
    list.push(row.userId);
    byDevice.set(row.deviceHash, list);
  }

  const flaggedDevices = [...byDevice.entries()].filter(([, users]) => users.length >= 2);
  const allUserIds = [...new Set(flaggedDevices.flatMap(([, users]) => users))];
  const [profiles, playsets, staffMembers] = allUserIds.length
    ? await Promise.all([
        prisma.creatorProfile.findMany({ where: { userId: { in: allUserIds } } }),
        prisma.playset.findMany({
          where: { creatorId: { in: allUserIds } },
          select: { creatorId: true, status: true, moderationState: true },
        }),
        typeof prisma.staffMember?.findMany === 'function'
          ? prisma.staffMember.findMany({
              where: { userId: { in: allUserIds }, revokedAt: null },
              select: { userId: true, role: true },
            })
          : Promise.resolve([]),
      ])
    : [[], [], []];

  const staffRoleByUser = new Map<string, StaffRole>(staffMembers.map((s) => [s.userId, s.role]));
  const profileById = new Map(profiles.map((p) => [p.userId, p]));
  const activeCount = new Map<string, number>();
  for (const s of playsets) {
    if (!s.creatorId) continue;
    if (s.status === 'DRAFT' || s.status === 'PUBLISHED' || s.moderationState === 'REMOVED') {
      activeCount.set(s.creatorId, (activeCount.get(s.creatorId) ?? 0) + 1);
    }
  }

  return {
    clusters: flaggedDevices
      .map(([deviceHash, userIds]) => {
        const accounts = userIds
          .map((id) => profileById.get(id))
          .filter((p): p is NonNullable<typeof p> => Boolean(p))
          .map((p) => ({
            userId: p.userId,
            handle: p.handle,
            displayName: p.displayName,
            email: p.email,
            authProvider: p.authProvider,
            tier: p.tier,
            staffRole: staffRoleByUser.get(p.userId) ?? null,
            activeSlotsUsed: activeCount.get(p.userId) ?? 0,
            lastSeenAt: p.lastSeenAt.toISOString(),
          }));
        const totalFreeSlots = accounts
          .filter((a) => a.tier === 'FREE')
          .reduce((acc, a) => acc + a.activeSlotsUsed, 0);
        return {
          deviceHashShort: deviceHash.slice(0, 12),
          accountCount: accounts.length,
          totalFreeSlots,
          accounts,
        };
      })
      .sort((a, b) => b.accountCount - a.accountCount || b.totalFreeSlots - a.totalFreeSlots),
  };
}

export async function getAdminCreatorDetail(prisma: PrismaClient, userId: string) {
  const profile = await prisma.creatorProfile.findUnique({ where: { userId } });
  if (!profile) throw ApiError.notFound('Creator profile not found.');

  const [playsets, devices, mediaAgg, payments, restrictions, reportsCount, staffRow] = await Promise.all([
    prisma.playset.findMany({
      where: { creatorId: userId },
      orderBy: { updatedAt: 'desc' },
      include: { _count: { select: { items: true, reports: { where: { status: 'OPEN' } } } } },
    }),
    prisma.creatorDevice.findMany({ where: { userId } }),
    prisma.uploadedMedia.aggregate({
      where: { creatorId: userId },
      _sum: { byteSize: true },
      _count: { id: true },
    }),
    prisma.payment.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.creatorRestriction.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.playsetReport.count({
      where: { playset: { creatorId: userId } },
    }),
    typeof prisma.staffMember?.findFirst === 'function'
      ? prisma.staffMember.findFirst({
          where: { userId, revokedAt: null },
          select: { role: true },
        })
      : Promise.resolve(null),
  ]);

  const linkedUserIds = devices.length
    ? await prisma.creatorDevice.findMany({
        where: { deviceHash: { in: devices.map((d) => d.deviceHash) }, userId: { not: userId } },
        select: { userId: true },
      })
    : [];
  const linkedOtherProfiles = linkedUserIds.length
    ? await prisma.creatorProfile.findMany({
        where: { userId: { in: [...new Set(linkedUserIds.map((l) => l.userId))] } },
        select: { userId: true, handle: true, displayName: true, email: true, tier: true },
      })
    : [];

  return {
    profile: {
      userId: profile.userId,
      handle: profile.handle,
      displayName: profile.displayName,
      email: profile.email,
      authProvider: profile.authProvider,
      tier: profile.tier,
      staffRole: staffRow?.role ?? null,
      maxPlaysets: profile.maxPlaysets,
      maxItemsPerSet: profile.maxItemsPerSet,
      kofiClaimCode: profile.kofiClaimCode,
      proUnlockedAt: profile.proUnlockedAt ? profile.proUnlockedAt.toISOString() : null,
      createdAt: profile.createdAt.toISOString(),
      lastSeenAt: profile.lastSeenAt.toISOString(),
    },
    storage: {
      bytes: mediaAgg._sum.byteSize ?? 0,
      files: mediaAgg._count.id,
    },
    totalReportsReceived: reportsCount,
    devices: devices.map((d) => ({
      deviceHashShort: d.deviceHash.slice(0, 12),
      firstSeen: d.firstSeen.toISOString(),
      lastSeen: d.lastSeen.toISOString(),
    })),
    linkedAccounts: linkedOtherProfiles,
    playsets: playsets.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      visibility: s.visibility,
      moderationState: s.moderationState,
      itemCount: s._count.items,
      openReports: s._count.reports,
      updatedAt: s.updatedAt.toISOString(),
    })),
    payments: payments.map((p) => ({
      id: p.id,
      provider: p.provider,
      providerRef: p.providerRef,
      status: p.status,
      amountMinor: p.amountMinor,
      currency: p.currency,
      createdAt: p.createdAt.toISOString(),
      completedAt: p.completedAt ? p.completedAt.toISOString() : null,
    })),
    restrictions: restrictions.map((r) => ({
      id: r.id,
      type: r.type,
      reason: r.reason,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
      liftedAt: r.liftedAt ? r.liftedAt.toISOString() : null,
      liftedBy: r.liftedBy,
    })),
  };
}

export async function adminSetCreatorPro(
  prisma: PrismaClient,
  input: {
    userId: string;
    action: 'GRANT' | 'REVOKE';
    reason: string;
    maxPlaysets?: number;
    maxItemsPerSet?: number;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const existing = await prisma.creatorProfile.findUnique({ where: { userId: input.userId } });
  if (!existing) throw ApiError.notFound('Creator profile not found.');

  const now = new Date();
  const nextTier: CreatorTier = input.action === 'GRANT' ? 'PRO' : 'FREE';
  const nextMaxSets =
    input.maxPlaysets ?? (input.action === 'GRANT' ? 25 : 3);
  const nextMaxItems =
    input.maxItemsPerSet ?? (input.action === 'GRANT' ? 200 : 50);

  const updated = await prisma.$transaction(async (tx) => {
    const profile = await tx.creatorProfile.update({
      where: { userId: input.userId },
      data: {
        tier: nextTier,
        maxPlaysets: nextMaxSets,
        maxItemsPerSet: nextMaxItems,
        proUnlockedAt: input.action === 'GRANT' ? existing.proUnlockedAt ?? now : null,
      },
    });

    if (input.action === 'GRANT') {
      await tx.payment.create({
        data: {
          userId: input.userId,
          provider: 'ADMIN_GRANT',
          providerRef: `grant-${input.userId}-${now.getTime()}`,
          status: 'COMPLETED',
          amountMinor: 0,
          currency: 'PHP',
          payerEmail: existing.email,
          rawMeta: { grantedBy: input.actorUserId, reason: input.reason },
          completedAt: now,
        },
      });
    }

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: input.action === 'GRANT' ? 'CREATOR_PRO_GRANTED' : 'CREATOR_PRO_REVOKED',
      targetType: 'creator',
      targetId: input.userId,
      reason: input.reason,
      metadata: { maxPlaysets: nextMaxSets, maxItemsPerSet: nextMaxItems },
    });

    return profile;
  });

  return {
    userId: updated.userId,
    tier: updated.tier,
    maxPlaysets: updated.maxPlaysets,
    maxItemsPerSet: updated.maxItemsPerSet,
  };
}

export async function adminSetCreatorCaps(
  prisma: PrismaClient,
  input: {
    userId: string;
    maxPlaysets: number;
    maxItemsPerSet: number;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const existing = await prisma.creatorProfile.findUnique({ where: { userId: input.userId } });
  if (!existing) throw ApiError.notFound('Creator profile not found.');

  const updated = await prisma.$transaction(async (tx) => {
    const profile = await tx.creatorProfile.update({
      where: { userId: input.userId },
      data: {
        maxPlaysets: input.maxPlaysets,
        maxItemsPerSet: input.maxItemsPerSet,
      },
    });
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'CREATOR_CAPS_UPDATED',
      targetType: 'creator',
      targetId: input.userId,
      reason: input.reason,
      metadata: { maxPlaysets: input.maxPlaysets, maxItemsPerSet: input.maxItemsPerSet },
    });
    return profile;
  });

  return {
    userId: updated.userId,
    maxPlaysets: updated.maxPlaysets,
    maxItemsPerSet: updated.maxItemsPerSet,
  };
}

export async function applyCreatorRestriction(
  prisma: PrismaClient,
  input: {
    userId: string;
    type: CreatorRestrictionType;
    reason: string;
    expiresAt?: Date | null;
    unpublishAllPublic?: boolean;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  if (input.type === 'SUSPENDED' && !hasStaffRole(input.actorRole, 'ADMIN')) {
    throw new ApiError(403, 'ADMIN_REQUIRED', 'Only administrators can suspend creator accounts.');
  }
  const existing = await prisma.creatorProfile.findUnique({ where: { userId: input.userId } });
  if (!existing) throw ApiError.notFound('Creator profile not found.');

  const restriction = await prisma.$transaction(async (tx) => {
    const created = await tx.creatorRestriction.create({
      data: {
        userId: input.userId,
        type: input.type,
        reason: input.reason,
        createdBy: input.actorUserId,
        expiresAt: input.expiresAt ?? null,
      },
    });

    let unpublishedCount = 0;
    if (input.unpublishAllPublic) {
      const res = await tx.playset.updateMany({
        where: { creatorId: input.userId, status: 'PUBLISHED' },
        data: { status: 'DRAFT' },
      });
      unpublishedCount = res.count;
    }

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: `CREATOR_${input.type}`,
      targetType: 'creator',
      targetId: input.userId,
      reason: input.reason,
      metadata: {
        restrictionId: created.id,
        expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
        unpublishedCount,
      },
    });

    return created;
  });

  return {
    id: restriction.id,
    type: restriction.type,
    reason: restriction.reason,
    createdAt: restriction.createdAt.toISOString(),
    expiresAt: restriction.expiresAt ? restriction.expiresAt.toISOString() : null,
  };
}

export async function liftCreatorRestriction(
  prisma: PrismaClient,
  input: {
    userId: string;
    restrictionId: string;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const existing = await prisma.creatorRestriction.findFirst({
    where: { id: input.restrictionId, userId: input.userId },
  });
  if (!existing) throw ApiError.notFound('Restriction not found.');
  if (existing.type === 'SUSPENDED' && !hasStaffRole(input.actorRole, 'ADMIN')) {
    throw new ApiError(403, 'ADMIN_REQUIRED', 'Only administrators can lift suspensions.');
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.creatorRestriction.update({
      where: { id: input.restrictionId },
      data: { liftedAt: now, liftedBy: input.actorUserId },
    });
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'CREATOR_RESTRICTION_LIFTED',
      targetType: 'creator',
      targetId: input.userId,
      reason: input.reason,
      metadata: { restrictionId: input.restrictionId, type: existing.type },
    });
  });

  return { id: existing.id, liftedAt: now.toISOString() };
}
