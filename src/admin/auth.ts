import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient, StaffRole } from '@prisma/client';
import { ApiError } from '../middleware/error-handler';

export const ROLE_RANK: Record<StaffRole, number> = {
  MODERATOR: 1,
  ADMIN: 2,
  SUPERADMIN: 3,
};

/** Return true when `role` meets or exceeds `minRole` in the staff hierarchy. */
export function hasStaffRole(role: StaffRole, minRole: StaffRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minRole];
}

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

      if (!hasStaffRole(member.role, minRole)) {
        if (minRole === 'SUPERADMIN') {
          next(
            new ApiError(
              403,
              'SUPERADMIN_REQUIRED',
              'Superadmin role is required for this action.',
            ),
          );
        } else {
          next(
            new ApiError(
              403,
              'ADMIN_REQUIRED',
              'Administrator role is required for this action.',
            ),
          );
        }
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
  if (typeof actorUserId !== 'string' || typeof actorRole !== 'string' || !(actorRole in ROLE_RANK)) {
    throw new Error('Staff context missing from request.');
  }
  return { actorUserId, actorRole: actorRole as StaffRole };
}
