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
  const rows = await prisma.staffMember.findMany({
    orderBy: [{ revokedAt: 'asc' }, { role: 'asc' }, { createdAt: 'asc' }],
  });
  return {
    staff: rows.map((r) => ({
      userId: r.userId,
      role: r.role,
      email: r.email,
      grantedBy: r.grantedBy,
      createdAt: r.createdAt.toISOString(),
      revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    })),
  };
}

export async function grantStaffMember(
  prisma: PrismaClient,
  input: {
    userId: string;
    role: StaffRole;
    email?: string;
    reason?: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.staffMember.findUnique({ where: { userId: input.userId } });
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
      where: { userId: input.userId },
      create: {
        userId: input.userId,
        role: input.role,
        email: input.email ?? null,
        grantedBy: input.actorUserId,
        revokedAt: null,
      },
      update: {
        role: input.role,
        ...(input.email ? { email: input.email } : {}),
        grantedBy: input.actorUserId,
        revokedAt: null,
      },
    });
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'STAFF_GRANTED',
      targetType: 'staff_member',
      targetId: input.userId,
      reason: input.reason ?? `Granted ${input.role}`,
      metadata: { role: input.role, email: saved.email },
    });
    return saved;
  });

  return {
    userId: row.userId,
    role: row.role,
    email: row.email,
    revokedAt: null,
  };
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
