import type { Prisma, PrismaClient, StaffRole } from '@prisma/client';

export interface AuditEntryInput {
  actorUserId: string;
  actorRole: StaffRole;
  action: string;
  targetType: string;
  targetId: string;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
}

type AuditWriterClient = Pick<PrismaClient, 'adminAuditLog'> | Pick<Prisma.TransactionClient, 'adminAuditLog'>;

/** Record an immutable staff action inside the same transaction when possible. */
export async function writeAudit(
  db: AuditWriterClient,
  entry: AuditEntryInput,
): Promise<void> {
  await db.adminAuditLog.create({
    data: {
      actorUserId: entry.actorUserId,
      actorRole: entry.actorRole,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      reason: entry.reason ?? null,
      metadata: (entry.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}
