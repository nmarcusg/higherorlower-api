import { describe, expect, it } from 'vitest';
import {
  GameEngine,
  type Choice,
  type EngineItem,
  type EnginePublicState,
} from '../src/games/engine';
import {
  GameRuntime,
  type Clock,
  type FinalizePayload,
  type RuntimeSession,
  type SessionFinalizer,
} from '../src/games/runtime';

class FakeClock implements Clock {
  private t: number;

  constructor(start = 0) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  advance(ms: number): number {
    this.t += ms;
    return this.t;
  }
}

class RecordingFinalizer implements SessionFinalizer {
  readonly calls: FinalizePayload[] = [];
  failTimes = 0;

  async finalize(payload: FinalizePayload): Promise<void> {
    this.calls.push(payload);
    if (this.calls.length <= this.failTimes) {
      throw new Error('injected persistence failure');
    }
  }
}

function makeItems(count = 6): EngineItem[] {
  return Array.from({ length: count }, (_, index) => {
    const value = (index + 1) * 10;
    return {
      id: `i${index + 1}`,
      name: `Item ${index + 1}`,
      value,
      displayValue: `${value}`,
      imageUrl: null,
      sourceLabel: 'test fixture',
      sourceYear: null,
    };
  });
}

function valueOf(items: EngineItem[], id: string): number {
  const found = items.find((item) => item.id === id);
  if (!found) throw new Error(`missing item ${id}`);
  return found.value;
}

function correctChoice(state: EnginePublicState, items: EngineItem[]): Choice {
  const left = valueOf(items, state.left!.id);
  const right = valueOf(items, state.right!.id);
  return right > left ? 'HIGHER' : 'LOWER';
}

const opposite = (choice: Choice): Choice => (choice === 'HIGHER' ? 'LOWER' : 'HIGHER');

function register(
  runtime: GameRuntime,
  items: EngineItem[],
  sessionId = 's1',
  mode: 'CLASSIC' | 'TIME_ATTACK' = 'CLASSIC',
): RuntimeSession {
  const now = runtime.now();
  const engine = new GameEngine({ sessionId, mode, items, startTime: now, rng: () => 0.42 });
  const session: RuntimeSession = {
    sessionId,
    actorId: `actor-${sessionId}`,
    nickname: 'Guest',
    playsetId: 'p1',
    kind: 'SOLO',
    hostTokenHash: `hash-${sessionId}`,
    credentialExpiresAt: now + 86_400_000,
    createdAt: now,
    lastActivityAt: now,
    engine,
    persistence: 'PENDING',
  };
  runtime.register(session);
  return session;
}

function makeRuntime(clock: FakeClock, finalizer: SessionFinalizer, maxFinalizeAttempts = 5): GameRuntime {
  return new GameRuntime({
    finalizer,
    clock,
    sleep: async () => undefined,
    maxFinalizeAttempts,
  });
}

describe('GameRuntime command queue', () => {
  it('scores an identical requestId exactly once', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = makeRuntime(clock, finalizer);
    const items = makeItems();
    const session = register(runtime, items);

    const state = await runtime.enqueue('s1', (s, now) => s.engine.publicState(now));
    const input = {
      questionId: state.questionId!,
      choice: correctChoice(state, items),
      requestId: 'dup',
    };

    const [first, second] = await Promise.all([
      runtime.enqueue('s1', (s, now) => s.engine.answer(input, now)),
      runtime.enqueue('s1', (s, now) => s.engine.answer(input, now)),
    ]);

    expect(first.score).toBe(1);
    expect(second.score).toBe(1);
    expect(session.engine.score).toBe(1);
  });

  it('rejects a changed second answer for the same question', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = makeRuntime(clock, finalizer);
    const items = makeItems();
    const session = register(runtime, items);

    const state = await runtime.enqueue('s1', (s, now) => s.engine.publicState(now));
    await runtime.enqueue('s1', (s, now) =>
      s.engine.answer(
        { questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'r1' },
        now,
      ),
    );

    await expect(
      runtime.enqueue('s1', (s, now) =>
        s.engine.answer(
          { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: 'r2' },
          now,
        ),
      ),
    ).rejects.toThrow(/already been answered/);
    expect(session.engine.score).toBe(1);
  });

  it('cannot double-score with a concurrent answer and timer transition', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = makeRuntime(clock, finalizer);
    const items = makeItems();
    const session = register(runtime, items);

    const state = await runtime.enqueue('s1', (s, now) => s.engine.publicState(now));
    const results = await Promise.allSettled([
      runtime.enqueue('s1', (s, now) =>
        s.engine.answer(
          { questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'a' },
          now,
        ),
      ),
      runtime.enqueue('s1', (s, now) =>
        s.engine.answer(
          { questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'b' },
          now,
        ),
      ),
      runtime.sweepOnce(1500),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    expect(fulfilled).toBeGreaterThanOrEqual(1);
    expect(session.engine.score).toBe(1);
  });

  it('ignores commands for an unknown or finished session', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = makeRuntime(clock, finalizer);
    const items = makeItems();

    await expect(
      runtime.enqueue('missing', (s, now) => s.engine.publicState(now)),
    ).rejects.toThrow(/not active/);

    const old = register(runtime, items, 'old');
    await runtime.enqueue('old', (s, now) => {
      s.engine.end();
      return s.engine.publicState(now);
    });

    const fresh = register(runtime, items, 'fresh');
    const freshState = await runtime.enqueue('fresh', (s, now) => s.engine.publicState(now));
    await expect(
      runtime.enqueue('old', (s, now) =>
        s.engine.answer(
          { questionId: freshState.questionId!, choice: 'HIGHER', requestId: 'x' },
          now,
        ),
      ),
    ).rejects.toThrow(/finished/);
    expect(old.engine.isFinished()).toBe(true);
    expect(fresh.engine.score).toBe(0);
  });

  it('advances reveal to the next question through the sweep', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = makeRuntime(clock, finalizer);
    const items = makeItems();
    const session = register(runtime, items);

    const state = await runtime.enqueue('s1', (s, now) => s.engine.publicState(now));
    const beforeVersion = state.stateVersion;
    await runtime.enqueue('s1', (s, now) =>
      s.engine.answer(
        { questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'r1' },
        now,
      ),
    );

    await runtime.sweepOnce(1500);
    const next = await runtime.enqueue('s1', (s, now) => s.engine.publicState(now));
    expect(next.phase).toBe('AWAITING_ANSWER');
    expect(next.questionId).not.toBe(state.questionId);
    expect(next.stateVersion).toBeGreaterThan(beforeVersion);
    expect(session.engine.score).toBe(1);
  });
});

