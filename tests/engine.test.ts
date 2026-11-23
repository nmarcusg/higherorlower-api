import { describe, expect, it } from 'vitest';
import {
  CLASSIC_REVEAL_MS,
  EngineError,
  GameEngine,
  TIME_ATTACK_INITIAL_MS,
  TIME_ATTACK_MAX_REMAINING_MS,
  TIME_ATTACK_REVEAL_CORRECT_MS,
  TIME_ATTACK_REVEAL_WRONG_MS,
  type Choice,
  type EngineAnswerResult,
  type EngineItem,
  type EnginePublicState,
} from '../src/games/engine';

function tightEngine(
  mode: 'CLASSIC' | 'TIME_ATTACK',
  items: EngineItem[],
  options: { maxReceipts: number; receiptRetentionMs: number },
): GameEngine {
  return new GameEngine({
    sessionId: 's1',
    mode,
    items,
    startTime: 0,
    rng: () => 0.42,
    maxReceipts: options.maxReceipts,
    receiptRetentionMs: options.receiptRetentionMs,
  });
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
  if (!state.left || !state.right) throw new Error('no active pair');
  const left = valueOf(items, state.left.id);
  const right = valueOf(items, state.right.id);
  return right > left ? 'HIGHER' : 'LOWER';
}

const opposite = (choice: Choice): Choice => (choice === 'HIGHER' ? 'LOWER' : 'HIGHER');

function newEngine(mode: 'CLASSIC' | 'TIME_ATTACK', items: EngineItem[], startTime = 0): GameEngine {
  return new GameEngine({ sessionId: 's1', mode, items, startTime, rng: () => 0.42 });
}

describe('Classic solo', () => {
  it('carries image attribution through public question states', () => {
    const items = makeItems();
    items[0]!.imageUrl = 'https://commons.wikimedia.org/example.jpg';
    items[0]!.attribution = 'Photographer · CC BY-SA 4.0';
    const engine = newEngine('CLASSIC', items);
    const state = engine.publicState(0);
    const shown = [state.left, state.right];
    expect(shown.some((item) => item?.attribution === 'Photographer · CC BY-SA 4.0')).toBe(true);
  });

  it('omits attribution from public items when the source has none', () => {
    const engine = newEngine('CLASSIC', makeItems());
    const state = engine.publicState(0);

    expect(state.left).not.toHaveProperty('attribution');
    expect(state.right).not.toHaveProperty('attribution');
  });

  it('starts at score 0 with an active question', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const state = engine.publicState(0);
    expect(state.score).toBe(0);
    expect(state.phase).toBe('AWAITING_ANSWER');
    expect(state.questionId).not.toBeNull();
    expect(state.left?.displayValue).toBeDefined();
    expect(state.expiresAt).toBeNull();
  });

  it('credits +1 immediately and advances only after the 1500 ms reveal', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const start = engine.publicState(0);
    const choice = correctChoice(start, items);

    const result = engine.answer(
      { questionId: start.questionId!, choice, requestId: 'r1' },
      100,
    );

    // Acceptance is immediate: score is already 1 with reveal still open.
    expect(result.correct).toBe(true);
    expect(result.score).toBe(1);
    expect(engine.score).toBe(1);
    expect(result.phase).toBe('REVEAL');
    expect(result.revealEndsAt).toBe(100 + CLASSIC_REVEAL_MS);
    expect(engine.publicState(100).score).toBe(1);

    // Still revealing before the deadline.
    expect(engine.sweep(100 + CLASSIC_REVEAL_MS - 1)).toBe(false);

    // Advancing after the reveal opens the next question with the score preserved.
    expect(engine.sweep(100 + CLASSIC_REVEAL_MS)).toBe(true);
    const next = engine.publicState(100 + CLASSIC_REVEAL_MS);
    expect(next.phase).toBe('AWAITING_ANSWER');
    expect(next.score).toBe(1);
    expect(next.questionId).not.toBe(start.questionId);
  });

  it('reveals then terminates on a wrong answer and never counts down', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const start = engine.publicState(0);
    const choice = opposite(correctChoice(start, items));

    const result = engine.answer({ questionId: start.questionId!, choice, requestId: 'r1' }, 0);

    expect(result.correct).toBe(false);
    expect(result.eliminated).toBe(true);
    expect(result.score).toBe(0);
    expect(engine.isFinished()).toBe(true);
    expect(result.revealEndsAt).toBe(CLASSIC_REVEAL_MS);

    engine.sweep(CLASSIC_REVEAL_MS);
    const final = engine.publicState(CLASSIC_REVEAL_MS);
    expect(final.phase).toBe('FINISHED');
    expect(final.questionId).toBeNull();
    expect(final.left).toBeNull();
  });
});

