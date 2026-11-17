#!/usr/bin/env node
/**
 * Hosted (Render) API verification.
 *
 * Exercises the DEPLOYED HTTP API end-to-end: Classic + Time Attack sessions,
 * answer scoring/timing, hidden-answer omission, duplicate retries, stale
 * requests, credential rejection, CORS and rate-limit headers. It also polls
 * finalization. The game database is used only to (a) derive the correct choice
 * for a hidden pair and (b) delete the records this run created — never to
 * bypass the API under test.
 *
 * Safety:
 *   - Requires an EXPLICIT base URL (--base <url> or API_BASE_URL) so it can
 *     never silently hit a wrong target.
 *   - Refuses loopback unless --allow-local is passed.
 *   - Generated game tokens are never printed.
 *   - Records are uniquely identified and deleted at the end.
 *
 * Usage:
 *   node scripts/verify-deployed.mjs --base https://higherorlower-api.onrender.com
 *   npm run verify:deployed -- --base https://higherorlower-api.onrender.com
 *   npm run verify:deployed -- --base <url> --cold-start-timeout-ms 120000 \
 *     --expect-commit <sha>
 * Loads `.env.cloud` (process-local) for DB access only; `.env` is untouched.
 */
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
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
const EXPECT_COMMIT = argValue('--expect-commit');
const COLD_START_TIMEOUT_MS = Number(argValue('--cold-start-timeout-ms') ?? 120_000);
const ENV_FILE = path.join(REPO_ROOT, process.env.CLOUD_ENV_FILE || '.env.cloud');

if (!Number.isFinite(COLD_START_TIMEOUT_MS) || COLD_START_TIMEOUT_MS < 1_000) {
  process.stderr.write('[verify-deployed] ERROR: --cold-start-timeout-ms must be >= 1000.\n');
  process.exit(2);
}
if (EXPECT_COMMIT && !/^[0-9a-f]{7,40}$/i.test(EXPECT_COMMIT)) {
  process.stderr.write('[verify-deployed] ERROR: --expect-commit must be 7-40 hex characters.\n');
  process.exit(2);
}
const EXPECTED_COMMIT = EXPECT_COMMIT ? EXPECT_COMMIT.toLowerCase() : undefined;

if (!BASE) {
  process.stderr.write(
    '[verify-deployed] ERROR: pass an explicit API base URL, e.g.\n' +
      '  npm run verify:deployed -- --base https://higherorlower-api.onrender.com\n',
  );
  process.exit(2);
}
let baseUrl;
try {
  baseUrl = new URL(BASE).origin;
} catch {
  process.stderr.write('[verify-deployed] ERROR: --base is not a valid URL.\n');
  process.exit(2);
}
const host = new URL(baseUrl).hostname;
if ((host === 'localhost' || host === '127.0.0.1' || host === '::1') && !ALLOW_LOCAL) {
  process.stderr.write('[verify-deployed] ERROR: refusing loopback target without --allow-local.\n');
  process.exit(2);
}

