import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient, StaffRole } from '@prisma/client';
import type { VerifiedCreator } from '../middleware/creator-auth';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';

export const ROLE_RANK: Record<StaffRole, number> = {
  MODERATOR: 1,
  ADMIN: 2,
  SUPERADMIN: 3,
};

/** Return true when `role` meets or exceeds `minRole` in the staff hierarchy. */
export function hasStaffRole(role: StaffRole, minRole: StaffRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minRole];
}

function creatorProviders(creator: VerifiedCreator): Set<string> {
  const providers = new Set<string>();
  if (typeof creator.authProvider === 'string' && creator.authProvider.trim()) {
    providers.add(creator.authProvider.toLowerCase());
  }
  if (Array.isArray(creator.authProviders)) {
    for (const p of creator.authProviders) {
      if (typeof p === 'string' && p.trim()) providers.add(p.toLowerCase());
    }
  }
  return providers;
}

/**
 * Staff role enforcement middleware.
 *
 * Must run AFTER `createRequireCreator` so `res.locals.creatorId` holds the
 * server-verified Supabase user ID. Queries `staff_members` live on every
 * request so revoked staff lose access immediately even if their Supabase JWT
 * has not expired yet, and claims verified email staff invites on first login.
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
      const creator = (res.locals.creator ?? {}) as VerifiedCreator;
      const existingMember = await prisma.staffMember.findUnique({
        where: { userId },
        select: {
          userId: true,
          role: true,
          email: true,
          displayName: true,
          username: true,
          authProvider: true,
          revokedAt: true,
        },
      });
      let member = existingMember;

      // Auto-claim a pending verified-email invite when not actively in staff_members.
      if (
        (!member || member.revokedAt !== null) &&
        typeof creator.email === 'string' &&
        creator.email.trim().length > 0 &&
        creator.emailVerified === true &&
        typeof prisma.staffInvite?.findFirst === 'function' &&
        typeof prisma.$transaction === 'function'
      ) {
        const normalizedEmail = creator.email.trim().toLowerCase();
        const invite = await prisma.staffInvite.findFirst({
          where: { email: normalizedEmail, revokedAt: null, claimedAt: null },
        });
        const allowedProviders = creatorProviders(creator);
        const providerMatches =
          !invite?.provider || allowedProviders.has(invite.provider.toLowerCase());
        const fresherThanRevocation =
          !member?.revokedAt || (invite ? invite.createdAt > member.revokedAt : false);

        if (invite && providerMatches && fresherThanRevocation) {
          const claimedMember = await prisma.$transaction(async (tx) => {
            const now = new Date();
            const claimed = await tx.staffInvite.updateMany({
              where: { id: invite.id, claimedAt: null, revokedAt: null },
              data: { claimedAt: now, claimedById: userId },
            });
            if (claimed.count === 0) return null;

            const saved = await tx.staffMember.upsert({
              where: { userId },
              create: {
                userId,
                role: invite.role,
                email: normalizedEmail,
                displayName: creator.displayName ?? null,
                username: creator.username ?? null,
                authProvider: creator.authProvider ?? null,
                grantedBy: invite.invitedBy,
                revokedAt: null,
              },
              update: {
                role: invite.role,
                email: normalizedEmail,
                ...(creator.displayName ? { displayName: creator.displayName } : {}),
                ...(creator.username ? { username: creator.username } : {}),
                ...(creator.authProvider ? { authProvider: creator.authProvider } : {}),
                grantedBy: invite.invitedBy,
                revokedAt: null,
              },
              select: {
                userId: true,
                role: true,
                email: true,
                displayName: true,
                username: true,
                authProvider: true,
                revokedAt: true,
              },
            });

            await writeAudit(tx, {
              actorUserId: userId,
              actorRole: invite.role,
              action: 'STAFF_INVITE_CLAIMED',
              targetType: 'staff_member',
              targetId: userId,
              reason: invite.reason ?? `Claimed staff invite for ${normalizedEmail}`,
              metadata: {
                inviteId: invite.id,
                email: normalizedEmail,
                role: invite.role,
                invitedBy: invite.invitedBy,
                provider: creator.authProvider ?? null,
              },
            });
            return saved;
          });
          if (claimedMember) {
            member = claimedMember;
          }
        }
      }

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

      const nextEmail =
        typeof creator.email === 'string' && creator.email.trim()
          ? creator.email.trim().toLowerCase()
          : null;
      const nextDisplayName =
        typeof creator.displayName === 'string' && creator.displayName.trim()
          ? creator.displayName.trim()
          : null;
      const nextUsername =
        typeof creator.username === 'string' && creator.username.trim()
          ? creator.username.trim()
          : null;
      const nextProvider =
        typeof creator.authProvider === 'string' && creator.authProvider.trim()
          ? creator.authProvider.trim()
          : null;

      if (typeof prisma.staffMember.update === 'function') {
        const patch: Record<string, string> = {};
        if (nextEmail && nextEmail !== member.email) patch.email = nextEmail;
        if (nextDisplayName && nextDisplayName !== member.displayName) {
          patch.displayName = nextDisplayName;
        }
        if (nextUsername && nextUsername !== member.username) patch.username = nextUsername;
        if (nextProvider && nextProvider !== member.authProvider) {
          patch.authProvider = nextProvider;
        }
        if (Object.keys(patch).length > 0) {
          try {
            await prisma.staffMember.update({ where: { userId }, data: patch });
          } catch {
            // Non-fatal metadata backfill; never block authenticated staff access.
          }
        }
      }

      res.locals.staffRole = member.role;
      res.locals.staffEmail = nextEmail ?? member.email;
      res.locals.staffUsername = nextUsername ?? member.username ?? null;
      res.locals.staffProvider = nextProvider ?? member.authProvider ?? null;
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
