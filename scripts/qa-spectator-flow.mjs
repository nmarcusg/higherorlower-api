#!/usr/bin/env node
/**
 * Two-player + spectator QA for the room lifecycle items:
 *   QA-24 spectators follow the host's rematch into the successor lobby
 *   QA-25 a leaving player disappears from the host's lobby view
 *   QA-26 spectators receive the question card (value/answer only at reveal)
 *
 * Usage: node scripts/qa-spectator-flow.mjs [--base URL] [--timeout-ms N]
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
const WAIT_MS = Number(argValue('--timeout-ms') || 20_000);

const results = [];
const check = (id, label, ok, detail = '') => {
  results.push({ id, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${label}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json };
}

const connect = (credential) => io(BASE, {
  auth: { sessionId: credential.sessionId, gameToken: credential.gameToken },
  transports: ['websocket', 'polling'], reconnection: false, forceNew: true, timeout: 20_000,
});

function nextState(socket, predicate, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off('room:state', onState); reject(new Error(`timeout: ${label}`)); }, WAIT_MS);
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
  body: { playsetId: 'system-movies', nickname: 'SpecHost', mode: 'PVP_SPEED', roundCount: 5, answerTimeSeconds: 3, deviceId: 'specHost01' },
})).json;
console.log(`room ${host.roomCode}`);

const hostSocket = connect(host);
let latestHost = null;
hostSocket.on('room:state', (state) => { latestHost = state; });
await new Promise((resolve) => hostSocket.once('room:attached', resolve));

// ── QA-25: a leaver disappears from the host's lobby ────────────────────────
// Subscribe before each mutation: broadcasts can land before the HTTP response.
const joinerSeen = nextState(hostSocket, (state) => (state.players?.length ?? 0) === 2, 'host sees the joiner');
const guest = (await request('/api/v1/rooms/join', { method: 'POST', body: { code: host.roomCode, nickname: 'SpecGuest', deviceId: 'specGuest01' } })).json;
await joinerSeen;
const leaverSeen = nextState(hostSocket, (state) => (state.players?.length ?? 0) === 1, 'host drops the leaver');
await request(`/api/v1/rooms/${host.sessionId}/leave`, { method: 'POST', token: guest.gameToken });
try {
  const afterLeave = await leaverSeen;
  check('QA-25', 'leaving player disappears from the host lobby', true, `players=${afterLeave.players.length}`);
} catch (error) {
  check('QA-25', 'leaving player disappears from the host lobby', false, error.message);
}

const guest2 = (await request('/api/v1/rooms/join', { method: 'POST', body: { code: host.roomCode, nickname: 'SpecGuest2', deviceId: 'specGuest02' } })).json;
const guestSocket = connect(guest2);
await new Promise((resolve) => guestSocket.once('room:attached', resolve));
const spectator = await request('/api/v1/rooms/spectate', { method: 'POST', body: { code: host.roomCode, nickname: 'SpecWatch' } });
if (spectator.status !== 201) { console.log('spectate failed', spectator.status, JSON.stringify(spectator.json)); process.exit(1); }
const spectatorSocket = connect(spectator.json);
let latestSpectator = null;
spectatorSocket.on('room:state', (state) => { latestSpectator = state; });
await new Promise((resolve) => spectatorSocket.once('room:attached', resolve));

// ── QA-26: spectator sees the card, not the value/answer ────────────────────
await request(`/api/v1/rooms/${host.sessionId}/start`, { method: 'POST', token: host.gameToken });
let cardSeen = null;
for (let waited = 0; waited < 10_000 && !cardSeen; waited += 300) {
  if (latestSpectator?.question?.id) cardSeen = latestSpectator;
  else await sleep(300);
}
if (cardSeen) {
  const right = cardSeen.question.right ?? {};
  const leaksAnswer = JSON.stringify(cardSeen).includes('correctChoice') || 'value' in right;
  check('QA-26', 'spectator receives the question card without the answer', !leaksAnswer, `left=${cardSeen.question.left?.name ?? '?'} right=${right.name ?? '?'}`);
} else {
  check('QA-26', 'spectator receives the question card without the answer', false, 'no question in spectator state');
}

// ── play to FINISHED, then rematch ──────────────────────────────────────────
const answer = (socket, state, choice) => new Promise((resolve) => {
  socket.emit('room:answer', { questionId: state.question.id, choice, requestId: crypto.randomUUID() }, resolve);
});
const deadline = Date.now() + 120_000;
while (Date.now() < deadline && latestHost?.status !== 'FINISHED') {
  if (latestHost?.phase === 'QUESTION' && latestHost.question?.id) {
    await answer(hostSocket, latestHost, 'HIGHER');
    const guestState = latestHost;
    if (guestState.question?.id) await answer(guestSocket, guestState, 'LOWER');
  }
  await sleep(400);
}

const rematchEvent = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('spectator never received room:rematch')), WAIT_MS);
  spectatorSocket.once('room:rematch', (event) => { clearTimeout(timer); resolve(event); });
});
const rematch = await request(`/api/v1/rooms/${host.sessionId}/rematch`, { method: 'POST', token: host.gameToken });
try {
  const event = await rematchEvent;
  check('QA-24a', 'spectator receives room:rematch', event?.nextSessionId === rematch.json?.sessionId, `next=${event?.nextSessionId}`);
} catch (error) {
  check('QA-24a', 'spectator receives room:rematch', false, error.message);
}
const spectatorNext = await request(`/api/v1/rooms/${rematch.json?.sessionId}`, { token: spectator.json?.gameToken });
check('QA-24b', 'spectator credential opens the successor lobby', spectatorNext.status === 200 && spectatorNext.json?.status === 'LOBBY',
  `HTTP ${spectatorNext.status}, status=${spectatorNext.json?.status}`);

hostSocket.disconnect();
guestSocket.disconnect();
spectatorSocket.disconnect();

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