describe('Time Attack solo', () => {
  it('starts with a 60 second deadline', () => {
    const engine = newEngine('TIME_ATTACK', makeItems());
    expect(engine.publicState(0).expiresAt).toBe(TIME_ATTACK_INITIAL_MS);
  });

  it('credits +1 and adds 3 s immediately with an 800 ms correct reveal', () => {
    const items = makeItems();
    const engine = newEngine('TIME_ATTACK', items);
    const start = engine.publicState(0);
    const result = engine.answer(
      { questionId: start.questionId!, choice: correctChoice(start, items), requestId: 'r1' },
      0,
    );

    expect(result.score).toBe(1);
    expect(result.revealEndsAt).toBe(TIME_ATTACK_REVEAL_CORRECT_MS);
    // remaining 60000 + 3000 credited at acceptance.
    expect(result.expiresAt).toBe(63_000);
    expect(engine.publicState(500).expiresAt).toBe(63_000);
  });

  it('caps remaining time at 999 s (remaining, not total duration)', () => {
    const items = makeItems();
    const engine = newEngine('TIME_ATTACK', items);
    let now = 0;
    let acceptedRemaining = TIME_ATTACK_INITIAL_MS;
    // Each lap credits +3 s but spends the 800 ms reveal, so remaining grows ~2.2 s
    // per lap until the 999 s cap is reached.
    for (let k = 0; k < 500; k += 1) {
      const state = engine.publicState(now);
      const result = engine.answer(
        { questionId: state.questionId!, choice: correctChoice(state, items), requestId: `r${k}` },
        now,
      );
      // Remaining credited at acceptance: prior remaining + 3 s, capped at 999 s.
      acceptedRemaining = result.expiresAt! - now;
      expect(acceptedRemaining).toBeGreaterThan(0);
      expect(acceptedRemaining).toBeLessThanOrEqual(TIME_ATTACK_MAX_REMAINING_MS);
      now = result.revealEndsAt!;
      engine.sweep(now);
    }
    expect(acceptedRemaining).toBe(TIME_ATTACK_MAX_REMAINING_MS);
  });

  it('subtracts 5 s on wrong answers, clamps at 0 and finishes immediately', () => {
    const items = makeItems();
    const engine = newEngine('TIME_ATTACK', items);
    let now = 0;
    let guard = 0;
    let terminalAt = -1;

    while (!engine.isFinished() && guard < 40) {
      guard += 1;
      const state = engine.publicState(now);
      const result = engine.answer(
        { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: `w${guard}` },
        now,
      );
      expect(result.score).toBe(0);
      expect(result.revealEndsAt).toBe(now + TIME_ATTACK_REVEAL_WRONG_MS);
      const remaining = result.expiresAt! - now;
      expect(remaining).toBeGreaterThanOrEqual(0);
      if (result.expiresAt! <= now) {
        terminalAt = remaining;
        break;
      }
      now = result.revealEndsAt!;
      engine.sweep(now);
    }

    expect(engine.isFinished()).toBe(true);
    expect(terminalAt).toBe(0);
  });

  it('rejects an answer at the deadline and accepts one just before it', () => {
    const items = makeItems();

    const atDeadline = newEngine('TIME_ATTACK', items);
    const state1 = atDeadline.publicState(0);
    expect(() =>
      atDeadline.answer(
        { questionId: state1.questionId!, choice: correctChoice(state1, items), requestId: 'r1' },
        TIME_ATTACK_INITIAL_MS,
      ),
    ).toThrowError(EngineError);
    expect(atDeadline.isFinished()).toBe(true);

    const before = newEngine('TIME_ATTACK', items);
    const state2 = before.publicState(0);
    const accepted = before.answer(
      { questionId: state2.questionId!, choice: correctChoice(state2, items), requestId: 'r2' },
      TIME_ATTACK_INITIAL_MS - 1,
    );
    expect(accepted.correct).toBe(true);
    expect(accepted.score).toBe(1);
    expect(accepted.expiresAt).toBe(TIME_ATTACK_INITIAL_MS - 1 + 3_001);
  });

  it('finishes during reveal when the deadline passes without opening a question', () => {
    const items = makeItems();
    const engine = newEngine('TIME_ATTACK', items);

    // Walk wrong answers down to a 6000 ms remaining window deterministically.
    let now = 0;
    for (let k = 0; k < 10; k += 1) {
      const state = engine.publicState(now);
      const result = engine.answer(
        { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: `w${k}` },
        now,
      );
      now = result.revealEndsAt!;
      engine.sweep(now);
    }
    expect(engine.expiresAt! - now).toBe(6_000);

    // Let ~700 ms pass, then answer wrong leaving only 300 ms: the reveal (400 ms)
    // now crosses the deadline.
    const answerAt = now + 700;
    const state = engine.publicState(answerAt);
    const questionBefore = state.questionId;
    const result = engine.answer(
      { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: 'cross' },
      answerAt,
    );
    expect(result.expiresAt! <= answerAt).toBe(false);
    expect(result.revealEndsAt!).toBeGreaterThan(result.expiresAt!);

    const revealEnd = result.revealEndsAt!;
    expect(engine.sweep(revealEnd)).toBe(true);
    expect(engine.isFinished()).toBe(true);
    expect(engine.currentQuestionId).toBe(questionBefore);

    engine.sweep(revealEnd + 100);
    expect(engine.publicState(revealEnd + 100).phase).toBe('FINISHED');
  });
});

