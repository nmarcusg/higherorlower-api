#!/usr/bin/env node
/**
 * Deployed creator CRUD verification.
 *
 * Requires a designated Supabase test account. It signs in through Supabase Auth,
 * then exercises the owner-scoped creator routes on an explicit deployed API.
 * Cleanup deletes only the playset this run created; the API archive endpoint is
 * not a delete.
 *
 * Usage:
 *   npm run verify:creator -- --base https://higherorlower-api.onrender.com
 *
 * Credentials and database cleanup use `.env.cloud` (or CLOUD_ENV_FILE). If the
 * designated account or database URL is absent, the check exits with code 2 and
 * never claims a pass.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const argValue = (name) => {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const BASE = argValue('--base') || process.env.API_BASE_URL;
const ALLOW_LOCAL = argv.includes('--allow-local');
const ENV_FILE = path.join(REPO_ROOT, process.env.CLOUD_ENV_FILE || '.env.cloud');

if (!BASE) {
  process.stderr.write(
    '[verify-creator] ERROR: pass an explicit base URL, e.g.\n' +
      '  npm run verify:creator -- --base https://higherorlower-api.onrender.com\n',
  );
  process.exit(2);
}

let baseUrl;
try {
  baseUrl = new URL(BASE).origin;
} catch {
  process.stderr.write('[verify-creator] ERROR: --base is not a valid URL.\n');
  process.exit(2);
}
const host = new URL(baseUrl).hostname;
if ((host === 'localhost' || host === '127.0.0.1' || host === '::1') && !ALLOW_LOCAL) {
  process.stderr.write('[verify-creator] ERROR: refusing loopback target without --allow-local.\n');
  process.exit(2);
}

if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const missing = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'CLOUD_TEST_EMAIL',
  'CLOUD_TEST_PASSWORD',
].filter((key) => !process.env[key]);
const dbUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
if (!dbUrl) missing.push('DIRECT_URL (or DATABASE_URL) for scoped cleanup');

if (missing.length > 0) {
  process.stderr.write(
    `[verify-creator] SKIP: not configured. Missing ${missing.join(', ')}.\n` +
      'Set a designated Supabase test account and database URL in .env.cloud.\n',
  );
  process.exit(2);
}

const results = [];
const ok = (name, detail = '') => {
  results.push({ status: 'PASS' });
  process.stdout.write(`  ✓ ${name}${detail ? ` — ${detail}` : ''}\n`);
};
const bad = (name, detail = '') => {
  results.push({ status: 'FAIL', detail });
  process.stdout.write(`  ✗ ${name}${detail ? ` — ${detail}` : ''}\n`);
};

async function request(pathname, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

const { createClient } = await import('@supabase/supabase-js');
const { PrismaClient } = await import('@prisma/client');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
  email: process.env.CLOUD_TEST_EMAIL,
  password: process.env.CLOUD_TEST_PASSWORD,
});
if (authError || !authData.session?.access_token) {
  process.stderr.write(
    `[verify-creator] ERROR: Supabase sign-in failed (${authError?.status ?? 'unknown'}).\n`,
  );
  process.exit(1);
}

const token = authData.session.access_token;
const prisma = new PrismaClient({ datasourceUrl: dbUrl });
let createdId;

const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const createBody = {
  title: `Deployed verify ${stamp}`,
  description: 'Temporary creator-CRUD verification set.',
  metricName: 'Test metric',
  metricUnit: 'units',
  visibility: 'PRIVATE',
  items: [1, 2, 3, 4, 5].map((value) => ({
    name: `Item ${value} ${stamp}`,
    value,
    sourceLabel: 'verify-creator-deployed',
  })),
};

function publicPayloadHasNumericValue(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((entry) => publicPayloadHasNumericValue(entry, seen));
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'value' && typeof entry === 'number') return true;
    if (publicPayloadHasNumericValue(entry, seen)) return true;
  }
  return false;
}

try {
  process.stdout.write(`[verify-creator] target: ${baseUrl}\n`);

  const unauth = await request('/api/v1/me/playsets');
  unauth.status === 401
    ? ok('Missing creator token rejected', 'HTTP 401')
    : bad('Missing creator token rejected', `HTTP ${unauth.status}`);

  const created = await request('/api/v1/me/playsets', { method: 'POST', token, body: createBody });
  if (created.status !== 201 || !created.json?.id) {
    bad('Create draft', `HTTP ${created.status} ${created.json?.code ?? ''}`);
    throw new Error('create failed');
  }
  createdId = created.json.id;
  created.json.status === 'DRAFT' && created.json.visibility === 'PRIVATE'
    ? ok('Create draft', 'PRIVATE / DRAFT')
    : bad('Create draft', `status=${created.json.status} visibility=${created.json.visibility}`);

  const ownerView = await request(`/api/v1/me/playsets/${createdId}`, { token });
  ownerView.status === 200 && Array.isArray(ownerView.json?.items) && ownerView.json.items.length === 5
    ? ok('Owner detail includes items')
    : bad('Owner detail includes items', `HTTP ${ownerView.status}`);

  const updateBody = {
    ...createBody,
    visibility: 'PUBLIC',
    expectedRevision: ownerView.json.revision,
    items: ownerView.json.items.map((item) => ({
      id: item.id,
      name: item.name,
      value: item.value,
      displayValue: item.displayValue,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear,
    })),
  };
  const updated = await request(`/api/v1/me/playsets/${createdId}`, {
    method: 'PUT',
    token,
    body: updateBody,
  });
  updated.status === 200 && updated.json?.revision === ownerView.json.revision + 1
    ? ok('Update with expectedRevision')
    : bad('Update with expectedRevision', `HTTP ${updated.status} revision=${updated.json?.revision}`);

  const published = await request(`/api/v1/me/playsets/${createdId}/publish`, {
    method: 'POST',
    token,
    body: { expectedRevision: updated.json?.revision },
  });
  published.status === 200 && published.json?.status === 'PUBLISHED'
    ? ok('Publish')
    : bad('Publish', `HTTP ${published.status} status=${published.json?.status}`);

  const publicDetail = await request(`/api/v1/playsets/${createdId}`);
  publicDetail.status === 200 && !publicPayloadHasNumericValue(publicDetail.json)
    ? ok('Public detail contains no numeric values')
    : bad(
        'Public detail contains no numeric values',
        `HTTP ${publicDetail.status} numeric=${publicPayloadHasNumericValue(publicDetail.json)}`,
      );

  const unpublished = await request(`/api/v1/me/playsets/${createdId}/unpublish`, {
    method: 'POST',
    token,
    body: { expectedRevision: published.json?.revision },
  });
  unpublished.status === 200 && unpublished.json?.status === 'DRAFT'
    ? ok('Unpublish')
    : bad('Unpublish', `HTTP ${unpublished.status} status=${unpublished.json?.status}`);

  const archived = await request(`/api/v1/me/playsets/${createdId}/archive`, {
    method: 'POST',
    token,
    body: { expectedRevision: unpublished.json?.revision },
  });
  archived.status === 200 && archived.json?.status === 'ARCHIVED'
    ? ok('Archive')
    : bad('Archive', `HTTP ${archived.status} status=${archived.json?.status}`);
} catch (err) {
  if (results.every((entry) => entry.status !== 'FAIL')) {
    bad('creator verification run', String(err?.message ?? err).slice(0, 160));
  }
} finally {
  if (createdId) {
    try {
      await prisma.playset.deleteMany({ where: { id: createdId } });
      process.stdout.write(`[verify-creator] cleaned up playset ${createdId}\n`);
    } catch (err) {
      process.stdout.write(
        `[verify-creator] cleanup failed for ${createdId}: ${String(err?.message ?? err).slice(0, 80)}\n`,
      );
    }
  }
  await prisma.$disconnect();
  await supabase.auth.signOut().catch(() => undefined);
}

const passed = results.filter((entry) => entry.status === 'PASS').length;
const failed = results.filter((entry) => entry.status === 'FAIL').length;
process.stdout.write(`\n[verify-creator] ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
