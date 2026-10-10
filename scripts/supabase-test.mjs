#!/usr/bin/env node
/**
 * Local Supabase integration-test runner (backend-only).
 *
 * Brings up the REAL Docker-based Supabase local stack (Auth + PostgreSQL only,
 * via supabase/config.toml), applies the committed Prisma migrations to an
 * isolated database, runs the integration tests against the live local Auth
 * server, and stops the stack again unless asked to keep it.
 *
 * Safety:
 *   - Refuses to run against anything that looks hosted (supabase.co / non-loopback).
 *   - Only ever uses `prisma migrate deploy` (never `migrate dev`/`db push`/`reset`).
 *   - Creates/drops ONLY the isolated test database `higherlower_supabase_test`.
 *   - Never stops or resets unrelated containers (e.g. higherlower_dev_db).
 *   - Never prints keys/passwords; secrets are passed to child processes via env.
 *
 * Usage:
 *   node scripts/supabase-test.mjs [--check] [--reset] [--keep]
 *
 *   --check  Verify prerequisites (Docker daemon, pinned CLI, config) and exit.
 *   --reset  Drop and recreate ONLY the isolated test database (guarded), then exit.
 *   --keep   Leave the local Supabase stack running after the tests.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_ID = 'higherlower-supabase-test';
const TEST_DB = 'higherlower_supabase_test';
const CONFIG_PATH = path.join(REPO_ROOT, 'supabase', 'config.toml');

const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has('--check');
const RESET_ONLY = args.has('--reset');
const KEEP = args.has('--keep');

function log(msg) {
  process.stdout.write(`[supabase-test] ${msg}\n`);
}
function fail(msg) {
  process.stderr.write(`[supabase-test] ERROR: ${msg}\n`);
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

function cli(args_, opts = {}) {
  const bin = path.join(REPO_ROOT, 'node_modules', '.bin', 'supabase');
  const cmd = existsSync(bin) ? bin : 'npx';
  const cmdArgs = existsSync(bin) ? args_ : ['supabase', ...args_];
  return run(cmd, cmdArgs, opts);
}

/** Reject any non-local / hosted target before we touch a database. */
function guardLocalUrl(raw, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(`${label} is not a valid URL.`);
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (!loopback) {
    fail(
      `${label} points at "${host}", which is not loopback. Refusing to run ` +
        `migrations or cleanup against a non-local target.`,
    );
  }
  if (host.endsWith('supabase.co') || host.endsWith('supabase.in') || host.endsWith('supabase.com')) {
    fail(`${label} looks hosted. This runner is local-only.`);
  }
  return url;
}

function requireDocker() {
  const r = run('docker', ['info', '--format', '{{.ServerVersion}}'], { capture: true });
  if (r.status !== 0) {
    const detail = (r.stderr || r.error?.message || 'unknown error').trim();
    fail(`Docker daemon is not reachable: ${detail}`);
  }
  return (r.stdout || '').trim();
}

function requireCli() {
  if (!existsSync(CONFIG_PATH)) fail(`Missing ${path.relative(REPO_ROOT, CONFIG_PATH)}.`);
  const r = cli(['--version'], { capture: true });
  if (r.status !== 0) {
    fail(
      'The Supabase CLI binary is not available. Install the pinned version:\n' +
        '  npm ci            # installs supabase@2.120.0 + its platform binary\n' +
        'If the platform binary package was skipped (offline/flaky registry), install it:\n' +
        '  npm i -D @supabase/cli-linux-x64@2.120.0   # adjust to your platform',
    );
  }
  return (r.stdout || '').trim().split('\n').pop();
}

function stackRunning() {
  return cli(['status'], { capture: true }).status === 0;
}

