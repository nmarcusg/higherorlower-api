#!/usr/bin/env node
/**
 * Scoped cleanup for terminal game records.
 *
 * Deletes FINISHED/CANCELLED sessions (and their results) older than the
 * retention window. Playsets, catalog rows and active sessions are never touched.
 * Dry-run is the default; pass --apply to delete.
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
const cutoff = new Date(Date.now() - DAYS * 86_400_000);

try {
  const sessions = await prisma.gameSession.findMany({
    where: {
      status: { in: ['FINISHED', 'CANCELLED'] },
      finishedAt: { lt: cutoff },
    },
    select: { id: true },
  });
  const ids = sessions.map((session) => session.id);
  const resultCount = ids.length
    ? await prisma.gameResult.count({ where: { sessionId: { in: ids } } })
    : 0;

  process.stdout.write(
    `[cleanup] terminal sessions older than ${DAYS} day(s): ${ids.length}; results: ${resultCount}\n`,
  );
  if (!APPLY) {
    process.stdout.write('[cleanup] dry run; pass --apply to delete these rows.\n');
  } else if (ids.length > 0) {
    await prisma.$transaction([
      prisma.gameResult.deleteMany({ where: { sessionId: { in: ids } } }),
      prisma.gameSession.deleteMany({ where: { id: { in: ids } } }),
    ]);
    process.stdout.write(`[cleanup] deleted ${ids.length} session(s) and ${resultCount} result(s).\n`);
  }
} finally {
  await prisma.$disconnect();
}
