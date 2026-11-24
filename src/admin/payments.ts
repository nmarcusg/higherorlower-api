import type {
  PaymentProvider,
  PaymentStatus,
  Prisma,
  PrismaClient,
  StaffRole,
} from '@prisma/client';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';

export async function listAdminPayments(
  prisma: PrismaClient,
  query: {
    status?: PaymentStatus;
    provider?: PaymentProvider;
    limit: number;
    offset: number;
  },
) {
  const where: Prisma.PaymentWhereInput = {};
  if (query.status) where.status = query.status;
  if (query.provider) where.provider = query.provider;

  const [rows, total, allSummaryRows] = await prisma.$transaction([
    prisma.payment.findMany({
      where,
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      skip: query.offset,
      take: query.limit,
    }),
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      select: { provider: true, status: true, amountMinor: true, currency: true },
    }),
  ]);

  let completedCount = 0;
  let unmatchedCount = 0;
  let pendingCount = 0;
  let failedOrRefundedCount = 0;
  let adminGrantCount = 0;
  const revByCurrency = new Map<string, { currency: string; amountMinor: number; count: number }>();

  for (const r of allSummaryRows) {
    if (r.provider === 'ADMIN_GRANT') adminGrantCount += 1;
    if (r.status === 'COMPLETED') {
      completedCount += 1;
      if (r.provider !== 'ADMIN_GRANT') {
        const cur = revByCurrency.get(r.currency) ?? {
          currency: r.currency,
          amountMinor: 0,
          count: 0,
        };
        cur.amountMinor += r.amountMinor;
        cur.count += 1;
        revByCurrency.set(r.currency, cur);
      }
    } else if (r.status === 'UNMATCHED') {
      unmatchedCount += 1;
    } else if (r.status === 'PENDING') {
      pendingCount += 1;
    } else if (r.status === 'FAILED' || r.status === 'REFUNDED') {
      failedOrRefundedCount += 1;
    }
  }

  const userIds = [
    ...new Set(rows.map((r) => r.userId).filter((id): id is string => Boolean(id))),
  ];
  const profiles = userIds.length
    ? await prisma.creatorProfile.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, handle: true, displayName: true, email: true },
      })
    : [];
  const profileById = new Map(profiles.map((p) => [p.userId, p]));

  return {
    total,
    limit: query.limit,
    offset: query.offset,
    summary: {
      totalCount: allSummaryRows.length,
      completedCount,
      unmatchedCount,
      pendingCount,
      failedOrRefundedCount,
      adminGrantCount,
      revenueByCurrency: [...revByCurrency.values()].sort((a, b) =>
        a.currency.localeCompare(b.currency),
      ),
    },
    payments: rows.map((p) => ({
      id: p.id,
      userId: p.userId,
      creator: p.userId ? profileById.get(p.userId) ?? null : null,
      provider: p.provider,
      providerRef: p.providerRef,
      status: p.status,
      amountMinor: p.amountMinor,
      currency: p.currency,
      payerEmail: p.payerEmail,
      rawMeta: p.rawMeta,
      createdAt: p.createdAt.toISOString(),
      completedAt: p.completedAt ? p.completedAt.toISOString() : null,
    })),
  };
}

export async function linkUnmatchedPayment(
  prisma: PrismaClient,
  input: {
    paymentId: string;
    userId: string;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const [payment, creator] = await Promise.all([
    prisma.payment.findUnique({ where: { id: input.paymentId } }),
    prisma.creatorProfile.findUnique({ where: { userId: input.userId } }),
  ]);
  if (!payment) throw ApiError.notFound('Payment record not found.');
  if (!creator) throw ApiError.notFound('Target creator profile not found.');
  if (payment.status !== 'UNMATCHED') {
    throw ApiError.conflict(
      `Only UNMATCHED payments can be manually linked (current status: ${payment.status}).`,
      'PAYMENT_NOT_UNMATCHED',
    );
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.payment.update({
      where: { id: input.paymentId },
      data: {
        userId: input.userId,
        status: 'COMPLETED',
        completedAt: payment.completedAt ?? now,
      },
    });
    await tx.creatorProfile.update({
      where: { userId: input.userId },
      data: {
        tier: 'PRO',
        maxPlaysets: Math.max(25, creator.maxPlaysets),
        maxItemsPerSet: Math.max(200, creator.maxItemsPerSet),
        proUnlockedAt: creator.proUnlockedAt ?? now,
      },
    });
    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'PAYMENT_LINKED',
      targetType: 'payment',
      targetId: input.paymentId,
      reason: input.reason,
      metadata: {
        linkedUserId: input.userId,
        provider: payment.provider,
        providerRef: payment.providerRef,
      },
    });
  });

  return { paymentId: payment.id, userId: input.userId, status: 'COMPLETED' };
}
