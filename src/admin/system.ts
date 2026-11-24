import type { Prisma, PrismaClient, StaffRole } from '@prisma/client';
import type { Env } from '../env';
import { buildInfo } from '../build-info';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';
import { runDailyRollup } from './rollup';

export async function getAdminSystemOverview(prisma: PrismaClient, env: Env) {
  let dbReady = false;
  let dbLatencyMs: number | null = null;
  const t0 = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbReady = true;
    dbLatencyMs = Date.now() - t0;
  } catch {
    dbReady = false;
  }

  const [mediaAgg, latestMetric, sessionCounts, visitorCount] = await Promise.all([
    prisma.uploadedMedia.aggregate({
      _sum: { byteSize: true },
      _count: { id: true },
    }),
    prisma.dailyMetric.findFirst({
      orderBy: { day: 'desc' },
      select: { day: true, updatedAt: true },
    }),
    prisma.gameSession.groupBy({
      by: ['status'],
      _count: { id: true },
    }),
    prisma.dailyVisitor.count(),
  ]);

  const mem = process.memoryUsage();
  return {
    dbReady,
    dbLatencyMs,
    build: buildInfo(env.nodeEnv),
    uptimeSeconds: Math.round(process.uptime()),
    memoryMb: {
      rss: Math.round(mem.rss / 1_048_576),
      heapUsed: Math.round(mem.heapUsed / 1_048_576),
      heapTotal: Math.round(mem.heapTotal / 1_048_576),
    },
    storage: {
      uploadedMediaCount: mediaAgg._count.id,
      uploadedMediaBytes: mediaAgg._sum.byteSize ?? 0,
    },
    rollup: {
      lastRolledDay: latestMetric?.day ? latestMetric.day.toISOString().slice(0, 10) : null,
      lastUpdatedAt: latestMetric?.updatedAt ? latestMetric.updatedAt.toISOString() : null,
      dailyVisitorRows: visitorCount,
    },
    sessionsByStatus: sessionCounts.map((s) => ({ status: s.status, count: s._count.id })),
  };
}

export async function runAdminRollup(
  prisma: PrismaClient,
  actor: { actorUserId: string; actorRole: StaffRole },
) {
  const summaries = await runDailyRollup(prisma);
  await writeAudit(prisma, {
    actorUserId: actor.actorUserId,
    actorRole: actor.actorRole,
    action: 'SYSTEM_ROLLUP_TRIGGERED',
    targetType: 'daily_metrics',
    targetId: summaries.map((s) => s.day).join(','),
    reason: 'Manual metrics rollup trigger',
    metadata: { summaries },
  });
  return { summaries };
}

export async function runAdminCleanup(
  prisma: PrismaClient,
  input: { days: number; apply: boolean; actorUserId: string; actorRole: StaffRole },
) {
  const now = Date.now();
  const cutoff = new Date(now - input.days * 86_400_000);
  const visitorCutoff = new Date(now - Math.max(90, input.days) * 86_400_000);

  const sessions = await prisma.gameSession.findMany({
    where: { status: { in: ['FINISHED', 'CANCELLED'] }, finishedAt: { lt: cutoff } },
    select: { id: true, createdAt: true },
  });
  const ids = sessions.map((s) => s.id);
  const [resultsCount, oldVisitorsCount] = await Promise.all([
    ids.length ? prisma.gameResult.count({ where: { sessionId: { in: ids } } }) : Promise.resolve(0),
    prisma.dailyVisitor.count({ where: { day: { lt: visitorCutoff } } }),
  ]);

  const distinctDays = [...new Set(sessions.map((s) => s.createdAt.toISOString().slice(0, 10)))];
  let unrolledDays = 0;
  if (distinctDays.length > 0) {
    const rolled = await prisma.dailyMetric.findMany({
      where: {
        metric: 'games_started',
        dimension: '',
        day: { in: distinctDays.map((d) => new Date(`${d}T00:00:00.000Z`)) },
      },
      select: { day: true },
    });
    const rolledSet = new Set(rolled.map((r) => r.day.toISOString().slice(0, 10)));
    unrolledDays = distinctDays.filter((d) => !rolledSet.has(d)).length;
  }

  if (!input.apply) {
    return {
      days: input.days,
      apply: false,
      sessionsCount: ids.length,
      resultsCount,
      oldVisitorsCount,
      unrolledDays,
      deletedSessions: 0,
      deletedResults: 0,
      deletedVisitors: 0,
    };
  }

  if (unrolledDays > 0) {
    throw ApiError.conflict(
      `${unrolledDays} day(s) inside the deletion window have not been rolled up into daily_metrics yet. Run metrics rollup first.`,
      'UNROLLED_DAYS',
    );
  }

  let deletedResults = 0;
  let deletedSessions = 0;
  let deletedVisitors = 0;

  await prisma.$transaction(async (tx) => {
    if (ids.length > 0) {
      const rDel = await tx.gameResult.deleteMany({ where: { sessionId: { in: ids } } });
      const sDel = await tx.gameSession.deleteMany({ where: { id: { in: ids } } });
      deletedResults = rDel.count;
      deletedSessions = sDel.count;
    }
    if (oldVisitorsCount > 0) {
      const vDel = await tx.dailyVisitor.deleteMany({ where: { day: { lt: visitorCutoff } } });
      deletedVisitors = vDel.count;
    }
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'SYSTEM_CLEANUP_APPLIED',
      targetType: 'game_sessions',
      targetId: `older-than-${input.days}d`,
      reason: `Retention cleanup (${input.days}d)`,
      metadata: { deletedSessions, deletedResults, deletedVisitors },
    });
  });

  return {
    days: input.days,
    apply: true,
    sessionsCount: ids.length,
    resultsCount,
    oldVisitorsCount,
    unrolledDays,
    deletedSessions,
    deletedResults,
    deletedVisitors,
  };
}

