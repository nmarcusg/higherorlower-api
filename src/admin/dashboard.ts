import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { buildInfo } from '../build-info';
import type { GameRuntime } from '../games/runtime';
import type { RoomRuntime } from '../rooms/runtime';
import { CATEGORY_DEFINITIONS } from '../catalog/definitions';
import { getSettings } from './flags';
import { utcDayDate } from './privacy';
import { runDailyRollupForDay } from './rollup';

export interface AudienceWindow {
  visitorsAnonymous: number;
  creatorsActive: number;
  totalReach: number;
}

export async function getAdminDashboard(
  prisma: PrismaClient,
  env: Env,
  deps: { runtime: GameRuntime; roomRuntime?: RoomRuntime },
  days: 7 | 30 = 7,
) {
  const now = Date.now();
  const todayDate = utcDayDate(now);
  const start7d = new Date(todayDate.getTime() - 6 * 86_400_000);
  const start30d = new Date(todayDate.getTime() - 29 * 86_400_000);
  const startSeries = days === 30 ? start30d : start7d;

  // Refresh today's bucket so the Today KPI cards are always live.
  const todayRollup = await runDailyRollupForDay(prisma, todayDate);

  const [
    settings,
    seriesMetrics,
    creatorsTotal,
    proCreators,
    sessions30d,
    proUnlocksCount,
    completedPayments,
    unmatchedPaymentsCount,
    openReportsCount,
    oldestOpenReport,
    autoFlaggedCount,
    clusterRows,
    failingCategoriesCount,
    topGroup,
    roomAvgAgg,
  ] = await Promise.all([
    getSettings(prisma, env),
    prisma.dailyMetric.findMany({
      where: {
        day: { gte: start30d, lte: todayDate },
        metric: {
          in: ['visitors_anonymous', 'creators_active', 'total_reach', 'games_started', 'games_finished'],
        },
        dimension: '',
      },
      orderBy: { day: 'asc' },
    }),
    prisma.creatorProfile.count(),
    prisma.creatorProfile.count({ where: { tier: 'PRO' } }),
    prisma.gameSession.groupBy({
      by: ['status', 'kind'],
      where: { createdAt: { gte: start30d } },
      _count: { id: true },
    }),
    prisma.payment.count({
      where: { status: 'COMPLETED', provider: { in: ['XENDIT', 'KOFI'] } },
    }),
    prisma.payment.groupBy({
      by: ['currency', 'provider'],
      where: { status: 'COMPLETED', provider: { in: ['XENDIT', 'KOFI'] } },
      _sum: { amountMinor: true },
      _count: { id: true },
    }),
    prisma.payment.count({ where: { status: 'UNMATCHED' } }),
    prisma.playsetReport.count({ where: { status: 'OPEN' } }),
    prisma.playsetReport.findFirst({
      where: { status: 'OPEN' },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    }),
    prisma.playset.count({
      where: {
        status: { not: 'ARCHIVED' },
        moderationState: 'UNREVIEWED',
        autoFlags: { isEmpty: false },
      },
    }),
    prisma.creatorDevice.findMany({ select: { userId: true, deviceHash: true } }),
    prisma.category.count({
      where: {
        id: { in: CATEGORY_DEFINITIONS.filter((d) => d.adapter !== null).map((d) => d.id) },
        lastRefreshStatus: 'FAILED',
      },
    }),
    prisma.gameSession.groupBy({
      by: ['playsetId'],
      where: { createdAt: { gte: start30d } },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: 10,
    }),
    prisma.gameResult.count({
      where: { role: 'PLAYER', session: { kind: 'ROOM', createdAt: { gte: start30d } } },
    }),
  ]);

  const byDay = new Map<string, Map<string, number>>();
  for (const row of seriesMetrics) {
    const key = row.day.toISOString().slice(0, 10);
    const bucket = byDay.get(key) ?? new Map<string, number>();
    bucket.set(row.metric, row.value);
    byDay.set(key, bucket);
  }

  const sumWindow = (since: Date): AudienceWindow => {
    let visitorsAnonymous = 0;
    let creatorsActive = 0;
    let totalReach = 0;
    for (const [dayKey, metrics] of byDay) {
      if (new Date(`${dayKey}T00:00:00.000Z`).getTime() < since.getTime()) continue;
      visitorsAnonymous += metrics.get('visitors_anonymous') ?? 0;
      creatorsActive += metrics.get('creators_active') ?? 0;
      totalReach += metrics.get('total_reach') ?? 0;
    }
    return { visitorsAnonymous, creatorsActive, totalReach };
  };

  const series: Array<{
    day: string;
    visitorsAnonymous: number;
    creatorsActive: number;
    totalReach: number;
    gamesStarted: number;
    gamesFinished: number;
  }> = [];

  for (let t = startSeries.getTime(); t <= todayDate.getTime(); t += 86_400_000) {
    const key = new Date(t).toISOString().slice(0, 10);
    const metrics = byDay.get(key);
    series.push({
      day: key,
      visitorsAnonymous: metrics?.get('visitors_anonymous') ?? 0,
      creatorsActive: metrics?.get('creators_active') ?? 0,
      totalReach: metrics?.get('total_reach') ?? 0,
      gamesStarted: metrics?.get('games_started') ?? 0,
      gamesFinished: metrics?.get('games_finished') ?? 0,
    });
  }

  let gamesStarted = 0;
  let gamesFinished = 0;
  let soloCount = 0;
  let roomCount = 0;
  for (const row of sessions30d) {
    const count = row._count.id;
    gamesStarted += count;
    if (row.status === 'FINISHED') gamesFinished += count;
    if (row.kind === 'SOLO') soloCount += count;
    if (row.kind === 'ROOM') roomCount += count;
  }

  const customSessions30d = await prisma.gameSession.count({
    where: {
      createdAt: { gte: start30d },
      NOT: { playsetId: { startsWith: 'system-' } },
    },
  });

  // Compute suspected multi-account device clusters (shared deviceHash among >= 2 distinct users).
  const usersPerDevice = new Map<string, Set<string>>();
  for (const row of clusterRows) {
    const set = usersPerDevice.get(row.deviceHash) ?? new Set<string>();
    set.add(row.userId);
    usersPerDevice.set(row.deviceHash, set);
  }
  let suspectedClustersCount = 0;
  for (const users of usersPerDevice.values()) {
    if (users.size >= 2) suspectedClustersCount += 1;
  }

  const topPlaysetIds = topGroup.map((g) => g.playsetId);
  const topMeta = topPlaysetIds.length
    ? await prisma.playset.findMany({
        where: { id: { in: topPlaysetIds } },
        select: { id: true, title: true, metricName: true, visibility: true, moderationState: true },
      })
    : [];
  const metaById = new Map(topMeta.map((p) => [p.id, p]));

  const roomSnap = deps.roomRuntime?.adminSnapshot() ?? {
    activeRooms: 0,
    lobbyRooms: 0,
    postmatchRooms: 0,
    connectedSockets: 0,
  };
  const soloStats = deps.runtime.stats();

  return {
    audience: {
      today: {
        visitorsAnonymous: todayRollup.visitorsAnonymous,
        creatorsActive: todayRollup.creatorsActive,
        totalReach: todayRollup.totalReach,
      },
      range7d: sumWindow(start7d),
      range30d: sumWindow(start30d),
      creatorsTotal,
      proCreators,
    },
    gameplay: {
      windowDays: 30,
      gamesStarted,
      gamesFinished,
      completionRate: gamesStarted > 0 ? Math.round((gamesFinished / gamesStarted) * 100) : 0,
      soloCount,
      roomCount,
      customShare: gamesStarted > 0 ? Math.round((customSessions30d / gamesStarted) * 100) : 0,
      avgRoomSize: roomCount > 0 ? Number((roomAvgAgg / roomCount).toFixed(1)) : 0,
    },
    monetization: {
      proUnlocks: proUnlocksCount,
      conversionRate: creatorsTotal > 0 ? Number(((proCreators / creatorsTotal) * 100).toFixed(1)) : 0,
      revenueByCurrency: completedPayments.map((r) => ({
        provider: r.provider,
        currency: r.currency,
        amountMinor: r._sum.amountMinor ?? 0,
        count: r._count.id,
      })),
      unmatchedPayments: unmatchedPaymentsCount,
      adsEnabled: settings.ads.enabled,
    },
    live: {
      activeRooms: roomSnap.activeRooms,
      lobbyRooms: roomSnap.lobbyRooms,
      postmatchRooms: roomSnap.postmatchRooms,
      connectedSockets: roomSnap.connectedSockets,
      liveSoloSessions: soloStats.liveSessions,
      build: buildInfo(env.nodeEnv),
    },
    series,
    topPlaysets: topGroup.map((g) => {
      const m = metaById.get(g.playsetId);
      return {
        playsetId: g.playsetId,
        title: m?.title ?? g.playsetId,
        metricName: m?.metricName ?? '',
        visibility: m?.visibility ?? 'PUBLIC',
        moderationState: m?.moderationState ?? 'UNREVIEWED',
        plays30d: g._count.id,
      };
    }),
    attention: {
      openReports: openReportsCount,
      oldestOpenReportAt: oldestOpenReport?.createdAt ? oldestOpenReport.createdAt.toISOString() : null,
      autoFlaggedCount,
      suspectedClustersCount,
      failingCategories: failingCategoriesCount,
      unmatchedPaymentsCount,
    },
  };
}
