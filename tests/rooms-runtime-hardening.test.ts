import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, startRoom } from '../src/rooms/service';
import { RoomRuntime, type RoomSocket } from '../src/rooms/runtime';
import { seedSyntheticFixtures } from '../prisma/seed';

const hasDb = Boolean(process.env.DATABASE_URL);

const silentSocket = (id: string): RoomSocket => ({
  id,
  emit: () => undefined,
  disconnect: () => undefined,
});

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
    mode: 'PVP_SPEED' | 'PVP_SCORE_RACE',
    settings: Record<string, unknown>,
  ): Promise<{
    sessionId: string;
    actorId: string;
    startedAt: number;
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
    };
  }

  function runtimeAt(
    clock: { value: number },
    finalizer: { finalize: (payload: { standings: Array<{ score: number }> }) => Promise<void> } = {
      finalize: async () => undefined,
    },
  ): RoomRuntime {
    return new RoomRuntime({
      prisma,
      finalizer,
      now: () => clock.value,
      sweepIntervalMs: 100_000,
      random: () => 0.37,
    });
  }

  async function openQuestion(
    runtime: RoomRuntime,
    roomId: string,
    actorId: string,
    at: number,
  ): Promise<{ room: Awaited<ReturnType<RoomRuntime['ensureRoom']>>; questionId: string }> {
    const room = await runtime.ensureRoom(roomId);
    expect(room).not.toBeNull();
    room!.sockets.set(actorId, silentSocket(actorId));
    await runtime.sweepOnce();
    await room!.queue;
    const state = runtime.stateFor(roomId, actorId);
    expect(state?.phase).toBe('QUESTION');
    expect(state?.question?.id).toBeTruthy();
    void at;
    return { room, questionId: state!.question!.id };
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
    });
    expect(accept.accepted).toBe(true);
    expect(accept.serverNow).toBe(room.startedAt + 900);
    const retry = await runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'before-deadline',
    });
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
    });
    await Promise.resolve();
    clock.value = room.startedAt + 1_100;
    release();

    await expect(pending).rejects.toMatchObject({
      message: expect.stringMatching(/not accepting|deadline/i),
    });
    const after = runtime.stateFor(room.sessionId, room.actorId);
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
    });
    expect(first.accepted).toBe(true);
    expect(first.serverNow).toBe(room.startedAt + 900);
    const retry = await runtime.answer(room.sessionId, room.actorId, {
      questionId: opened.questionId,
      choice: 'HIGHER',
      requestId: 'race-retry',
    });
    expect(retry).toEqual(first);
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
    });
    await Promise.resolve();
    clock.value = room.startedAt + 1_100;
    release();

    await expect(pending).rejects.toMatchObject({
      message: expect.stringMatching(/not accepting|deadline/i),
    });
    expect(runtime.stateFor(room.sessionId, room.actorId)).toBeNull();
    expect(finalized.find((row) => row.score > 0)).toBeUndefined();
    runtime.stop();
  });
});
