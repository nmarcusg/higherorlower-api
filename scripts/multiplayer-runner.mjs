#!/usr/bin/env node
/**
 * Node multi-client multiplayer runner.
 *
 * Demonstrates the HTTP + Socket.IO multiplayer flow without a frontend:
 * create a guest room, join N-1 guests, start, answer rounds/questions, print
 * reveals/standings, and read final results. No database access and no frontend
 * changes are required.
 *
 * Usage:
 *   npm run multiplayer:run -- --base http://localhost:3000
 *   npm run multiplayer:run -- --base https://higherorlower-api.onrender.com --players 3
 *   npm run multiplayer:run -- --base ... --mode PVP_SCORE_RACE
 *   npm run multiplayer:run -- --base ... --smoke
 */
import { io } from 'socket.io-client';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

const BASE = (argValue('--base') || process.env.API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const PLAYSET = argValue('--playset') || 'system-movies';
const PLAYERS_VALUE = Number(argValue('--players') || 2);
const PLAYERS = Number.isInteger(PLAYERS_VALUE) ? PLAYERS_VALUE : 2;
const MODE = argValue('--mode') || 'PVP_SPEED';
const CHOICE = argValue('--choice') || 'alternate';
const SMOKE = argv.includes('--smoke');
const EVENT_TIMEOUT_MS = Number(argValue('--timeout-ms') || 180_000);
const MODES = ['PVP_SPEED', 'PVP_SCORE_RACE', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP'];

if (!MODES.includes(MODE)) {
  process.stderr.write(`[runner] ERROR: --mode must be one of ${MODES.join(', ')}.\n`);
  process.exit(2);
}
if (PLAYERS < 2 || PLAYERS > 8) {
  process.stderr.write('[runner] ERROR: --players must be an integer from 2 to 8.\n');
  process.exit(2);
}
if (!['alternate', 'HIGHER', 'LOWER'].includes(CHOICE)) {
  process.stderr.write('[runner] ERROR: --choice must be alternate, HIGHER or LOWER.\n');
  process.exit(2);
}

const sockets = [];

function log(message) {
  process.stdout.write(`[runner] ${message}\n`);
}

function once(socket, event, timeoutMs = EVENT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event} ack`)), 15_000);
    socket.emit(event, payload, (ack) => {
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

async function request(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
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

function connect(client) {
  return io(BASE, {
    auth: { sessionId: client.sessionId, gameToken: client.gameToken },
    transports: ['websocket', 'polling'],
    reconnection: false,
    forceNew: true,
    timeout: 20_000,
  });
}

function choiceFor(index) {
  if (CHOICE !== 'alternate') return CHOICE;
  return index % 2 === 0 ? 'HIGHER' : 'LOWER';
}

function printStandings(label, standings) {
  if (!Array.isArray(standings)) return;
  const parts = standings
    .map((row) => `#${row.rank ?? '?'} ${row.nickname}:${row.score}${row.hp !== undefined ? ` hp=${row.hp}` : ''}${row.maxStreak ? ` streak=${row.maxStreak}` : ''}`)
    .join(' | ');
  log(`${label}: ${parts}`);
}

async function createAndJoin() {
  const hostRes = await request('/api/v1/rooms', {
    method: 'POST',
    body: { playsetId: PLAYSET, nickname: 'RunnerHost', mode: MODE },
  });
  if (hostRes.status !== 201 || !hostRes.json?.sessionId) {
    throw new Error(`create room failed (HTTP ${hostRes.status} ${hostRes.json?.code ?? ''})`);
  }
  const host = hostRes.json;
  const clients = [host];
  log(`created room ${host.roomCode} (${MODE}, ${PLAYERS} players)`);
  for (let index = 2; index <= PLAYERS; index += 1) {
    const joined = await request('/api/v1/rooms/join', {
      method: 'POST',
      body: { code: host.roomCode, nickname: `Runner${index}` },
    });
    if (joined.status !== 200 || !joined.json?.sessionId) {
      throw new Error(`join ${index} failed (HTTP ${joined.status} ${joined.json?.code ?? ''})`);
    }
    clients.push(joined.json);
    log(`joined ${joined.json.state.you.nickname}`);
  }
  return { host, clients };
}

async function attachAll(clients) {
  const connected = [];
  for (let index = 0; index < clients.length; index += 1) {
    const socket = connect(clients[index]);
    sockets.push(socket);
    socket.on('room:error', (err) => log(`socket error ${clients[index].state?.you?.nickname ?? index}: ${err.code}`));
    await once(socket, 'room:attached', 20_000);
    connected.push(socket);
  }
  log(`attached ${connected.length} sockets`);
  return connected;
}

async function startRoom(host) {
  const res = await request(`/api/v1/rooms/${host.sessionId}/start`, {
    method: 'POST',
    token: host.gameToken,
  });
  if (res.status !== 200 || res.json?.status !== 'RUNNING') {
    throw new Error(`start failed (HTTP ${res.status} ${res.json?.code ?? ''})`);
  }
  log('room started');
}

async function endRoom(host, reason = 'runner finished') {
  const res = await request(`/api/v1/rooms/${host.sessionId}/end`, {
    method: 'POST',
    token: host.gameToken,
  });
  if (res.status === 200) log(`ended room (${reason})`);
}

async function runSharedRounds(host, clients, connected, endedPromise) {
  let totalRounds = 0;
  for (let round = 1; round <= 20; round += 1) {
    const opened = await Promise.all(connected.map((socket) => once(socket, 'round:opened')));
    if (totalRounds === 0) {
      totalRounds = opened[0]?.totalRounds ?? 0;
      log(`shared rounds: ${totalRounds}`);
    }
    log(`round ${opened[0]?.roundNumber ?? round}/${totalRounds}: ${opened[0]?.question?.left?.name ?? '?'} vs ${opened[0]?.question?.right?.name ?? '?'}`);

    const reveals = connected.map((socket) => once(socket, 'round:reveal'));
    for (let index = 0; index < connected.length; index += 1) {
      const state = opened[index];
      if (!state?.question?.id) continue;
      const ack = await emitAck(connected[index], 'room:answer', {
        questionId: state.question.id,
        choice: choiceFor(index),
        requestId: `r${round}-p${index}`,
      });
      log(`answer ${clients[index].state.you.nickname}: ${ack.ok ? 'accepted' : ack.error?.code}`);
    }
    const revealed = await Promise.all(reveals);
    const first = revealed[0];
    if (first?.roundResult) {
      log(`reveal: correct=${first.roundResult.correctChoice} right=${first.roundResult.rightValue}`);
    }
    printStandings('standings', first?.standings);

    if (SMOKE) {
      await endRoom(host, 'smoke test');
      return;
    }
    if (round >= totalRounds) break;
  }
  const ended = await endedPromise;
  printStandings('final', ended.standings);
}

async function runScoreRace(host, clients, connected, endedPromise) {
  log('score race: independent private questions');
  let questionCount = 0;
  for (;;) {
    const next = Promise.all(connected.map((socket) => once(socket, 'question:advanced')));
    const winner = await Promise.race([
      next.then((questions) => ({ kind: 'questions', questions })),
      endedPromise.then((ended) => ({ kind: 'ended', ended })),
    ]);
    if (winner.kind === 'ended') {
      printStandings('final', winner.ended.standings);
      return;
    }
    questionCount += 1;
    const questions = winner.questions;
    for (let index = 0; index < connected.length; index += 1) {
      const state = questions[index];
      if (!state?.question?.id) continue;
      const ack = await emitAck(connected[index], 'room:answer', {
        questionId: state.question.id,
        choice: choiceFor(index),
        requestId: `race${questionCount}-p${index}`,
      });
      log(
        `answer ${clients[index].state.you.nickname}: ${ack.ok ? `correct=${ack.correct} score=${ack.score}` : ack.error?.code}`,
      );
    }
    if (SMOKE) {
      await endRoom(host, 'smoke test');
      return;
    }
    if (questionCount >= 100) {
      throw new Error('score race did not end within 100 questions');
    }
    // Avoid unhandled rejections if the match ends while the next listener waits.
    next.catch(() => undefined);
  }
}

async function main() {
  const { host, clients } = await createAndJoin();
  const connected = await attachAll(clients);
  const endedPromise = Promise.all(connected.map((socket) => once(socket, 'room:ended')))
    .then((events) => events[0])
    .catch(() => ({ status: 'UNKNOWN', standings: [] }));
  await startRoom(host);
  try {
    if (MODE === 'PVP_SCORE_RACE') {
      await runScoreRace(host, clients, connected, endedPromise);
    } else {
      await runSharedRounds(host, clients, connected, endedPromise);
    }
    const results = await request(`/api/v1/rooms/${host.sessionId}/results`, { token: host.gameToken });
    if (results.status === 200) {
      log(`results: ${results.json?.status}`);
      printStandings('saved', results.json?.players);
    }
  } catch (err) {
    log(`ERROR: ${err?.message ?? err}`);
    await endRoom(host, 'runner error').catch(() => undefined);
    process.exitCode = 1;
  }
}

process.on('SIGINT', () => {
  for (const socket of sockets) socket.disconnect();
  process.exit(130);
});

main()
  .catch((err) => {
    log(`FATAL: ${err?.message ?? err}`);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const socket of sockets) socket.disconnect();
    // Do not let pending once() timers keep a finished runner alive.
    setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref();
  });
