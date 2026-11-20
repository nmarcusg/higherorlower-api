#!/usr/bin/env node
/**
 * Hosted-Supabase verification runner (backend-only).
 *
 * Loads `.env.cloud` INTO THIS PROCESS ONLY (never touches `.env`, never weakens
 * the local Supabase test guard) and:
 *   1. validates that SUPABASE_URL / DATABASE_URL / DIRECT_URL all target the SAME
 *      Supabase project ref;
 *   2. probes the hosted Auth endpoint;
 *   3. inspects the public schema READ-ONLY (tables, _prisma_migrations, RLS, grants);
 *   4. applies the committed Prisma migrations with `prisma migrate deploy` when the
 *      project is fresh (or with --migrate after a reported conflict);
 *   5. runs tests/cloud-integration.test.ts for auth/separation/persistence checks.
 *
 * Safety:
 *   - Refuses loopback/non-Supabase targets (this command is for the hosted project).
 *   - Only ever uses `prisma migrate deploy`; never `migrate dev`, `db push` or reset.
 *   - NEVER prints secrets: only project refs, host kinds, table names, booleans, counts.
 *
 * Usage:
 *   node scripts/cloud-verify.mjs [--check] [--auth-only] [--migrate]
 *     --check      Inspect only (no migrations, no tests).
 *     --auth-only  Skip the database entirely and run only the hosted Auth tests
 *                  (use when the direct connection is IPv6-only and unreachable).
 *     --migrate    Allow `migrate deploy` even if a schema-history conflict was found.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { classifyCloudError } from './cloud-diagnostics.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE_REL = process.env.CLOUD_ENV_FILE || '.env.cloud';
const ENV_FILE = path.join(REPO_ROOT, ENV_FILE_REL);
const flags = new Set(process.argv.slice(2));
const CHECK_ONLY = flags.has('--check');
const AUTH_ONLY = flags.has('--auth-only');
const ALLOW_MIGRATE = flags.has('--migrate');

const APP_TABLES = ['categories', 'playsets', 'playset_items', 'game_sessions', 'game_results'];

function log(msg) {
  process.stdout.write(`[cloud-verify] ${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`[cloud-verify] ERROR: ${msg}\n`);
  process.exit(1);
}
function run(cmd, cmdArgs, opts = {}) {
  return spawnSync(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    stdio: opts.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    env: { ...process.env, ...(opts.env ?? {}) },
  });
}

// ── Load .env.cloud (process-local; `.env` is untouched) ──────────────────────
if (!existsSync(ENV_FILE)) fail(`${ENV_FILE_REL} not found.`);
try {
  process.loadEnvFile(ENV_FILE);
} catch {
  fail(`Could not parse ${ENV_FILE_REL}.`);
}
for (const key of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'DATABASE_URL', 'DIRECT_URL']) {
  if (!process.env[key] || !process.env[key].trim()) fail(`${key} is empty in ${ENV_FILE_REL}.`);
}

// ── 1. Same-project check (prints refs only) ──────────────────────────────────
function classify(raw, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(`${label} is not a valid URL.`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    fail(`${label} is loopback; this command targets the hosted project.`);
  }
  if (url.protocol === 'postgres:' || url.protocol === 'postgresql:') {
    if (host.startsWith('db.') && host.endsWith('.supabase.co')) {
      return { ref: host.slice(3, -'.supabase.co'.length), kind: 'direct' };
    }
    if (host.endsWith('.pooler.supabase.com')) {
      const user = decodeURIComponent(url.username || '');
      const m = /^postgres\.(.+)$/.exec(user);
      if (!m) fail(`${label}: pooler username is not "postgres.<ref>".`);
      return { ref: m[1], kind: 'pooler' };
    }
    fail(`${label} does not look like a Supabase database host.`);
  }
  if (url.protocol === 'https:' && host.endsWith('.supabase.co')) {
    return { ref: host.slice(0, -'.supabase.co'.length), kind: 'api' };
  }
  fail(`${label} is not a recognized Supabase URL/host.`);
}

const api = classify(process.env.SUPABASE_URL, 'SUPABASE_URL');
const runtime = classify(process.env.DATABASE_URL, 'DATABASE_URL');
const migrations = classify(process.env.DIRECT_URL, 'DIRECT_URL');
log(`project ref: ${api.ref}`);
log(`DATABASE_URL: ${runtime.kind}`);
log(`DIRECT_URL: ${migrations.kind}`);
if (!(api.ref === runtime.ref && api.ref === migrations.ref)) {
  fail('The three targets do NOT all resolve to the same Supabase project ref.');
}
log('all targets resolve to the SAME project ref ✅');

// ── 2. Auth endpoint reachability (no identity, no secrets) ───────────────────
async function fetchStatus(url, headers, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return (await fetch(url, { headers, signal: ctl.signal })).status;
  } catch (err) {
    return `unreachable (${err.name})`;
  } finally {
    clearTimeout(timer);
  }
}
const baseUrl = process.env.SUPABASE_URL.replace(/\/$/, '');
log(
  `auth settings probe: HTTP ${await fetchStatus(`${baseUrl}/auth/v1/settings`, { apikey: process.env.SUPABASE_ANON_KEY }, 10_000)}`,
);

// ── 3. Read-only inspection ───────────────────────────────────────────────────
const timed = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
  ]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hosted poolers can be intermittently unreachable from some networks; retry. */
