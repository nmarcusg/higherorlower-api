import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient, StaffRole } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';

/**
 * Staff role enforcement middleware.
 *
 * Must run AFTER `createRequireCreator` so `res.locals.creatorId` holds the
 * server-verified Supabase user ID. Queries `staff_members` live on every
 * request so revoked staff lose access immediately even if their Supabase JWT
 * has not expired yet.
 */
export function createRequireStaff(
  prisma: PrismaClient,
  minRole: StaffRole = 'MODERATOR',
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async function requireStaff(
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const userId = res.locals.creatorId;
    if (typeof userId !== 'string' || !userId) {
      next(ApiError.unauthorized('A staff session is required.'));
      return;
    }

    try {
      const member = await prisma.staffMember.findUnique({
        where: { userId },
        select: { userId: true, role: true, email: true, revokedAt: true },
      });

      if (!member || member.revokedAt !== null) {
        next(new ApiError(403, 'STAFF_REQUIRED', 'Staff access is required for this endpoint.'));
        return;
      }

      if (minRole === 'ADMIN' && member.role !== 'ADMIN') {
        next(new ApiError(403, 'ADMIN_REQUIRED', 'Administrator role is required for this action.'));
        return;
      }

      res.locals.staffRole = member.role;
      res.locals.staffEmail = member.email;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function staffContextOf(res: { locals: Record<string, unknown> }): {
  actorUserId: string;
  actorRole: StaffRole;
} {
  const actorUserId = res.locals.creatorId;
  const actorRole = res.locals.staffRole;
  if (typeof actorUserId !== 'string' || (actorRole !== 'MODERATOR' && actorRole !== 'ADMIN')) {
    throw new Error('Staff context missing from request.');
  }
  return { actorUserId, actorRole };
}
