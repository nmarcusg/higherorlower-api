#!/usr/bin/env node
/**
 * Two-client QA for the multiplayer wire protocol.
 *
 * Covers the two checklist items that need two participants:
 *   D5  host sees a joiner without refreshing
 *   F4/F5 host rematch creates a successor lobby and the guest follows it
 *
 * It drives the same HTTP + Socket.IO surface the browser uses, so it proves the
 * server contract and the event payloads. Browser-only concerns (sessionStorage
 * swapping, rendering) still need a human pass.
 *
 * Usage: node scripts/qa-two-client.mjs [--base URL] [--playset ID]
 */
import { io } from 'socket.io-client';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const BASE = (argValue('--base') || 'https://higherorlower-api.onrender.com').replace(/\/$/, '');
const PLAYSET = argValue('--playset') || 'system-movies';
const WAIT_MS = Number(argValue('--timeout-ms') || 20_000);

const results = [];
function check(id, label, ok, detail = '') {
  results.push({ id, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${label}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json };
}

function connect(credential) {
  return io(BASE, {
    auth: { sessionId: credential.sessionId, gameToken: credential.gameToken },
    transports: ['websocket', 'polling'],
    reconnection: false,
    forceNew: true,
    timeout: 20_000,
  });
}

function waitFor(socket, predicate, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('room:state', onState);
      reject(new Error(`timeout waiting for ${label}`));
    }, WAIT_MS);
    function onState(state) {
      if (!predicate(state)) return;
      clearTimeout(timer);
      socket.off('room:state', onState);
      resolve(state);
    }
    socket.on('room:state', onState);
  });
}

const host = (await request('/api/v1/rooms', {
  method: 'POST',
  body: { playsetId: PLAYSET, nickname: 'QAHost', mode: 'PVP_SPEED', roundCount: 5, answerTimeSeconds: 3 },
})).json;
if (!host?.sessionId) throw new Error('room creation failed');
console.log(`room ${host.roomCode} (${host.sessionId})`);

const hostSocket = connect(host);
hostSocket.on('room:error', (err) => console.log('host socket error:', err?.code ?? err));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('host attach timeout')), WAIT_MS);
  hostSocket.once('room:attached', () => { clearTimeout(timer); resolve(); });
});

// ── D5: host sees the joiner over the socket ─────────────────────────────────
const joinedAt = Date.now();
// Subscribe before the join request: the broadcast can land before the HTTP
// response resolves, and socket.io does not replay missed events.
const joinerSeen = waitFor(hostSocket, (s) => (s?.players?.length ?? 0) >= 2, 'host room:state with 2 players')
  .then((state) => ({ ok: true, state }))
  .catch((error) => ({ ok: false, error }));
const guest = (await request('/api/v1/rooms/join', { method: 'POST', body: { code: host.roomCode, nickname: 'QAGuest' } })).json;
const seen = await joinerSeen;
if (seen.ok) {
  check('D5', 'host receives joiner without polling', true, `${Date.now() - joinedAt} ms, players=${seen.state.players.length}`);
} else {
  check('D5', 'host receives joiner without polling', false, seen.error.message);
}

const guestSocket = connect(guest);
guestSocket.on('room:error', (err) => console.log('guest socket error:', err?.code ?? err));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('guest attach timeout')), WAIT_MS);
  guestSocket.once('room:attached', () => { clearTimeout(timer); resolve(); });
});

// ── play a short match to FINISHED ───────────────────────────────────────────
const answer = (socket, state, choice) => new Promise((resolve) => {
  socket.emit('room:answer', { questionId: state.question.id, choice, requestId: crypto.randomUUID() },
    (ack) => resolve(ack));
});

let latestHost = null;
hostSocket.on('room:state', (state) => { latestHost = state; });
guestSocket.on('room:state', () => {});
await request(`/api/v1/rooms/${host.sessionId}/start`, { method: 'POST', token: host.gameToken });

const deadline = Date.now() + 120_000;
let rounds = 0;
while (Date.now() < deadline) {
  const state = latestHost;
  if (state?.status === 'FINISHED') break;
  if (state?.phase === 'QUESTION' && state.question?.id) {
    await answer(hostSocket, state, 'HIGHER');
    await answer(guestSocket, state, 'LOWER');
    rounds += 1;
  }
  await sleep(400);
}
check('F0', 'match reaches FINISHED', latestHost?.status === 'FINISHED', `${rounds} answer pairs, status=${latestHost?.status}`);

// ── F4/F5: rematch successor + guest notification ────────────────────────────
const rematchEvent = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('guest never received room:rematch')), WAIT_MS);
  guestSocket.once('room:rematch', (event) => { clearTimeout(timer); resolve(event); });
});
const rematch = await request(`/api/v1/rooms/${host.sessionId}/rematch`, { method: 'POST', token: host.gameToken });
check('F4', 'host rematch returns a lobby', rematch.status === 200 && rematch.json?.status === 'LOBBY',
  `HTTP ${rematch.status}, status=${rematch.json?.status}, newSession=${rematch.json?.sessionId}`);
try {
  const event = await rematchEvent;
  check('F5', 'guest receives room:rematch with the new session', event?.nextSessionId === rematch.json?.sessionId,
    `nextSessionId=${event?.nextSessionId}`);
} catch (error) {
  check('F5', 'guest receives room:rematch with the new session', false, error.message);
}

const nextSessionId = rematch.json?.sessionId;
const hostNext = await request(`/api/v1/rooms/${nextSessionId}`, { token: host.gameToken });
const guestNext = await request(`/api/v1/rooms/${nextSessionId}`, { token: guest.gameToken });
check('F6', 'both tokens open the successor room', hostNext.status === 200 && guestNext.status === 200,
  `host=${hostNext.status}/${hostNext.json?.status}, guest=${guestNext.status}/${guestNext.json?.status}`);

const guestNextSocket = connect({ sessionId: nextSessionId, gameToken: guest.gameToken });
const reattached = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), WAIT_MS);
  guestNextSocket.once('room:attached', () => { clearTimeout(timer); resolve(true); });
});
check('F7', 'guest socket attaches to the successor room', reattached);

hostSocket.disconnect();
guestSocket.disconnect();
guestNextSocket.disconnect();

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