export async function listStaffMembers(prisma: PrismaClient) {
  const [rows, invites] = await Promise.all([
    prisma.staffMember.findMany({
      orderBy: [{ revokedAt: 'asc' }, { role: 'asc' }, { createdAt: 'asc' }],
    }),
    typeof prisma.staffInvite?.findMany === 'function'
      ? prisma.staffInvite.findMany({
          where: { revokedAt: null, claimedAt: null },
          orderBy: { createdAt: 'desc' },
        })
      : Promise.resolve([]),
  ]);

  const userIds = rows.map((r) => r.userId);
  const profiles =
    userIds.length > 0 && typeof prisma.creatorProfile?.findMany === 'function'
      ? await prisma.creatorProfile.findMany({
          where: { userId: { in: userIds } },
          select: {
            userId: true,
            email: true,
            displayName: true,
            handle: true,
            authProvider: true,
          },
        })
      : [];
  const profileMap = new Map(profiles.map((p) => [p.userId, p]));

  return {
    staff: rows.map((r) => {
      const profile = profileMap.get(r.userId);
      return {
        userId: r.userId,
        role: r.role,
        email: r.email ?? profile?.email ?? null,
        displayName: r.displayName ?? profile?.displayName ?? null,
        username: r.username ?? profile?.handle ?? null,
        authProvider: r.authProvider ?? profile?.authProvider ?? null,
        protected: Boolean(r.protected),
        grantedBy: r.grantedBy,
        createdAt: r.createdAt.toISOString(),
        revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      };
    }),
    invites: invites.map((inv) => ({
      id: inv.id,
      email: inv.email,
      role: inv.role,
      provider: inv.provider,
      invitedBy: inv.invitedBy,
      reason: inv.reason,
      createdAt: inv.createdAt.toISOString(),
    })),
  };
}