describe('GameRuntime finalization', () => {
  it('retries bounded finalization and reports FINISHED on success', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    finalizer.failTimes = 2;
    const runtime = makeRuntime(clock, finalizer);
    const items = makeItems();
    const session = register(runtime, items);

    await runtime.enqueue('s1', (s, now) => {
      s.engine.end();
      return s.engine.publicState(now);
    });

    expect(finalizer.calls.length).toBe(3);
    expect(session.persistence).toBe('SAVED');
    expect(runtime.statusOf(session)).toBe('FINISHED');
    expect(finalizer.calls[0].score).toBe(0);
  });

  it('exposes FINALIZING and never claims saved after exhausting retries', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    finalizer.failTimes = 100;
    const runtime = makeRuntime(clock, finalizer, 3);
    const items = makeItems();
    const session = register(runtime, items);

    await runtime.enqueue('s1', (s, now) => {
      s.engine.end();
      return s.engine.publicState(now);
    });

    expect(finalizer.calls.length).toBe(3);
    expect(session.persistence).toBe('FAILED');
    expect(runtime.statusOf(session)).toBe('FINALIZING');
  });
});

describe('GameRuntime idle expiry and cleanup', () => {
  it('ends and finalizes an idle session, then cleans it after the grace period', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = new GameRuntime({
      finalizer,
      clock,
      sleep: async () => undefined,
      idleTtlMs: 1_000,
      terminalGraceMs: 5_000,
    });
    const items = makeItems();
    const session = register(runtime, items);

    await runtime.sweepOnce(1_000);
    expect(session.engine.isFinished()).toBe(false);

    await runtime.sweepOnce(1_001);
    expect(session.engine.isFinished()).toBe(true);
    expect(session.persistence).toBe('SAVED');
    expect(runtime.has('s1')).toBe(true);

    await runtime.sweepOnce(6_002);
    expect(runtime.has('s1')).toBe(false);
  });

  it('refreshes activity only on an explicit touch, not on sweeps', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    const runtime = new GameRuntime({
      finalizer,
      clock,
      sleep: async () => undefined,
      idleTtlMs: 1_000,
      terminalGraceMs: 100_000,
    });
    const items = makeItems();
    const session = register(runtime, items);

    await runtime.sweepOnce(900);
    expect(session.engine.isFinished()).toBe(false);

    runtime.touch('s1', 900);
    await runtime.sweepOnce(1_800); // 900 ms since the touch: still active
    expect(session.engine.isFinished()).toBe(false);

    await runtime.sweepOnce(1_901); // 1001 ms since the touch: idle
    expect(session.engine.isFinished()).toBe(true);
  });

  it('cleans a session whose finalization permanently failed', async () => {
    const clock = new FakeClock(0);
    const finalizer = new RecordingFinalizer();
    finalizer.failTimes = 100;
    const runtime = new GameRuntime({
      finalizer,
      clock,
      sleep: async () => undefined,
      maxFinalizeAttempts: 2,
      terminalGraceMs: 0,
    });
    const items = makeItems();
    const session = register(runtime, items);

    await runtime.enqueue('s1', (s, now) => {
      s.engine.end();
      return s.engine.publicState(now);
    });
    expect(session.persistence).toBe('FAILED');

    await runtime.sweepOnce(1);
    expect(runtime.has('s1')).toBe(false);
  });

  it('refreshes credential expiry to finishedAt + credentialTtlMs on finalize', async () => {
    const clock = new FakeClock(1_000);
    const finalizer = new RecordingFinalizer();
    const ttl = 7 * 86_400_000;
    const runtime = new GameRuntime({
      finalizer,
      clock,
      sleep: async () => undefined,
      credentialTtlMs: ttl,
    });
    const items = makeItems();
    const session = register(runtime, items);

    clock.advance(5_000);
    await runtime.enqueue('s1', (s, now) => {
      s.engine.end();
      return s.engine.publicState(now);
    });

    const expected = 1_000 + 5_000 + ttl;
    expect(session.credentialExpiresAt).toBe(expected);
    expect(finalizer.calls.at(-1)!.credentialExpiresAt).toBe(expected);
  });
});
