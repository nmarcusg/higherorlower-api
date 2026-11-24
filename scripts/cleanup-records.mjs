#!/usr/bin/env node
/**
 * Scoped cleanup for terminal game records and old daily visitor hashes.
 *
 * Deletes FINISHED/CANCELLED sessions (and their results) older than the
 * retention window. Blocks applying deletion if un-rolled days exist in the
 * window unless --force is passed.
 *
 * Usage:
 *   npm run cleanup:records -- --days 30
 *   npm run cleanup:records -- --days 30 --apply
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const DAYS = Number(argValue('--days') || 30);
const APPLY = argv.includes('--apply');
const FORCE = argv.includes('--force');
if (!Number.isFinite(DAYS) || DAYS < 1 || DAYS > 3650) {
  process.stderr.write('[cleanup] ERROR: --days must be between 1 and 3650.\n');
  process.exit(2);
}

const envFile = process.env.ENV_FILE || '.env';
if (existsSync(path.resolve(envFile))) process.loadEnvFile(path.resolve(envFile));
if (!process.env.DATABASE_URL) {
  process.stderr.write('[cleanup] ERROR: DATABASE_URL is required.\n');
  process.exit(2);
}

const { PrismaClient } = await import('@prisma/client');
const prisma = new PrismaClient();
const now = Date.now();
const cutoff = new Date(now - DAYS * 86_400_000);
const visitorCutoff = new Date(now - Math.max(90, DAYS) * 86_400_000);

try {
  const sessions = await prisma.gameSession.findMany({
    where: {
      status: { in: ['FINISHED', 'CANCELLED'] },
      finishedAt: { lt: cutoff },
    },
    select: { id: true, createdAt: true },
  });
  const ids = sessions.map((session) => session.id);
  const resultCount = ids.length
    ? await prisma.gameResult.count({ where: { sessionId: { in: ids } } })
    : 0;
  const oldVisitors = await prisma.dailyVisitor.count({
    where: { day: { lt: visitorCutoff } },
  });

  // Ensure every session day we plan to delete has a `daily_metrics` rollup row.
  const distinctDays = [
    ...new Set(sessions.map((s) => s.createdAt.toISOString().slice(0, 10))),
  ];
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

  process.stdout.write(
    `[cleanup] terminal sessions older than ${DAYS} day(s): ${ids.length}; results: ${resultCount}; old daily_visitors (>90d): ${oldVisitors}; unrolled days: ${unrolledDays}\n`,
  );
  if (!APPLY) {
    process.stdout.write('[cleanup] dry run; pass --apply to delete these rows.\n');
  } else if (unrolledDays > 0 && !FORCE) {
    process.stderr.write(
      `[cleanup] ABORT: ${unrolledDays} day(s) of sessions lack daily_metrics rollups. Run rollup first or pass --force.\n`,
    );
    process.exit(3);
  } else {
    let deletedVisitors = 0;
    if (ids.length > 0) {
      await prisma.$transaction([
        prisma.gameResult.deleteMany({ where: { sessionId: { in: ids } } }),
        prisma.gameSession.deleteMany({ where: { id: { in: ids } } }),
      ]);
    }
    if (oldVisitors > 0) {
      const res = await prisma.dailyVisitor.deleteMany({
        where: { day: { lt: visitorCutoff } },
      });
      deletedVisitors = res.count;
    }
    process.stdout.write(
      `[cleanup] deleted ${ids.length} session(s), ${resultCount} result(s), and ${deletedVisitors} visitor row(s).\n`,
    );
  }
} finally {
  await prisma.$disconnect();
}
