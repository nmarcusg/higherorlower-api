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
const PLAYERS = PLAYERS_VALUE;
const MODE = argValue('--mode') || 'PVP_SPEED';
const CHOICE = argValue('--choice') || 'alternate';
const SMOKE = argv.includes('--smoke');
const EVENT_TIMEOUT_MS = Number(argValue('--timeout-ms') || 180_000);
const MODES = ['PVP_SPEED', 'PVP_SCORE_RACE', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP'];

if (!MODES.includes(MODE)) {
  process.stderr.write(`[runner] ERROR: --mode must be one of ${MODES.join(', ')}.\n`);
  process.exit(2);
}
if (!Number.isInteger(PLAYERS) || PLAYERS < 2 || PLAYERS > 35) {
  process.stderr.write('[runner] ERROR: --players must be an integer from 2 to 35.\n');
  process.exit(2);
}
if (!Number.isFinite(EVENT_TIMEOUT_MS) || EVENT_TIMEOUT_MS <= 0) {
  process.stderr.write('[runner] ERROR: --timeout-ms must be a positive number.\n');
  process.exit(2);
}
if (!['alternate', 'HIGHER', 'LOWER'].includes(CHOICE)) {
  process.stderr.write('[runner] ERROR: --choice must be alternate, HIGHER or LOWER.\n');
  process.exit(2);
}

const sockets = [];
const queues = [];
let activeHost;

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

// Subscribe before starting the room: events can arrive before an HTTP response or ack.
function eventQueue(socket, event, timeoutMs = EVENT_TIMEOUT_MS) {
  const values = [];
  let waiter;
  const handler = (value) => {
    if (waiter) {
      const pending = waiter;
      waiter = undefined;
      clearTimeout(pending.timer);
      pending.resolve(value);
    } else values.push(value);
  };
  socket.on(event, handler);
  return {
    next() {
      if (values.length) return Promise.resolve(values.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiter = undefined;
          reject(new Error(`timeout waiting for ${event}`));
        }, timeoutMs);
        waiter = { resolve, reject, timer };
      });
    },
    close() {
      socket.off(event, handler);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(undefined);
        waiter = undefined;
      }
    },
  };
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
  activeHost = host;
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
  if (res.status !== 200) throw new Error(`end room failed (HTTP ${res.status} ${res.json?.code ?? ''})`);
  log(`ended room (${reason})`);
}

async function answer(socket, state, index, requestId, clients) {
  if (!state?.question?.id) throw new Error(`missing question for player ${index + 1}`);
  const ack = await emitAck(socket, 'room:answer', {
    questionId: state.question.id,
    choice: choiceFor(index),
    requestId,
  });
  if (!ack?.ok) throw new Error(`answer ${clients[index].state.you.nickname} failed: ${ack?.error?.code ?? 'invalid ack'}`);
  log(`answer ${clients[index].state.you.nickname}: accepted`);
}

async function runSharedRounds(host, clients, connected, openedQueues, revealQueue, endedPromise) {
  for (let round = 1; ; round += 1) {
    const opened = await Promise.all(openedQueues.map((queue) => queue.next()));
    const state = opened[0];
    if (!state?.totalRounds) throw new Error('round opened without totalRounds');
    log(`round ${state.roundNumber}/${state.totalRounds}: ${state.question?.left?.name ?? '?'} vs ${state.question?.right?.name ?? '?'}`);
    await Promise.all(connected.map((socket, index) => opened[index]?.you?.eliminated
      ? undefined
      : answer(socket, opened[index], index, `r${round}-p${index}`, clients)));
    const revealed = await revealQueue.next();
    if (revealed?.roundResult) log(`reveal: correct=${revealed.roundResult.correctChoice} right=${revealed.roundResult.rightValue}`);
    printStandings('standings', revealed?.standings);
    if (SMOKE) {
      await endRoom(host, 'smoke test');
      return;
    }
    if (round >= state.totalRounds) break;
  }
  const ended = await endedPromise;
  if (ended.status !== 'FINISHED') throw new Error(`room ended with status ${ended.status}`);
  printStandings('final', ended.standings);
}

async function runScoreRace(host, clients, connected, questionQueues, endedPromise) {
  log('score race: independent private questions');
  let stopped = false;
  const workers = connected.map(async (socket, index) => {
    let count = 0;
    while (!stopped) {
      const state = await questionQueues[index].next();
      if (stopped || !state) return;
      await answer(socket, state, index, `race${++count}-p${index}`, clients);
      if (SMOKE) return;
      // Keep each player below the socket command rate limit.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
  try {
    if (SMOKE) {
      await Promise.all(workers);
      await endRoom(host, 'smoke test');
    } else {
      const ended = await Promise.race([endedPromise, Promise.all(workers).then(() => {
        throw new Error('score race workers stopped before room ended');
      })]);
      if (ended.status !== 'FINISHED') throw new Error(`room ended with status ${ended.status}`);
      printStandings('final', ended.standings);
    }
  } finally {
    stopped = true;
    questionQueues.forEach((queue) => queue.close());
    // Workers may still be in an ack or delay when the terminal event arrives.
    await Promise.allSettled(workers);
  }
}

async function main() {
  try {
    const { host, clients } = await createAndJoin();
    const connected = await attachAll(clients);
    const makeQueue = (socket, event, timeoutMs) => {
      const queue = eventQueue(socket, event, timeoutMs);
      queues.push(queue);
      return queue;
    };
    const endedQueue = makeQueue(connected[0], 'room:ended', EVENT_TIMEOUT_MS + (MODE === 'PVP_SCORE_RACE' ? 300_000 : 0));
    const questionQueues = connected.map((socket) => makeQueue(socket, MODE === 'PVP_SCORE_RACE' ? 'question:advanced' : 'round:opened'));
    const revealQueue = MODE === 'PVP_SCORE_RACE' ? undefined : makeQueue(connected[0], 'round:reveal');
    // Attach a rejection handler immediately; start may fail before this is awaited.
    const endedPromise = endedQueue.next();
    endedPromise.catch(() => undefined);
    await startRoom(host);
    if (MODE === 'PVP_SCORE_RACE') {
      await runScoreRace(host, clients, connected, questionQueues, endedPromise);
    } else {
      await runSharedRounds(host, clients, connected, questionQueues, revealQueue, endedPromise);
    }
    const results = await request(`/api/v1/rooms/${host.sessionId}/results`, { token: host.gameToken });
    if (results.status !== 200) throw new Error(`results failed (HTTP ${results.status} ${results.json?.code ?? ''})`);
    log(`results: ${results.json?.status}`);
    printStandings('saved', results.json?.players);
    activeHost = undefined;
  } catch (err) {
    log(`ERROR: ${err?.message ?? err}`);
    if (activeHost) await endRoom(activeHost, 'runner error').catch(() => undefined);
    process.exitCode = 1;
  } finally {
    queues.forEach((queue) => queue.close());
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