function statusEnv() {
  const r = cli(['status', '-o', 'env'], { capture: true });
  if (r.status !== 0) fail('Could not read local Supabase status.');
  const env = {};
  for (const line of (r.stdout || '').split('\n')) {
    const m = /^([A-Z0-9_]+)="?(.*?)"?$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  return env;
}

function dbContainerName() {
  const r = run(
    'docker',
    ['ps', '--filter', `name=supabase_db_${PROJECT_ID}`, '--format', '{{.Names}}'],
    { capture: true },
  );
  const name = (r.stdout || '').trim().split('\n')[0];
  if (!name) fail(`Supabase db container for project "${PROJECT_ID}" was not found.`);
  return name;
}

function psql(container, sql, db = 'postgres') {
  return run('docker', ['exec', container, 'psql', '-U', 'postgres', '-d', db, '-tAc', sql], {
    capture: true,
  });
}

function ensureTestDatabase() {
  const container = dbContainerName();
  const exists = psql(container, `SELECT 1 FROM pg_database WHERE datname='${TEST_DB}'`);
  if ((exists.stdout || '').trim() === '1') {
    log(`isolated test database "${TEST_DB}" already exists.`);
    return;
  }
  log(`creating isolated test database "${TEST_DB}"...`);
  const created = psql(container, `CREATE DATABASE ${TEST_DB}`);
  if (created.status !== 0) fail(`Could not create test database: ${created.stderr?.trim()}`);
}

function dropTestDatabase() {
  const container = dbContainerName();
  log(`dropping ONLY the isolated test database "${TEST_DB}"...`);
  const dropped = psql(container, `DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  if (dropped.status !== 0) fail(`Could not drop test database: ${dropped.stderr?.trim()}`);
}

function testDatabaseUrl(statusDbUrl) {
  const url = new URL(statusDbUrl);
  guardLocalUrl(statusDbUrl, 'Supabase status DB_URL');
  url.pathname = `/${TEST_DB}`;
  return url.toString();
}

// ── Prerequisite check ────────────────────────────────────────────────────────
const dockerVersion = requireDocker();
const cliVersion = requireCli();
log(`docker=${dockerVersion}`);
log(`supabase CLI=${cliVersion}`);
log(`config=${path.relative(REPO_ROOT, CONFIG_PATH)} (project ${PROJECT_ID})`);

if (CHECK_ONLY) {
  log('prerequisites OK (--check).');
  process.exit(0);
}

// ── Reset (scoped) ────────────────────────────────────────────────────────────
if (RESET_ONLY) {
  if (!stackRunning()) fail('Local Supabase stack is not running; start it first.');
  dropTestDatabase();
  ensureTestDatabase();
  log('scoped reset complete.');
  process.exit(0);
}

// ── Start ─────────────────────────────────────────────────────────────────────
const wasRunning = stackRunning();
if (wasRunning) {
  log('local Supabase stack already running; reusing it.');
} else {
  log('starting local Supabase (Auth + PostgreSQL only)...');
  const started = cli(['start']);
  if (started.status !== 0) fail('supabase start failed.');
}

const status = statusEnv();
for (const key of ['API_URL', 'ANON_KEY', 'SERVICE_ROLE_KEY', 'DB_URL']) {
  if (!status[key]) fail(`Local Supabase status did not expose ${key}.`);
}
guardLocalUrl(status.API_URL, 'SUPABASE API_URL');
const testUrl = testDatabaseUrl(status.DB_URL);
guardLocalUrl(testUrl, 'TEST DATABASE_URL');
log(`local API ${status.API_URL} (anon/service keys loaded, redacted)`);

ensureTestDatabase();

// ── Migrations (deploy only) ──────────────────────────────────────────────────
log('applying committed Prisma migrations to the isolated test database...');
const migrate = run('npx', ['prisma', 'migrate', 'deploy'], {
  env: { DATABASE_URL: testUrl, DIRECT_URL: testUrl },
});
if (migrate.status !== 0) fail('prisma migrate deploy failed.');

// ── Integration tests ─────────────────────────────────────────────────────────
log('running local-Supabase integration tests...');
const vitest = run('npx', ['vitest', 'run', 'tests/supabase-integration.test.ts'], {
  env: {
    DATABASE_URL: testUrl,
    DIRECT_URL: testUrl,
    SUPABASE_TEST: '1',
    SUPABASE_TEST_URL: status.API_URL,
    SUPABASE_TEST_ANON_KEY: status.ANON_KEY,
    SUPABASE_TEST_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
  },
});

// ── Stop (only if we started it) ──────────────────────────────────────────────
if (!wasRunning && !KEEP) {
  log('stopping the local Supabase stack...');
  cli(['stop', '--no-backup']);
} else {
  log(`leaving the local Supabase stack running (${KEEP ? '--keep' : 'was already running'}).`);
}

process.exit(vitest.status ?? 1);