async function withRetry(label, fn, attempts = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const diagnostic = classifyCloudError(err);
      log(`${label}: attempt ${attempt}/${attempts} failed (${diagnostic.code}). ${diagnostic.action}`);
      if (!diagnostic.retryable) break;
      if (attempt < attempts) await sleep(3000 * attempt);
    }
  }
  throw lastErr;
}

async function inspect() {
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: process.env.DIRECT_URL });
  try {
    const q = (sql) => timed(prisma.$queryRawUnsafe(sql), 15_000, 'query');
    const hasMigrations = await q(
      `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`,
    );
    const tables = await q(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const present = hasMigrations[0].present;
    const applied = present
      ? await q(
          `SELECT migration_name, (finished_at IS NOT NULL) AS ok
             FROM public._prisma_migrations ORDER BY started_at`,
        )
      : [];
    const rls = await q(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relname IN ('categories','playsets','playset_items','game_sessions','game_results')
        ORDER BY c.relname`,
    );
    const grants = await q(
      `SELECT table_name, grantee, privilege_type
         FROM information_schema.role_table_grants
        WHERE table_schema = 'public'
          AND table_name IN ('categories','playsets','playset_items','game_sessions','game_results')
        ORDER BY table_name, grantee, privilege_type`,
    );
    return { present, tables: tables.map((t) => t.tablename), applied, rls, grants };
  } finally {
    await prisma.$disconnect();
  }
}

if (AUTH_ONLY) {
  log('--auth-only: skipping database inspection and migrations.');
} else {
  let info;
  try {
    info = await withRetry('database inspection', inspect);
  } catch (err) {
    const diagnostic = classifyCloudError(err);
    fail(`Database inspection failed (${diagnostic.code}). ${diagnostic.action}`);
  }

  log(`public tables: ${info.tables.length === 0 ? '(none)' : info.tables.join(', ')}`);
  log(`_prisma_migrations present: ${info.present}`);
  for (const m of info.applied) log(`  applied: ${m.migration_name} (ok=${m.ok})`);
  for (const r of info.rls) {
    log(`  RLS ${r.relname}: enabled=${r.relrowsecurity} forced=${r.relforcerowsecurity}`);
  }
  log(`grant rows for application tables: ${info.grants.length}`);

  const unexpected = info.tables.filter(
    (t) => t !== '_prisma_migrations' && !APP_TABLES.includes(t),
  );
  const appPresent = info.tables.filter((t) => APP_TABLES.includes(t));
  const conflict = info.present === false && appPresent.length > 0;
  if (unexpected.length > 0) log(`note: other public tables present: ${unexpected.join(', ')}`);
  if (conflict) log('CONFLICT: application tables exist WITHOUT Prisma migration history.');

  if (CHECK_ONLY) {
    log('--check: no migrations or tests were run.');
    process.exit(0);
  }

  if (conflict && !ALLOW_MIGRATE) {
    fail(
      'Refusing to migrate: existing application tables have no Prisma migration history. ' +
        'Re-run with --migrate after confirming the project is intended for this backend. ' +
        'Nothing was modified.',
    );
  }

  const localMigrations = readdirSync(path.join(REPO_ROOT, 'prisma', 'migrations'), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const appliedNames = new Set(info.applied.filter((m) => m.ok).map((m) => m.migration_name));
  const pending = localMigrations.filter((name) => !appliedNames.has(name));

  if (pending.length === 0) {
    log('migration history already contains every committed migration; skipping deploy.');
  } else {
    log(`applying ${pending.length} pending migration(s) (prisma migrate deploy)...`);
    let deployed = false;
    for (let attempt = 1; attempt <= 3 && !deployed; attempt += 1) {
      const deploy = run('npx', ['prisma', 'migrate', 'deploy'], {
        env: { DATABASE_URL: process.env.DIRECT_URL, DIRECT_URL: process.env.DIRECT_URL },
      });
      if (deploy.status === 0) {
        deployed = true;
      } else {
        log(`prisma migrate deploy: attempt ${attempt}/3 failed; retrying...`);
        await sleep(3000 * attempt);
      }
    }
    if (!deployed) fail('prisma migrate deploy failed after retries.');
  }

  let after;
  try {
    after = await withRetry('post-migration inspection', inspect);
  } catch (err) {
    const diagnostic = classifyCloudError(err);
    fail(`Post-migration inspection failed (${diagnostic.code}). ${diagnostic.action}`);
  }
  log(`post-migration public tables: ${after.tables.length === 0 ? '(none)' : after.tables.join(', ')}`);
  for (const m of after.applied) log(`  applied: ${m.migration_name} (ok=${m.ok})`);
}

// ── 4. Cloud auth/separation/persistence tests (test harness only) ────────────
const testEnv = {
  CLOUD_TEST: '1',
  CLOUD_SUPABASE_URL: process.env.SUPABASE_URL,
  CLOUD_SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
};
if (!AUTH_ONLY) {
  testEnv.DATABASE_URL = process.env.DIRECT_URL;
  testEnv.DIRECT_URL = process.env.DIRECT_URL;
} else {
  testEnv.CLOUD_AUTH_ONLY = '1';
}
const adminKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SECRET_KEY ||
  process.env.CLOUD_SERVICE_ROLE_KEY;
if (process.env.CLOUD_TEST_EMAIL && process.env.CLOUD_TEST_PASSWORD) {
  testEnv.CLOUD_TEST_EMAIL = process.env.CLOUD_TEST_EMAIL;
  testEnv.CLOUD_TEST_PASSWORD = process.env.CLOUD_TEST_PASSWORD;
  log('valid-identity: designated account provided');
} else if (adminKey) {
  testEnv.CLOUD_SERVICE_ROLE_KEY = adminKey;
  log(
    'valid-identity: no designated account; will auto-create a disposable confirmed user ' +
      '(admin key used only to create/delete it, never for identity verification)',
  );
} else {
  log(
    'valid-identity: SKIPPED — add CLOUD_TEST_EMAIL/CLOUD_TEST_PASSWORD (designated account) ' +
      'or SUPABASE_SERVICE_ROLE_KEY (disposable auto-create) to .env.cloud',
  );
}

log(AUTH_ONLY ? 'running hosted AUTH-only tests...' : 'running hosted integration tests...');
const vitest = run('npx', ['vitest', 'run', 'tests/cloud-integration.test.ts'], { env: testEnv });
process.exit(vitest.status ?? 1);