describe('deck integrity', () => {
  it('never emits an equal-value or self pair, including after recycling', () => {
    const items = makeItems(6); // 10..60
    const engine = newEngine('CLASSIC', items);
    let now = 0;
    for (let k = 0; k < 60; k += 1) {
      const state = engine.publicState(now);
      expect(state.left).not.toBeNull();
      expect(state.right).not.toBeNull();
      expect(state.left!.id).not.toBe(state.right!.id);
      expect(valueOf(items, state.left!.id)).not.toBe(valueOf(items, state.right!.id));
      const result = engine.answer(
        { questionId: state.questionId!, choice: correctChoice(state, items), requestId: `c${k}` },
        now,
      );
      now = result.revealEndsAt!;
      engine.sweep(now);
    }
  });

  it('keeps going with a two-item pool by recycling', () => {
    const items: EngineItem[] = [
      { id: 'a', name: 'A', value: 10, displayValue: '10', imageUrl: null, sourceLabel: 't', sourceYear: null },
      { id: 'b', name: 'B', value: 20, displayValue: '20', imageUrl: null, sourceLabel: 't', sourceYear: null },
    ];
    const engine = newEngine('CLASSIC', items);
    let now = 0;
    for (let k = 0; k < 12; k += 1) {
      const state = engine.publicState(now);
      expect(state.left!.id).not.toBe(state.right!.id);
      const result = engine.answer(
        { questionId: state.questionId!, choice: correctChoice(state, items), requestId: `c${k}` },
        now,
      );
      now = result.revealEndsAt!;
      engine.sweep(now);
    }
    expect(engine.score).toBe(12);
  });

  it('fails safely when all values are equal', () => {
    const items: EngineItem[] = [
      { id: 'a', name: 'A', value: 5, displayValue: '5', imageUrl: null, sourceLabel: 't', sourceYear: null },
      { id: 'b', name: 'B', value: 5, displayValue: '5', imageUrl: null, sourceLabel: 't', sourceYear: null },
    ];
    expect(() => newEngine('CLASSIC', items)).toThrowError(EngineError);
  });
});