export async function grantStaffMember(
  prisma: PrismaClient,
  input: {
    userId?: string;
    role: StaffRole;
    email?: string;
    provider?: 'google' | 'discord';
    reason?: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const normalizedEmail = input.email?.trim().toLowerCase() || undefined;
  let targetUserId = input.userId?.trim() || undefined;

  if (!targetUserId && !normalizedEmail) {
    throw ApiError.badRequest('Provide either an email address or a Supabase user ID.');
  }

  // Resolve existing user ID cleanly when only an email is provided.
  if (!targetUserId && normalizedEmail) {
    const matchedIds = new Set<string>();
    if (typeof prisma.creatorProfile?.findMany === 'function') {
      const profiles = await prisma.creatorProfile.findMany({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          ...(input.provider
            ? { authProvider: { equals: input.provider, mode: 'insensitive' } }
            : {}),
        },
        select: { userId: true },
        take: 2,
      });
      for (const p of profiles) matchedIds.add(p.userId);
    }
    if (typeof prisma.staffMember?.findMany === 'function') {
      const existingStaff = await prisma.staffMember.findMany({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          ...(input.provider
            ? { authProvider: { equals: input.provider, mode: 'insensitive' } }
            : {}),
        },
        select: { userId: true },
        take: 2,
      });
      for (const s of existingStaff) matchedIds.add(s.userId);
    }
    if (matchedIds.size === 1) {
      targetUserId = Array.from(matchedIds)[0];
    }
  }

  if (!targetUserId) {
    if (!normalizedEmail) {
      throw ApiError.badRequest('Provide a valid email address or user ID.');
    }
    const now = new Date();
    const invite = await prisma.$transaction(async (tx) => {
      const savedInvite = await tx.staffInvite.upsert({
        where: { email: normalizedEmail },
        create: {
          email: normalizedEmail,
          role: input.role,
          provider: input.provider ?? null,
          invitedBy: input.actorUserId,
          reason: input.reason ?? null,
          createdAt: now,
          claimedAt: null,
          claimedById: null,
          revokedAt: null,
        },
        update: {
          role: input.role,
          provider: input.provider ?? null,
          invitedBy: input.actorUserId,
          reason: input.reason ?? null,
          createdAt: now,
          claimedAt: null,
          claimedById: null,
          revokedAt: null,
        },
      });
      await writeAudit(tx, {
        actorUserId: input.actorUserId,
        actorRole: input.actorRole,
        action: 'STAFF_INVITED',
        targetType: 'staff_invite',
        targetId: normalizedEmail,
        reason: input.reason ?? `Invited ${normalizedEmail} as ${input.role}`,
        metadata: { role: input.role, provider: input.provider ?? null },
      });
      return savedInvite;
    });

    return {
      status: 'PENDING_INVITE' as const,
      invite: {
        id: invite.id,
        email: invite.email,
        role: invite.role,
        provider: invite.provider,
        invitedBy: invite.invitedBy,
        reason: invite.reason,
        createdAt: invite.createdAt.toISOString(),
      },
    };
  }

  const resolvedUserId = targetUserId;
  const matchedProfile =
    typeof prisma.creatorProfile?.findUnique === 'function'
      ? await prisma.creatorProfile.findUnique({
          where: { userId: resolvedUserId },
          select: {
            email: true,
            displayName: true,
            handle: true,
            authProvider: true,
          },
        })
      : null;

  const resolvedEmail =
    normalizedEmail ?? matchedProfile?.email?.trim().toLowerCase() ?? undefined;

  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.staffMember.findUnique({ where: { userId: resolvedUserId } });
    if (
      existing?.protected &&
      existing.role === 'SUPERADMIN' &&
      input.role !== 'SUPERADMIN'
    ) {
      throw ApiError.conflict(
        'This superadmin account is protected and cannot be demoted.',
        'PROTECTED_SUPERADMIN',
      );
    }
    if (
      existing &&
      existing.revokedAt === null &&
      existing.role === 'SUPERADMIN' &&
      input.role !== 'SUPERADMIN'
    ) {
      const activeSuperAdmins = await tx.staffMember.count({
        where: { role: 'SUPERADMIN', revokedAt: null },
      });
      if (activeSuperAdmins <= 1) {
        throw ApiError.conflict(
          'Cannot demote the last remaining active superadmin.',
          'LAST_SUPERADMIN_PROTECTED',
        );
      }
    }

    const saved = await tx.staffMember.upsert({
      where: { userId: resolvedUserId },
      create: {
        userId: resolvedUserId,
        role: input.role,
        email: resolvedEmail ?? null,
        displayName: matchedProfile?.displayName ?? null,
        username: matchedProfile?.handle ?? null,
        authProvider: matchedProfile?.authProvider ?? input.provider ?? null,
        grantedBy: input.actorUserId,
        revokedAt: null,
      },
      update: {
        role: input.role,
        ...(resolvedEmail ? { email: resolvedEmail } : {}),
        ...(matchedProfile?.displayName ? { displayName: matchedProfile.displayName } : {}),
        ...(matchedProfile?.handle ? { username: matchedProfile.handle } : {}),
        ...(matchedProfile?.authProvider
          ? { authProvider: matchedProfile.authProvider }
          : input.provider
            ? { authProvider: input.provider }
            : {}),
        grantedBy: input.actorUserId,
        revokedAt: null,
      },
    });

    if (resolvedEmail && typeof tx.staffInvite?.updateMany === 'function') {
      await tx.staffInvite.updateMany({
        where: { email: resolvedEmail, claimedAt: null, revokedAt: null },
        data: { claimedAt: new Date(), claimedById: resolvedUserId },
      });
    }

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'STAFF_GRANTED',
      targetType: 'staff_member',
      targetId: resolvedUserId,
      reason: input.reason ?? `Granted ${input.role}`,
      metadata: { role: input.role, email: saved.email },
    });
    return saved;
  });

  return {
    status: 'ACTIVE' as const,
    userId: row.userId,
    role: row.role,
    protected: Boolean(row.protected),
    email: row.email,
    displayName: row.displayName ?? matchedProfile?.displayName ?? null,
    username: row.username ?? matchedProfile?.handle ?? null,
    authProvider: row.authProvider ?? matchedProfile?.authProvider ?? null,
    revokedAt: null,
  };
}

