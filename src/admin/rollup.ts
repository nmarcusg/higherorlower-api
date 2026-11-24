import type { PrismaClient } from '@prisma/client';
import { utcDayDate } from './privacy';

export interface DailyRollupSummary {
  day: string;
  visitorsAnonymous: number;
  creatorsActive: number;
  totalReach: number;
  gamesStarted: number;
  gamesFinished: number;
}

async function upsertMetric(
  prisma: PrismaClient,
  day: Date,
  metric: string,
  dimension: string,
  value: number,
): Promise<void> {
  await prisma.dailyMetric.upsert({
    where: { day_metric_dimension: { day, metric, dimension } },
    create: { day, metric, dimension, value },
    update: { value },
  });
}

/**
 * Idempotently compute and store daily audience and gameplay metrics for one UTC day.
 * Safe to run repeatedly every hour without double-counting.
 */
export async function runDailyRollupForDay(
  prisma: PrismaClient,
  day: Date,
): Promise<DailyRollupSummary> {
  const start = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
  const end = new Date(start.getTime() + 86_400_000);

  const [
    visitors,
    linkedDeviceRows,
    activeProfiles,
    sessionsInDay,
    avgScoreAgg,
    forfeitsCount,
  ] = await Promise.all([
    prisma.dailyVisitor.findMany({
      where: { day: start },
      select: { visitorHash: true, isCreator: true },
    }),
    prisma.creatorDevice.findMany({
      select: { deviceHash: true },
    }),
    prisma.creatorProfile.count({
      where: { lastSeenAt: { gte: start, lt: end } },
    }),
    prisma.gameSession.findMany({
      where: { createdAt: { gte: start, lt: end } },
      select: { status: true, mode: true, kind: true, playsetId: true },
    }),
    prisma.gameResult.aggregate({
      where: {
        status: 'FINALIZED',
        role: 'PLAYER',
        finishedAt: { gte: start, lt: end },
      },
      _avg: { score: true },
    }),
    prisma.gameResult.count({
      where: {
        eliminationReason: 'DISCONNECT_FORFEIT',
        createdAt: { gte: start, lt: end },
      },
    }),
  ]);

  const linkedHashes = new Set(linkedDeviceRows.map((row) => row.deviceHash));
  let visitorsAnonymous = 0;
  let creatorVisitors = 0;
  for (const row of visitors) {
    if (row.isCreator || linkedHashes.has(row.visitorHash)) {
      creatorVisitors += 1;
    } else {
      visitorsAnonymous += 1;
    }
  }

  const creatorsActive = Math.max(activeProfiles, creatorVisitors);
  const totalReach = visitorsAnonymous + creatorsActive;

  let gamesFinished = 0;
  let gamesCancelled = 0;
  const byMode = new Map<string, number>();
  const byKind = new Map<string, number>();
  const byPlayset = new Map<string, number>();

  for (const s of sessionsInDay) {
    if (s.status === 'FINISHED') gamesFinished += 1;
    if (s.status === 'CANCELLED') gamesCancelled += 1;
    byMode.set(s.mode, (byMode.get(s.mode) ?? 0) + 1);
    byKind.set(s.kind, (byKind.get(s.kind) ?? 0) + 1);
    byPlayset.set(s.playsetId, (byPlayset.get(s.playsetId) ?? 0) + 1);
  }

  const gamesStarted = sessionsInDay.length;
  const avgScore = avgScoreAgg._avg.score ?? 0;

  await Promise.all([
    upsertMetric(prisma, start, 'visitors_anonymous', '', visitorsAnonymous),
    upsertMetric(prisma, start, 'creators_active', '', creatorsActive),
    upsertMetric(prisma, start, 'total_reach', '', totalReach),
    upsertMetric(prisma, start, 'games_started', '', gamesStarted),
    upsertMetric(prisma, start, 'games_finished', '', gamesFinished),
    upsertMetric(prisma, start, 'games_cancelled', '', gamesCancelled),
    upsertMetric(prisma, start, 'avg_score', '', Number(avgScore.toFixed(2))),
    upsertMetric(prisma, start, 'disconnect_forfeits', '', forfeitsCount),
    ...[...byMode.entries()].map(([mode, count]) =>
      upsertMetric(prisma, start, 'games_by_mode', mode, count),
    ),
    ...[...byKind.entries()].map(([kind, count]) =>
      upsertMetric(prisma, start, 'games_by_kind', kind, count),
    ),
    ...[...byPlayset.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([playsetId, count]) => upsertMetric(prisma, start, 'games_by_playset', playsetId, count)),
  ]);

  return {
    day: start.toISOString().slice(0, 10),
    visitorsAnonymous,
    creatorsActive,
    totalReach,
    gamesStarted,
    gamesFinished,
  };
}

/** Roll up yesterday and today UTC so rollover boundaries never leave a gap. */
export async function runDailyRollup(
  prisma: PrismaClient,
  now: number = Date.now(),
): Promise<DailyRollupSummary[]> {
  const today = utcDayDate(now);
  const yesterday = new Date(today.getTime() - 86_400_000);
  const [y, t] = await Promise.all([
    runDailyRollupForDay(prisma, yesterday),
    runDailyRollupForDay(prisma, today),
  ]);
  return [y, t];
}