describe('answer idempotency', () => {
  it('returns the cached receipt for a repeated requestId without re-scoring', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const state = engine.publicState(0);
    const input = { questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'dup' };

    const first = engine.answer(input, 0);
    const second = engine.answer(input, 50);

    expect(second).toEqual(first);
    expect(engine.score).toBe(1);
  });

  it('rejects a different second answer for the same question', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const state = engine.publicState(0);
    engine.answer({ questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'r1' }, 0);

    expect(() =>
      engine.answer(
        { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: 'r2' },
        10,
      ),
    ).toThrowError(/already been answered/);
    expect(engine.score).toBe(1);
  });

  it('rejects a stale questionId', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const state = engine.publicState(0);
    engine.answer({ questionId: state.questionId!, choice: correctChoice(state, items), requestId: 'r1' }, 0);
    engine.sweep(CLASSIC_REVEAL_MS);

    expect(() =>
      engine.answer(
        { questionId: 'q999', choice: 'HIGHER', requestId: 'r2' },
        CLASSIC_REVEAL_MS,
      ),
    ).toThrowError(/no longer active/);
  });
});

describe('terminal receipts and bounded receipt memory', () => {
  it('returns a FINISHED receipt for a terminal Classic answer and caches the identical object', () => {
    const items = makeItems();
    const engine = newEngine('CLASSIC', items);
    const state = engine.publicState(0);

    const first = engine.answer(
      { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: 'term' },
      0,
    );
    expect(first.correct).toBe(false);
    expect(first.status).toBe('FINISHED');
    expect(first.phase).toBe('REVEAL');
    expect(first.stateVersion).toBe(engine.stateVersion);

    const retry = engine.answer(
      { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: 'term' },
      10,
    );
    expect(retry).toEqual(first);
    expect(retry.status).toBe('FINISHED');
    expect(engine.score).toBe(0);
  });

  it('returns a FINISHED receipt when a Time Attack wrong answer exhausts the clock', () => {
    const items = makeItems();
    const engine = newEngine('TIME_ATTACK', items);
    let now = 0;
    let terminal: EngineAnswerResult | null = null;
    let guard = 0;
    while (!engine.isFinished() && guard < 40) {
      guard += 1;
      const state = engine.publicState(now);
      const result = engine.answer(
        { questionId: state.questionId!, choice: opposite(correctChoice(state, items)), requestId: `w${guard}` },
        now,
      );
      if (result.expiresAt !== null && result.expiresAt <= now) {
        terminal = result;
        break;
      }
      now = result.revealEndsAt!;
      engine.sweep(now);
    }
    expect(terminal).not.toBeNull();
    expect(terminal!.status).toBe('FINISHED');
    expect(engine.isFinished()).toBe(true);
  });

  it('keeps the current question receipt cached during reveal despite tight limits', () => {
    const items = makeItems();
    const engine = tightEngine('CLASSIC', items, { maxReceipts: 1, receiptRetentionMs: 1 });
    const state = engine.publicState(0);
    const choice = correctChoice(state, items);

    const first = engine.answer({ questionId: state.questionId!, choice, requestId: 'cur' }, 0);
    const retry = engine.answer({ questionId: state.questionId!, choice, requestId: 'cur' }, 1_000);

    expect(retry).toEqual(first);
    expect(engine.score).toBe(1);
  });

  it('trims old receipts and rejects a stale retry without re-scoring', () => {
    const items = makeItems();
    const engine = tightEngine('CLASSIC', items, { maxReceipts: 2, receiptRetentionMs: 50 });
    let now = 0;
    for (let k = 0; k < 5; k += 1) {
      const state = engine.publicState(now);
      engine.answer(
        { questionId: state.questionId!, choice: correctChoice(state, items), requestId: `r${k}` },
        now,
      );
      now += CLASSIC_REVEAL_MS;
      engine.sweep(now);
    }
    expect(engine.score).toBe(5);

    // q1's receipt was trimmed long ago; a retried request cannot score again.
    expect(() =>
      engine.answer({ questionId: 'q1', choice: 'HIGHER', requestId: 'r0' }, now),
    ).toThrowError(/no longer active/);
    expect(engine.score).toBe(5);
  });

  it('rejects a different answer for a still-current question as ALREADY_ANSWERED', () => {
    const items = makeItems();
    const engine = tightEngine('CLASSIC', items, { maxReceipts: 2, receiptRetentionMs: 50 });
    const state = engine.publicState(0);
    const choice = correctChoice(state, items);
    engine.answer({ questionId: state.questionId!, choice, requestId: 'a' }, 0);

    expect(() =>
      engine.answer(
        { questionId: state.questionId!, choice: opposite(choice), requestId: 'b' },
        10,
      ),
    ).toThrowError(/already been answered/);
  });
});
