#!/usr/bin/env node
/**
 * Grant or restore a staff role in `staff_members`.
 *
 * Usage:
 *   npm run staff:grant -- <userId> <SUPERADMIN|ADMIN|MODERATOR> [email]
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

const VALID_ROLES = new Set(['SUPERADMIN', 'ADMIN', 'MODERATOR']);
const argv = process.argv.slice(2);
const [userId, rawRole = 'ADMIN', email] = argv;
const role = rawRole.toUpperCase();

if (!userId || !VALID_ROLES.has(role)) {
  process.stderr.write(
    'Usage: npm run staff:grant -- <supabaseUserId> <SUPERADMIN|ADMIN|MODERATOR> [email]\n',
  );
  process.exit(2);
}

const envFile = process.env.ENV_FILE || '.env';
if (existsSync(path.resolve(envFile))) process.loadEnvFile(path.resolve(envFile));
if (!process.env.DATABASE_URL) {
  process.stderr.write('[staff:grant] ERROR: DATABASE_URL is required.\n');
  process.exit(2);
}

const { PrismaClient } = await import('@prisma/client');
const prisma = new PrismaClient();

try {
  const row = await prisma.staffMember.upsert({
    where: { userId },
    create: {
      userId,
      role,
      email: email || null,
      grantedBy: 'cli:grant-staff',
      revokedAt: null,
    },
    update: {
      role,
      ...(email ? { email } : {}),
      revokedAt: null,
    },
  });
  process.stdout.write(
    `[staff:grant] granted ${row.role} to userId=${row.userId}${row.email ? ` (${row.email})` : ''}.\n`,
  );
} finally {
  await prisma.$disconnect();
}