export async function revokeStaffInvite(
  prisma: PrismaClient,
  input: {
    inviteId: string;
    reason?: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const existing = await prisma.staffInvite.findUnique({ where: { id: input.inviteId } });
  if (!existing) throw ApiError.notFound('Staff invite not found.');
  if (existing.revokedAt !== null || existing.claimedAt !== null) {
    return {
      id: existing.id,
      email: existing.email,
      revokedAt: (existing.revokedAt ?? existing.claimedAt)!.toISOString(),
    };
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.staffInvite.update({
      where: { id: input.inviteId },
      data: { revokedAt: now },
    });
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'STAFF_INVITE_REVOKED',
      targetType: 'staff_invite',
      targetId: existing.email,
      reason: input.reason ?? 'Revoked pending staff invite',
      metadata: { inviteId: existing.id, previousRole: existing.role },
    });
  });

  return { id: existing.id, email: existing.email, revokedAt: now.toISOString() };
}

export async function revokeStaffMember(
  prisma: PrismaClient,
  input: {
    userId: string;
    reason?: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const existing = await prisma.staffMember.findUnique({ where: { userId: input.userId } });
  if (!existing) throw ApiError.notFound('Staff member not found.');
  if (existing.protected) {
    throw ApiError.conflict(
      'This superadmin account is protected and cannot be revoked.',
      'PROTECTED_SUPERADMIN',
    );
  }
  if (existing.revokedAt !== null) {
    return { userId: existing.userId, revokedAt: existing.revokedAt.toISOString() };
  }

  if (existing.role === 'SUPERADMIN') {
    const activeSuperAdmins = await prisma.staffMember.count({
      where: { role: 'SUPERADMIN', revokedAt: null },
    });
    if (activeSuperAdmins <= 1) {
      throw ApiError.conflict(
        'Cannot revoke the last remaining active superadmin.',
        'LAST_SUPERADMIN_PROTECTED',
      );
    }
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.staffMember.update({
      where: { userId: input.userId },
      data: { revokedAt: now },
    });
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'STAFF_REVOKED',
      targetType: 'staff_member',
      targetId: input.userId,
      reason: input.reason ?? 'Revoked staff access',
      metadata: { previousRole: existing.role },
    });
  });

  return { userId: input.userId, revokedAt: now.toISOString() };
}

export async function listAuditLogs(
  prisma: PrismaClient,
  query: {
    action?: string;
    targetType?: string;
    actorUserId?: string;
    limit: number;
    offset: number;
  },
) {
  const where: Prisma.AdminAuditLogWhereInput = {};
  if (query.action) where.action = { contains: query.action, mode: 'insensitive' };
  if (query.targetType) where.targetType = query.targetType;
  if (query.actorUserId) where.actorUserId = query.actorUserId;

  const [rows, total] = await prisma.$transaction([
    prisma.adminAuditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: query.offset,
      take: query.limit,
    }),
    prisma.adminAuditLog.count({ where }),
  ]);

  return {
    total,
    limit: query.limit,
    offset: query.offset,
    logs: rows.map((r) => ({
      id: r.id,
      actorUserId: r.actorUserId,
      actorRole: r.actorRole,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId,
      reason: r.reason,
      metadata: r.metadata,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
