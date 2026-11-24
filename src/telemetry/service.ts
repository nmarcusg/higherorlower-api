import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { hashPrivacyKey, normalizeDeviceId, utcDayDate } from '../admin/privacy';
import { ipv6SafeKey } from '../middleware/rate-limit';

export interface VisitorPingInput {
  deviceId?: string;
  ip?: string;
}

/**
 * Record one deduplicated daily visit in `daily_visitors`.
 * Checks `creator_devices` so signed-in creators browsing anonymously are
 * flagged `isCreator = true` and counted once as Creators rather than twice.
 */
export async function recordVisitorPing(
  prisma: PrismaClient,
  env: Env,
  input: VisitorPingInput,
  now: number = Date.now(),
): Promise<{ recorded: boolean; isCreator: boolean }> {
  const deviceId = normalizeDeviceId(input.deviceId);
  const rawKey = deviceId ? `device:${deviceId}` : `ip:${ipv6SafeKey(input.ip)}`;
  if (rawKey === 'ip:unknown') {
    return { recorded: false, isCreator: false };
  }

  const visitorHash = deviceId
    ? hashPrivacyKey('device', deviceId, env.privacySalt)
    : hashPrivacyKey('visitor-ip', ipv6SafeKey(input.ip), env.privacySalt);

  let isCreator = false;
  if (deviceId) {
    const devDelegate = (prisma as unknown as { creatorDevice?: PrismaClient['creatorDevice'] })
      .creatorDevice;
    if (devDelegate) {
      const linked = await devDelegate.findFirst({
        where: { deviceHash: visitorHash },
        select: { userId: true },
      });
      isCreator = Boolean(linked);
    }
  }

  const day = utcDayDate(now);
  const ts = new Date(now);
  await prisma.dailyVisitor.upsert({
    where: { day_visitorHash: { day, visitorHash } },
    create: { day, visitorHash, isCreator, firstSeen: ts, lastSeen: ts },
    update: {
      ...(isCreator ? { isCreator: true } : {}),
      lastSeen: ts,
    },
  });

  return { recorded: true, isCreator };
}
