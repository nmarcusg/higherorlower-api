import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, startRoom } from '../src/rooms/service';
import {
  RoomRuntime,
  type CancelledRoomState,
  type RoomSocket,
} from '../src/rooms/runtime';
import type { EnginePublicState } from '../src/rooms/engine';
import { seedSyntheticFixtures } from '../prisma/seed';

const hasDb = Boolean(process.env.DATABASE_URL);

const silentSocket = (id: string): RoomSocket => {
  let disconnected = false;
  return {
    id,
    emit: () => undefined,
    disconnect: () => {
      disconnected = true;
    },
    get disconnected() {
      return disconnected;
    },
  } as RoomSocket & { readonly disconnected: boolean };
};

describe.skipIf(!hasDb)('room runtime queue-time authority', () => {
  let prisma: PrismaClient;
  const sessionIds: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient();
    await seedSyntheticFixtures(prisma);
  });

  afterAll(async () => {
    if (sessionIds.length > 0) {
      await prisma.gameResult.deleteMany({ where: { sessionId: { in: sessionIds } } });
      await prisma.gameSession.deleteMany({ where: { id: { in: sessionIds } } });
    }
    await prisma.$disconnect();
  });

  async function runningRoom(
    mode: 'PVP_SPEED' | 'PVP_SCORE_RACE' | 'PVP_SPEED_STREAK' | 'PVP_SPEED_HP',
    settings: Record<string, unknown>,
  ): Promise<{
    sessionId: string;
    actorId: string;
    startedAt: number;
    hostToken: string;
  }> {
    const host = await createRoom(
      prisma,
      { playsetId: 'system-movies', nickname: 'Host', mode },
      7,
    );
    sessionIds.push(host.sessionId);
    const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    const existing = await prisma.gameSession.findUniqueOrThrow({
      where: { id: host.sessionId },
    });
    await prisma.gameSession.update({
      where: { id: host.sessionId },
      data: {
        settings: {
          ...(existing.settings as Record<string, unknown>),
          countdownMs: 0,
          ...settings,
        },
      },
    });
    await startRoom(prisma, host.sessionId, hashToken(host.gameToken));
    const session = await prisma.gameSession.findUniqueOrThrow({
      where: { id: host.sessionId },
    });
    return {
      sessionId: host.sessionId,
      actorId: host.state.you.actorId,
      startedAt: session.startedAt!.getTime(),
      hostToken: host.gameToken,
    };
  }

  function delayedGameResultFindFirst(base: PrismaClient): {
    prisma: PrismaClient;
    reached: () => Promise<void>;
    release: () => void;
  } {
    let release!: () => void;
    let reachedResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    const prisma = new Proxy(base, {
      get(target, prop) {
        if (prop === 'gameResult') {
          return new Proxy(target.gameResult, {
            get(resultClient, resultProp) {
              if (resultProp === 'findFirst') {
                return async (...args: Parameters<typeof resultClient.findFirst>) => {
                  reachedResolve();
                  await gate;
                  return resultClient.findFirst(...args);
                };
              }
              const value = Reflect.get(resultClient, resultProp);
              return typeof value === 'function' ? value.bind(resultClient) : value;
            },
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    return { prisma, reached: () => reached, release };
  }

  function delaySecondGameSessionFindUnique(base: PrismaClient): {
    prisma: PrismaClient;
    reached: () => Promise<void>;
    release: () => void;
  } {
    let calls = 0;
    let release!: () => void;
    let reachedResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      reachedResolve = resolve;
    });
    const prisma = new Proxy(base, {
      get(target, prop) {
        if (prop === 'gameSession') {
          return new Proxy(target.gameSession, {
            get(sessionClient, sessionProp) {
              if (sessionProp === 'findUnique') {
                return async (...args: Parameters<typeof sessionClient.findUnique>) => {
                  calls += 1;
                  if (calls === 2) {
                    reachedResolve();
                    await gate;
                  }
                  return sessionClient.findUnique(...args);
                };
              }
              const value = Reflect.get(sessionClient, sessionProp);
              return typeof value === 'function' ? value.bind(sessionClient) : value;
            },
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    return { prisma, reached: () => reached, release };
  }

  function runtimeAt(
    clock: { value: number },
    finalizer: { finalize: (payload: { standings: Array<{ score: number }> }) => Promise<void> } = {
      finalize: async () => undefined,
    },
    retryWindowMs = 30_000,
  ): RoomRuntime {
    return new RoomRuntime({
      prisma,
      finalizer,
      now: () => clock.value,
      sweepIntervalMs: 100_000,
      retryWindowMs,
      random: () => 0.37,
    });
  }

  async function openQuestion(
    runtime: RoomRuntime,
    roomId: string,
    actorId: string,
    at: number,
  ): Promise<{
    room: Awaited<ReturnType<RoomRuntime['ensureRoom']>>;
    questionId: string;
    socket: RoomSocket;
  }> {
    const room = await runtime.ensureRoom(roomId);
    expect(room).not.toBeNull();
    room!.sockets.set(actorId, silentSocket(actorId));
    await runtime.sweepOnce();
    await room!.queue;
    const state = runtime.stateFor(roomId, actorId);
    expect(state?.phase).toBe('QUESTION');
    expect(state?.question?.id).toBeTruthy();
    void at;
    return {
      room,
      questionId: state!.question!.id,
      socket: room!.sockets.get(actorId)!,
    };
  }

  async function correctChoiceFor(state: EnginePublicState): Promise<'HIGHER' | 'LOWER'> {
    const ids = [state.question!.left.id, state.question!.right.id];
    const rows = await prisma.playsetItem.findMany({ where: { id: { in: ids } } });
    const left = rows.find((row) => row.id === state.question!.left.id);
    const right = rows.find((row) => row.id === state.question!.right.id);
    if (!left || !right) throw new Error('missing items');
    return Number(right.value) > Number(left.value) ? 'HIGHER' : 'LOWER';
  }

  it('uses queued processing time for a shared-round answer', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      roundCount: 5,
      roundDurationMs: 1_000,
      revealDurationMs: 500,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);

    clock.value = room.startedAt + 900;
    const accept = await runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'before-deadline',
    }, opened.socket);
    expect(accept.accepted).toBe(true);
    expect(accept.serverNow).toBe(room.startedAt + 900);
    const retry = await runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'before-deadline',
    }, opened.socket);
    expect(retry).toEqual(accept);
    runtime.stop();
  });

  it('rejects a shared-round answer that is processed after the deadline', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      roundCount: 5,
      roundDurationMs: 1_000,
      revealDurationMs: 500,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    opened.room!.queue = gate;
    clock.value = room.startedAt + 900;
    const pending = runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'queued-late',
    }, opened.socket);
    await Promise.resolve();
    clock.value = room.startedAt + 1_100;
    release();

    await expect(pending).rejects.toMatchObject({
      message: expect.stringMatching(/not accepting|deadline/i),
    });
    const after = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
    expect(after?.phase).toBe('REVEAL');
    expect(after?.you.score).toBe(0);
    runtime.stop();
  });

  it('does not apply an old queue timestamp to an elapsed sweep', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      roundCount: 5,
      roundDurationMs: 1_000,
      revealDurationMs: 500,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);
    expect(opened.room).not.toBeNull();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    opened.room!.queue = gate;
    clock.value = room.startedAt + 500;
    const sweep = runtime.sweepOnce();
    await Promise.resolve();
    clock.value = room.startedAt + 1_100;
    release();
    await sweep;
    await opened.room!.queue;

    expect(runtime.stateFor(room.sessionId, room.actorId)?.phase).toBe('REVEAL');
    runtime.stop();
  });

  it('uses queued processing time for score race and keeps retries idempotent', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SCORE_RACE', {
      matchDurationMs: 1_000,
      feedbackDelayMs: 100,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);

    clock.value = room.startedAt + 900;
    const first = await runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'race-retry',
    }, opened.socket);
    expect(first.accepted).toBe(true);
    expect(first.serverNow).toBe(room.startedAt + 900);
    const retry = await runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'race-retry',
    }, opened.socket);
    expect(retry).toEqual(first);
    runtime.stop();
  });

  it('serves a shared receipt after finalization, then bounds cleanup', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      roundCount: 1,
      roundDurationMs: 1_000,
      revealDurationMs: 100,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock, undefined, 100);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);
    const state = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
    const ack = await runtime.answer(
      room.sessionId,
      room.actorId,
      {
        questionId: opened.questionId,
        choice: await correctChoiceFor(state),
        requestId: 'terminal-retry',
      },
      opened.socket,
    );
    clock.value = room.startedAt + 1_000;
    await runtime.sweepOnce();
    await opened.room!.queue;
    clock.value = room.startedAt + 1_100;
    await runtime.sweepOnce();
    await opened.room!.queue;
    expect(runtime.stateFor(room.sessionId, room.actorId)?.status).toBe('FINISHED');
    const before = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
    const retry = await runtime.answer(
      room.sessionId,
      room.actorId,
      { questionId: opened.questionId, choice: 'HIGHER', requestId: 'terminal-retry' },
      opened.socket,
    );
    expect(retry).toEqual(ack);
    expect(runtime.stateFor(room.sessionId, room.actorId)).toEqual(before);
    await expect(
      runtime.answer(
        room.sessionId,
        room.actorId,
        { questionId: opened.questionId, choice: 'HIGHER', requestId: 'terminal-new' },
        opened.socket,
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/not accepting/i) });
    clock.value += 101;
    await runtime.sweepOnce();
    expect(runtime.hasRoom(room.sessionId)).toBe(false);
    // Receipt/engine retention ends, but the post-match socket remains available.
    expect((opened.socket as unknown as { disconnected: boolean }).disconnected).toBe(false);
    expect(runtime.isPostmatchSocket(room.sessionId, room.actorId, opened.socket)).toBe(true);
    await expect(
      runtime.answer(
        room.sessionId,
        room.actorId,
        { questionId: opened.questionId, choice: 'HIGHER', requestId: 'terminal-retry' },
        opened.socket,
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/not running/i) });
    clock.value += 30 * 60_000;
    await runtime.sweepOnce();
    expect((opened.socket as unknown as { disconnected: boolean }).disconnected).toBe(true);
    runtime.stop();
  });

  it('serves an HP receipt after elimination and rejects a new submission', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED_HP', {
      roundCount: 1,
      roundDurationMs: 1_000,
      revealDurationMs: 500,
      maxHp: 25,
      wrongDamage: 25,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);
    const state = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
    const correct = await correctChoiceFor(state);
    const wrong = correct === 'HIGHER' ? 'LOWER' : 'HIGHER';
    const ack = await runtime.answer(
      room.sessionId,
      room.actorId,
      { questionId: opened.questionId, choice: wrong, requestId: 'hp-retry' },
      opened.socket,
    );
    clock.value = room.startedAt + 1_000;
    await runtime.sweepOnce();
    await opened.room!.queue;
    expect((runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState).you.eliminated).toBe(true);
    const retry = await runtime.answer(
      room.sessionId,
      room.actorId,
      { questionId: opened.questionId, choice: wrong, requestId: 'hp-retry' },
      opened.socket,
    );
    expect(retry).toEqual(ack);
    await expect(
      runtime.answer(
        room.sessionId,
        room.actorId,
        { questionId: opened.questionId, choice: wrong, requestId: 'hp-new' },
        opened.socket,
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/eliminated/i) });
    runtime.stop();
  });

  it('projects cancellation consistently in COUNTDOWN and hides questions', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      countdownMs: 10_000,
      roundCount: 1,
      roundDurationMs: 1_000,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock, undefined, 100);
    const active = await runtime.ensureRoom(room.sessionId);
    expect(active).not.toBeNull();
    const socket = silentSocket('countdown-host');
    active!.sockets.set(room.actorId, socket);
    expect(runtime.stateFor(room.sessionId, room.actorId, socket)?.phase).toBe('COUNTDOWN');

    runtime.closeRoom(room.sessionId, 'CANCELLED');
    const cancelled = runtime.stateFor(
      room.sessionId,
      room.actorId,
      socket,
    ) as CancelledRoomState;
    expect(cancelled).toMatchObject({
      status: 'CANCELLED',
      phase: 'CANCELLED',
      question: null,
      standings: null,
      roundResult: null,
      you: { actorId: room.actorId, nickname: 'Host' },
    });
    expect(JSON.stringify(cancelled)).not.toContain('correctChoice');

    // Repeated terminal reads/cancellation must not move the retention deadline.
    const terminalAt = active!.terminalAt;
    runtime.closeRoom(room.sessionId, 'CANCELLED');
    runtime.stateFor(room.sessionId, room.actorId, socket);
    expect(active!.terminalAt).toBe(terminalAt);
    clock.value += 50;
    runtime.stateFor(room.sessionId, room.actorId, socket);
    expect(active!.terminalAt).toBe(terminalAt);

    clock.value += 51;
    await runtime.sweepOnce();
    expect(runtime.hasRoom(room.sessionId)).toBe(false);
    expect((socket as unknown as { disconnected: boolean }).disconnected).toBe(true);
    runtime.stop();
  });

  it('projects cancellation during QUESTION and REVEAL without leaking values', async () => {
    for (const mode of ['PVP_SPEED', 'PVP_SCORE_RACE'] as const) {
      const clock = { value: 0 };
      const room = await runningRoom(
        mode,
        mode === 'PVP_SPEED'
          ? { countdownMs: 0, roundCount: 1, roundDurationMs: 1_000, revealDurationMs: 500 }
          : { countdownMs: 0, matchDurationMs: 1_000, feedbackDelayMs: 100 },
      );
      clock.value = room.startedAt;
      const runtime = runtimeAt(clock);
      const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);
      const state = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
      if (mode === 'PVP_SPEED') {
        await runtime.answer(
          room.sessionId,
          room.actorId,
          {
            questionId: opened.questionId,
            choice: await correctChoiceFor(state),
            requestId: `cancel-reveal-${mode}`,
          },
          opened.socket,
        );
        clock.value = room.startedAt + 1_000;
        await runtime.sweepOnce();
        await opened.room!.queue;
        expect(runtime.stateFor(room.sessionId, room.actorId)?.phase).toBe('REVEAL');
      }
      runtime.closeRoom(room.sessionId, 'CANCELLED');
      const cancelled = runtime.stateFor(
        room.sessionId,
        room.actorId,
        opened.socket,
      ) as CancelledRoomState;
      expect(cancelled.status).toBe('CANCELLED');
      expect(cancelled.phase).toBe('CANCELLED');
      expect(cancelled.question).toBeNull();
      expect(cancelled.standings).toBeNull();
      expect(cancelled.roundResult).toBeNull();
      expect(JSON.stringify(cancelled)).not.toMatch(/correctChoice|rightValue|displayValue|"value"/);
      runtime.stop();
    }
  });

  it('rejects a queued command after host leave and revokes runtime authority', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      countdownMs: 0,
      roundCount: 2,
      roundDurationMs: 5_000,
      revealDurationMs: 100,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);
    const state = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    opened.room!.queue = gate;
    const queued = runtime.answer(
      room.sessionId,
      room.actorId,
      {
        questionId: opened.questionId,
        choice: await correctChoiceFor(state),
        requestId: 'queued-before-leave',
      },
      opened.socket,
    );
    await Promise.resolve();
    runtime.closeRoom(room.sessionId, 'CANCELLED');
    runtime.disconnectActor(room.sessionId, room.actorId);
    release();

    await expect(queued).rejects.toMatchObject({
      message: expect.stringMatching(/attach|revoked/i),
    });
    expect(() => runtime.stateFor(room.sessionId, room.actorId, opened.socket)).toThrow(
      /revoked|attach/i,
    );
    runtime.stop();
  });

  it('rejects an attach racing with host-leave revocation', async () => {
    const room = await runningRoom('PVP_SPEED', {
      countdownMs: 0,
      roundCount: 1,
      roundDurationMs: 5_000,
    });
    const delayed = delayedGameResultFindFirst(prisma);
    const runtime = new RoomRuntime({
      prisma: delayed.prisma,
      finalizer: { finalize: async () => undefined },
      now: () => room.startedAt,
      sweepIntervalMs: 100_000,
      retryWindowMs: 1_000,
    });
    const events: Array<{ event: string; payload: unknown }> = [];
    let disconnected = false;
    const socket: RoomSocket = {
      id: 'attach-race',
      emit: (event, payload) => {
        events.push({ event, payload });
      },
      disconnect: () => {
        disconnected = true;
      },
    };

    const attaching = runtime.attach(room.sessionId, hashToken(room.hostToken), socket);
    await delayed.reached();
    runtime.disconnectActor(room.sessionId, room.actorId);
    delayed.release();
    await attaching;

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'room:error',
          payload: expect.objectContaining({ code: 'NOT_ATTACHED' }),
        }),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(disconnected).toBe(true);
    runtime.stop();
  });

  it('disconnects an attachment superseded while another reconnect is authorizing', async () => {
    const room = await runningRoom('PVP_SPEED', { roundCount: 1, roundDurationMs: 5_000 });
    let calls = 0;
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const delayed = new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'gameResult') {
          return new Proxy(target.gameResult, {
            get(client, key) {
              if (key === 'findFirst') {
                return async (...args: Parameters<typeof client.findFirst>) => {
                  calls += 1;
                  if (calls === 2) {
                    reached();
                    await gate;
                  }
                  return client.findFirst(...args);
                };
              }
              const value = Reflect.get(client, key);
              return typeof value === 'function' ? value.bind(client) : value;
            },
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const runtime = new RoomRuntime({
      prisma: delayed,
      finalizer: { finalize: async () => undefined },
      now: () => room.startedAt,
    });
    await runtime.ensureRoom(room.sessionId);
    const first = silentSocket('first') as RoomSocket & { readonly disconnected: boolean };
    const second = silentSocket('second') as RoomSocket & { readonly disconnected: boolean };
    const attaching = runtime.attach(room.sessionId, hashToken(room.hostToken), first);
    await waiting;
    await runtime.attach(room.sessionId, hashToken(room.hostToken), second);
    expect(runtime.stateFor(room.sessionId, room.actorId, second)).not.toBeNull();
    release();
    await attaching;
    expect(second.disconnected).toBe(true);
    expect(runtime.stateFor(room.sessionId, room.actorId, first)).not.toBeNull();
    expect(() => runtime.stateFor(room.sessionId, room.actorId, second)).toThrow(/attached/i);
    runtime.stop();
  });

  it('uses the terminal projection when a reconnect holds a stale running view', async () => {
    const room = await runningRoom('PVP_SPEED', { roundCount: 1, roundDurationMs: 5_000 });
    let calls = 0;
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    const delayed = new Proxy(prisma, {
      get(target, prop) {
        if (prop === 'gameResult') {
          return new Proxy(target.gameResult, {
            get(client, key) {
              if (key === 'findFirst') {
                return async (...args: Parameters<typeof client.findFirst>) => {
                  const call = ++calls;
                  const result = await client.findFirst(...args);
                  if (call === 2) {
                    reached();
                    await gate;
                  }
                  return result;
                };
              }
              const value = Reflect.get(client, key);
              return typeof value === 'function' ? value.bind(client) : value;
            },
          });
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;
    const runtime = new RoomRuntime({
      prisma: delayed,
      finalizer: { finalize: async () => undefined },
      now: () => room.startedAt,
    });
    await runtime.ensureRoom(room.sessionId);
    const events: Array<{ event: string; payload: unknown }> = [];
    const socket: RoomSocket = {
      id: 'stale-running-view',
      emit: (event, payload) => { events.push({ event, payload }); },
      disconnect: () => undefined,
    };
    const attaching = runtime.attach(room.sessionId, hashToken(room.hostToken), socket);
    await waiting;
    runtime.closeRoom(room.sessionId, 'CANCELLED');
    release();
    await attaching;
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'room:attached',
        payload: expect.objectContaining({ state: expect.objectContaining({
          status: 'CANCELLED', phase: 'CANCELLED', question: null,
        }) }),
      }),
    ]));
    expect(runtime.stateFor(room.sessionId, room.actorId, socket)).toMatchObject({
      status: 'CANCELLED', phase: 'CANCELLED', question: null,
    });
    runtime.stop();
  });

  it('rejects an attach paused in room initialization when host leave wins', async () => {
    const room = await runningRoom('PVP_SPEED', {
      countdownMs: 0,
      roundCount: 1,
      roundDurationMs: 5_000,
    });
    const delayed = delaySecondGameSessionFindUnique(prisma);
    const runtime = new RoomRuntime({
      prisma: delayed.prisma,
      finalizer: { finalize: async () => undefined },
      now: () => room.startedAt,
      sweepIntervalMs: 100_000,
      retryWindowMs: 1_000,
    });
    const events: Array<{ event: string; payload: unknown }> = [];
    let disconnected = false;
    const socket: RoomSocket = {
      id: 'attach-init-race',
      emit: (event, payload) => {
        events.push({ event, payload });
      },
      disconnect: () => {
        disconnected = true;
      },
    };

    const attaching = runtime.attach(
      room.sessionId,
      hashToken(room.hostToken),
      socket,
    );
    await delayed.reached();
    await prisma.$transaction(async (tx) => {
      await tx.gameSession.update({
        where: { id: room.sessionId },
        data: { status: 'CANCELLED', finishedAt: new Date() },
      });
      await tx.gameResult.updateMany({
        where: { sessionId: room.sessionId, status: 'ACTIVE' },
        data: { status: 'ABANDONED', credentialExpiresAt: new Date() },
      });
    });
    runtime.closeRoom(room.sessionId, 'CANCELLED');
    runtime.disconnectActor(room.sessionId, room.actorId);
    delayed.release();
    await attaching;

    expect(runtime.hasRoom(room.sessionId)).toBe(false);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'room:error',
          payload: expect.objectContaining({ code: 'NOT_ATTACHED' }),
        }),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(disconnected).toBe(true);
    runtime.stop();
  });

  it('does not let a displaced or removed socket use the receipt', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SPEED', {
      roundCount: 1,
      roundDurationMs: 5_000,
      revealDurationMs: 100,
    });
    clock.value = room.startedAt;
    const runtime = runtimeAt(clock);
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);
    const state = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
    const ack = await runtime.answer(
      room.sessionId,
      room.actorId,
      {
        questionId: opened.questionId,
        choice: await correctChoiceFor(state),
        requestId: 'socket-owner',
      },
      opened.socket,
    );
    const replacement = silentSocket('replacement');
    opened.room!.sockets.set(room.actorId, replacement);
    await expect(
      runtime.answer(
        room.sessionId,
        room.actorId,
        { questionId: opened.questionId, choice: 'HIGHER', requestId: 'socket-owner' },
        opened.socket,
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/attach/i) });
    expect(
      await runtime.answer(
        room.sessionId,
        room.actorId,
        { questionId: opened.questionId, choice: 'HIGHER', requestId: 'socket-owner' },
        replacement,
      ),
    ).toEqual(ack);
    runtime.disconnectActor(room.sessionId, room.actorId);
    await expect(
      runtime.answer(
        room.sessionId,
        room.actorId,
        { questionId: opened.questionId, choice: 'HIGHER', requestId: 'socket-owner' },
        replacement,
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/attach|revoked/i) });
    runtime.stop();
  });

  it('rejects a score-race answer processed after the match deadline', async () => {
    const clock = { value: 0 };
    const room = await runningRoom('PVP_SCORE_RACE', {
      matchDurationMs: 1_000,
      feedbackDelayMs: 100,
    });
    clock.value = room.startedAt;
    const finalized: Array<{ score: number }> = [];
    const runtime = runtimeAt(clock, {
      finalize: async (payload) => {
        finalized.push(...payload.standings);
      },
    });
    const opened = await openQuestion(runtime, room.sessionId, room.actorId, clock.value);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    opened.room!.queue = gate;
    clock.value = room.startedAt + 900;
    const pending = runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'race-late',
    }, opened.socket);
    await Promise.resolve();
    clock.value = room.startedAt + 1_100;
    release();

    await expect(pending).rejects.toMatchObject({
      message: expect.stringMatching(/not accepting|deadline/i),
    });
    const after = runtime.stateFor(room.sessionId, room.actorId) as EnginePublicState;
    expect(after?.status).toBe('FINISHED');
    expect(after?.you.score).toBe(0);
    expect(finalized.find((row) => row.score > 0)).toBeUndefined();
    runtime.stop();
  });
});