const results = [];
const ok = (name, detail = '') => {
  results.push({ name, status: 'PASS' });
  process.stdout.write(`  ✓ ${name}${detail ? ` — ${detail}` : ''}\n`);
};
const bad = (name, detail = '') => {
  results.push({ name, status: 'FAIL', detail });
  process.stdout.write(`  ✗ ${name}${detail ? ` — ${detail}` : ''}\n`);
};
const skipped = (name, detail = '') => {
  results.push({ name, status: 'SKIP' });
  process.stdout.write(`  - ${name}${detail ? ` — ${detail}` : ''}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function request(pathname, { method = 'GET', token, body, headers = {}, timeoutMs = 30_000 } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json;
  const text = await res.text();
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text, headers: res.headers };
}

const createdSessionIds = [];
let prisma;

async function db() {
  if (!prisma) {
    if (!existsSync(ENV_FILE)) throw new Error(`${path.basename(ENV_FILE)} not found (needed for correct-answer lookup + cleanup)`);
    process.loadEnvFile(ENV_FILE);
    const { PrismaClient } = await import('@prisma/client');
    prisma = new PrismaClient({ datasourceUrl: process.env.DIRECT_URL || process.env.DATABASE_URL });
  }
  return prisma;
}

async function correctChoice(leftId, rightId) {
  const p = await db();
  const items = await p.playsetItem.findMany({ where: { id: { in: [leftId, rightId] } } });
  const l = items.find((i) => i.id === leftId);
  const r = items.find((i) => i.id === rightId);
  if (!l || !r) throw new Error('could not resolve pair values from the database');
  return Number(r.value) > Number(l.value) ? 'HIGHER' : 'LOWER';
}

async function createSession(playsetId, mode) {
  const res = await request('/api/v1/sessions', { method: 'POST', body: { playsetId, mode } });
  if (res.status !== 201 || !res.json?.sessionId || !res.json?.gameToken) {
    throw new Error(`session create failed (HTTP ${res.status})`);
  }
  createdSessionIds.push(res.json.sessionId);
  return res.json;
}

const FORBIDDEN = ['correctChoice', 'snapshot', 'hostTokenHash', 'seed', '"value"'];

function assertHidden(state, label) {
  const raw = JSON.stringify(state);
  const right = state.right ?? {};
  const problems = [];
  if ('displayValue' in right) problems.push('right.displayValue present');
  if ('value' in right) problems.push('right.value present');
  for (const key of FORBIDDEN) if (raw.includes(key)) problems.push(`payload contains ${key}`);
  if (!state.left || !('displayValue' in state.left)) problems.push('left.displayValue missing');
  if (problems.length) bad(`${label}: hidden-answer omission`, problems.join('; '));
  else ok(`${label}: hidden-answer omission`);
}

async function main() {
  process.stdout.write(`[verify-deployed] target: ${baseUrl}\n`);

  // 1. Health / readiness (+ cold-start timing).
  const t0 = Date.now();
  const health = await request('/api/v1/health', { timeoutMs: COLD_START_TIMEOUT_MS });
  const coldMs = Date.now() - t0;
  health.status === 200 && health.json?.status === 'ok'
    ? ok('GET /health', `HTTP 200 (first request ${coldMs}ms)`)
    : bad('GET /health', `HTTP ${health.status}`);
  const ready = await request('/api/v1/ready', { timeoutMs: 90_000 });
  ready.status === 200 && ready.json?.status === 'ready'
    ? ok('GET /ready', 'HTTP 200')
    : bad('GET /ready', `HTTP ${ready.status}`);

  // 2. Safe build identity.
  const version = await request('/api/v1/version');
  const build = version.json ?? {};
  const buildRaw = JSON.stringify(build).toLowerCase();
  const buildProblems = [];
  if (version.status !== 200) buildProblems.push(`HTTP ${version.status}`);
  if (build.service !== 'higher-or-lower-api') buildProblems.push('service mismatch');
  if (typeof build.version !== 'string' || build.version.length === 0) buildProblems.push('version missing');
  if (typeof build.node !== 'string' || build.node.length === 0) buildProblems.push('node missing');
  if (build.commit !== 'unknown' && !/^[0-9a-f]{7,40}$/.test(build.commit ?? '')) {
    buildProblems.push('commit malformed');
  }
  for (const forbidden of ['database_url', 'supabase', 'tmdb', 'token', 'secret', 'password']) {
    if (buildRaw.includes(forbidden)) buildProblems.push(`leaks ${forbidden}`);
  }
  const commitMatches = EXPECTED_COMMIT
    ? typeof build.commit === 'string' &&
      (EXPECTED_COMMIT.length >= 40
        ? build.commit === EXPECTED_COMMIT
        : build.commit.startsWith(EXPECTED_COMMIT))
    : true;
  if (!commitMatches) {
    buildProblems.push(`expected ${EXPECTED_COMMIT}, got ${build.commit ?? 'missing'}`);
  }
  buildProblems.length === 0
    ? ok('GET /version', `${build.version} (${build.commitShort ?? 'unknown'})`)
    : bad('GET /version', buildProblems.join('; '));

  // 3. Category catalog.
  const categories = await request('/api/v1/categories');
  categories.status === 200 && categories.json?.total === 11 &&
  Array.isArray(categories.json?.categories) && categories.json.categories.length === 11
    ? ok('GET /categories', '11 categories')
    : bad('GET /categories', `HTTP ${categories.status} total=${categories.json?.total}`);

  // 4. Staging content.
  const playsets = await request('/api/v1/playsets?limit=10');
  const list = playsets.json?.playsets ?? [];
  if (list.length >= 1) ok('GET /playsets', `${playsets.json.total} playset(s)`);
  else return bad('GET /playsets', 'no playable content (seed staging first)');
  const playsetId = list[0].id;

  // 5. Guest room lifecycle.
  process.stdout.write('\n[Rooms]\n');
  const hostRoom = await request('/api/v1/rooms', {
    method: 'POST',
    body: { playsetId, nickname: 'VerifyHost', mode: 'PVP_SPEED' },
  });
  const room = hostRoom.json ?? {};
  if (hostRoom.status !== 201 || !room.sessionId || !room.roomCode || !room.gameToken) {
    bad('POST /rooms', `HTTP ${hostRoom.status}`);
  } else {
    createdSessionIds.push(room.sessionId);
    ok('POST /rooms', `room ${room.roomCode}`);
    const joined = await request('/api/v1/rooms/join', {
      method: 'POST',
      body: { code: room.roomCode, nickname: 'VerifyGuest' },
    });
    joined.status === 200 && joined.json?.sessionId === room.sessionId
      ? ok('POST /rooms/join', 'guest joined')
      : bad('POST /rooms/join', `HTTP ${joined.status}`);
    const guestToken = joined.json?.gameToken;

    const started = await request(`/api/v1/rooms/${room.sessionId}/start`, {
      method: 'POST',
      token: room.gameToken,
    });
    started.status === 200 && started.json?.status === 'RUNNING'
      ? ok('Room start', 'status RUNNING')
      : bad('Room start', `HTTP ${started.status} status=${started.json?.status}`);

    const guestState = guestToken
      ? await request(`/api/v1/rooms/${room.sessionId}`, { token: guestToken })
      : { status: 0, json: {} };
    guestState.status === 200 && guestState.json?.you?.nickname === 'VerifyGuest'
      ? ok('Room reconnect state', 'same guest participant')
      : bad('Room reconnect state', `HTTP ${guestState.status}`);
    const guestActorId = guestState.json?.you?.actorId;

    const kicked = guestActorId
      ? await request(`/api/v1/rooms/${room.sessionId}/kick`, {
          method: 'POST',
          token: room.gameToken,
          body: { actorId: guestActorId },
        })
      : { status: 0, json: {} };
    kicked.status === 200
      ? ok('Room kick', 'guest removed')
      : bad('Room kick', `HTTP ${kicked.status}`);

    const revoked = guestToken
      ? await request(`/api/v1/rooms/${room.sessionId}`, { token: guestToken })
      : { status: 0, json: {} };
    revoked.status === 401
      ? ok('Kicked credential revoked', 'HTTP 401')
      : bad('Kicked credential revoked', `HTTP ${revoked.status}`);

    const ended = await request(`/api/v1/rooms/${room.sessionId}/end`, {
      method: 'POST',
      token: room.gameToken,
    });
    ended.status === 200 && ended.json?.status === 'CANCELLED'
      ? ok('Room end', 'status CANCELLED')
      : bad('Room end', `HTTP ${ended.status} status=${ended.json?.status}`);
  }

  // 6. Classic flow.
  process.stdout.write('\n[Classic]\n');
  const classic = await createSession(playsetId, 'CLASSIC');
  let state = classic.state;
  assertHidden(state, 'Classic');
  {
    const choice = await correctChoice(state.left.id, state.right.id);
    const q1 = state.questionId;
    const a1 = await request(`/api/v1/sessions/${classic.sessionId}/answers`, {
      method: 'POST', token: classic.gameToken,
      body: { questionId: q1, choice, requestId: 'v1' },
    });
    a1.status === 200 && a1.json?.correct === true && a1.json?.score === 1
      ? ok('Classic correct answer', `score=${a1.json.score}`)
      : bad('Classic correct answer', `HTTP ${a1.status} correct=${a1.json?.correct}`);

    const revealMs = a1.json?.revealEndsAt && a1.json?.serverNow ? a1.json.revealEndsAt - a1.json.serverNow : null;
    revealMs !== null && Math.abs(revealMs - 1500) <= 400
      ? ok('Classic reveal timing', `~${revealMs}ms`)
      : bad('Classic reveal timing', `revealEndsAt-serverNow=${revealMs}`);

    const dup = await request(`/api/v1/sessions/${classic.sessionId}/answers`, {
      method: 'POST', token: classic.gameToken,
      body: { questionId: q1, choice, requestId: 'v1' },
    });
    dup.status === 200 && dup.json?.score === 1
      ? ok('Classic duplicate retry (same requestId)', 'cached, no double score')
      : bad('Classic duplicate retry', `HTTP ${dup.status} score=${dup.json?.score}`);

    await sleep(1700);
    const next = await request(`/api/v1/sessions/${classic.sessionId}`, { token: classic.gameToken });
    state = next.json;
    state.questionId !== q1 && state.score === 1
      ? ok('Classic reveal progression', 'advanced to next question')
      : bad('Classic reveal progression', `q=${state.questionId === q1 ? 'same' : 'new'} score=${state.score}`);

    const stale = await request(`/api/v1/sessions/${classic.sessionId}/answers`, {
      method: 'POST', token: classic.gameToken,
      body: { questionId: q1, choice: 'HIGHER', requestId: 'v-stale' },
    });
    stale.status === 409
      ? ok('Classic stale question rejected', `HTTP 409 ${stale.json?.code ?? ''}`)
      : bad('Classic stale question rejected', `HTTP ${stale.status}`);

    const c2 = await correctChoice(state.left.id, state.right.id);
    const wrong = c2 === 'HIGHER' ? 'LOWER' : 'HIGHER';
    const a2 = await request(`/api/v1/sessions/${classic.sessionId}/answers`, {
      method: 'POST', token: classic.gameToken,
      body: { questionId: state.questionId, choice: wrong, requestId: 'v2' },
    });
    a2.status === 200 && a2.json?.correct === false && a2.json?.eliminated === true && a2.json?.status === 'FINISHED'
      ? ok('Classic wrong answer is terminal', 'eliminated, status FINISHED')
      : bad('Classic wrong answer is terminal', `HTTP ${a2.status} ${JSON.stringify(a2.json)?.slice(0, 120)}`);

    await sleep(1700);
    const finalState = await request(`/api/v1/sessions/${classic.sessionId}`, { token: classic.gameToken });
    finalState.json?.phase === 'FINISHED'
      ? ok('Classic terminal phase', 'phase FINISHED after reveal')
      : bad('Classic terminal phase', `phase=${finalState.json?.phase}`);

    let results = null;
    for (let i = 0; i < 12; i += 1) {
      const r = await request(`/api/v1/sessions/${classic.sessionId}/results`, { token: classic.gameToken });
      results = r.json;
      if (results?.status === 'FINISHED') break;
      await sleep(300);
    }
    results?.status === 'FINISHED' && results?.eliminated === true
      ? ok('Classic results finalized', `score=${results.score}`)
      : bad('Classic results finalized', `status=${results?.status}`);
  }

  // 7. Credential rejection.
  const noAuth = await request(`/api/v1/sessions/${classic.sessionId}`);
  noAuth.status === 401 ? ok('Missing token rejected', 'HTTP 401') : bad('Missing token rejected', `HTTP ${noAuth.status}`);
  const wrongAuth = await request(`/api/v1/sessions/${classic.sessionId}`, { token: 'a'.repeat(64) });
  wrongAuth.status === 403 ? ok('Foreign token rejected', 'HTTP 403') : bad('Foreign token rejected', `HTTP ${wrongAuth.status}`);

  // 8. Time Attack flow.
  process.stdout.write('\n[Time Attack]\n');
  const ta = await createSession(playsetId, 'TIME_ATTACK');
  state = ta.state;
  assertHidden(state, 'Time Attack');
  {
    const choice = await correctChoice(state.left.id, state.right.id);
    const a1 = await request(`/api/v1/sessions/${ta.sessionId}/answers`, {
      method: 'POST', token: ta.gameToken,
      body: { questionId: state.questionId, choice, requestId: 'ta1' },
    });
    // Measure at the answer's ACCEPTANCE time (both sides use the receipt's
    // serverNow) so network latency cannot leak into the +3s bonus.
    const acceptedAt = a1.json?.serverNow;
    const gained =
      a1.json?.expiresAt !== undefined && acceptedAt !== undefined
        ? a1.json.expiresAt - acceptedAt - Math.max(0, state.expiresAt - acceptedAt)
        : null;
    a1.status === 200 && a1.json?.correct === true && gained !== null && Math.abs(gained - 3000) <= 50
      ? ok('TA correct adds 3s', `+${gained}ms remaining (at acceptance)`)
      : bad('TA correct adds 3s', `HTTP ${a1.status} gained=${gained}`);

    await sleep(1000);
    await request(`/api/v1/sessions/${ta.sessionId}`, { token: ta.gameToken });

    // Drive expiry with wrong answers (-5s each).
    let terminal = null;
    for (let i = 0; i < 16 && !terminal; i += 1) {
      const s = await request(`/api/v1/sessions/${ta.sessionId}`, { token: ta.gameToken });
      if (s.json?.status === 'FINISHED' || s.json?.phase === 'FINISHED') { terminal = 'expired'; break; }
      if (s.json?.phase !== 'AWAITING_ANSWER') { await sleep(600); continue; }
      const c = await correctChoice(s.json.left.id, s.json.right.id);
      const r = await request(`/api/v1/sessions/${ta.sessionId}/answers`, {
        method: 'POST', token: ta.gameToken,
        body: { questionId: s.json.questionId, choice: c === 'HIGHER' ? 'LOWER' : 'HIGHER', requestId: `ta-w${i}` },
      });
      if (r.json?.status === 'FINISHED' || r.status === 409) terminal = 'expired';
      await sleep(600);
    }
    terminal
      ? ok('TA expiry ends the run', 'reached FINISHED via −5s penalties')
      : bad('TA expiry ends the run', 'still running after 16 wrong answers');
  }

  // 9. Explicit end + results.
  const endS = await createSession(playsetId, 'CLASSIC');
  const ended = await request(`/api/v1/sessions/${endS.sessionId}/end`, { method: 'POST', token: endS.gameToken });
  ended.status === 200 && ended.json?.status === 'FINISHED'
    ? ok('POST /end is terminal', 'status FINISHED')
    : bad('POST /end is terminal', `HTTP ${ended.status} status=${ended.json?.status}`);
  let endResults = null;
  for (let i = 0; i < 12; i += 1) {
    const r = await request(`/api/v1/sessions/${endS.sessionId}/results`, { token: endS.gameToken });
    endResults = r.json;
    if (endResults?.status === 'FINISHED') break;
    await sleep(300);
  }
  endResults?.status === 'FINISHED'
    ? ok('Ended session results finalized')
    : bad('Ended session results finalized', `status=${endResults?.status}`);

  // 10. CORS (bounded) and rate-limit headers.
  process.stdout.write('\n[Edge]\n');
  const cors = await request('/api/v1/health', { headers: { origin: 'https://not-allowed.example' } });
  cors.status === 403
    ? ok('Disallowed CORS origin rejected', 'HTTP 403')
    : bad('Disallowed CORS origin rejected', `HTTP ${cors.status}`);
  const limited = await request('/api/v1/health');
  limited.headers.get('ratelimit-limit')
    ? ok('Rate-limit headers present', `limit=${limited.headers.get('ratelimit-limit')}`)
    : bad('Rate-limit headers present');
}

// ── Run + scoped cleanup ──────────────────────────────────────────────────────
try {
  await main();
} catch (err) {
  bad('verification run', String(err?.message ?? err).slice(0, 160));
} finally {
  try {
    if (createdSessionIds.length > 0) {
      const p = await db();
      await p.gameResult.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
      await p.gameSession.deleteMany({ where: { id: { in: createdSessionIds } } });
      process.stdout.write(`[verify-deployed] cleaned up ${createdSessionIds.length} test session(s)\n`);
    }
  } catch (err) {
    process.stdout.write(`[verify-deployed] cleanup skipped: ${String(err?.message ?? err).slice(0, 80)}\n`);
  }
  if (prisma) await prisma.$disconnect();
}

const passed = results.filter((r) => r.status === 'PASS').length;
const failed = results.filter((r) => r.status === 'FAIL').length;
const skip = results.filter((r) => r.status === 'SKIP').length;
process.stdout.write(`\n[verify-deployed] ${passed} passed, ${failed} failed, ${skip} skipped\n`);
process.exit(failed > 0 ? 1 : 0);
