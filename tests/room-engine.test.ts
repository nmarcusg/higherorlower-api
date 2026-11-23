import { describe, expect, it } from 'vitest';
import { EngineError, SpeedEngine } from '../src/rooms/engine';
import { PVP_SPEED_PRESET } from '../src/rooms/presets';

const ITEMS = [
  { id: 'a', name: 'Alpha', value: 10, displayValue: '10', imageUrl: null },
  { id: 'b', name: 'Beta', value: 20, displayValue: '20', imageUrl: null },
  { id: 'c', name: 'Gamma', value: 30, displayValue: '30', imageUrl: null },
];

function makeEngine(overrides: { roundCount?: number; roundDurationMs?: number } = {}) {
  let randomIndex = 0;
  const sequence = [0, 0.5, 0.1, 0.9, 0.2, 0.7, 0.3, 0.6];
  let questionIndex = 0;
  return new SpeedEngine({
    sessionId: 'room-engine-test',
    players: [
      { actorId: 'host', nickname: 'Host' },
      { actorId: 'guest', nickname: 'Guest' },
    ],
    items: ITEMS,
    settings: {
      ...PVP_SPEED_PRESET,
      countdownMs: 0,
      roundCount: overrides.roundCount ?? 2,
      roundDurationMs: overrides.roundDurationMs ?? 1_000,
      revealDurationMs: 500,
    },
    startTime: 0,
    rulesVersion: 'test-rules',
    random: () => sequence[randomIndex++ % sequence.length],
    questionIds: () => `q${++questionIndex}`,
  });
}

function correctChoiceFor(engineState: ReturnType<SpeedEngine['stateFor']>): 'HIGHER' | 'LOWER' {
  const left = ITEMS.find((item) => item.id === engineState.question?.left.id);
  const right = ITEMS.find((item) => item.id === engineState.question?.right.id);
  if (!left || !right) throw new Error('missing question');
  return right.value > left.value ? 'HIGHER' : 'LOWER';
}

describe('SpeedEngine', () => {
  it('opens a shared question only after the countdown deadline', () => {
    const engine = makeEngine();
    expect(engine.phase).toBe('COUNTDOWN');
    expect(engine.sweep(0).map((event) => event.type)).toEqual(['QUESTION_OPENED']);
    const host = engine.stateFor('host', 0);
    const guest = engine.stateFor('guest', 0);
    expect(host.question?.id).toBe(guest.question?.id);
    expect(host.question?.left.id).toBe(guest.question?.left.id);
    expect(host.question?.right.id).toBe(guest.question?.right.id);
    expect(host.question?.closesAt).toBe(1_000);
    expect(host.question?.right).not.toHaveProperty('value');
    expect(host.question?.right).not.toHaveProperty('displayValue');
    expect(host.standings).toBeNull();
    expect(host.you.submitted).toBe(false);
  });

  it('accepts one answer per actor and keeps correctness private', () => {
    const engine = makeEngine();
    engine.sweep(0);
    const hostState = engine.stateFor('host', 0);
    const choice = correctChoiceFor(hostState);
    const ack = engine.answer({
      actorId: 'host',
      questionId: hostState.question!.id,
      choice,
      requestId: 'r1',
      receivedAt: 250,
    });
    expect(ack).toEqual({
      accepted: true,
      questionId: hostState.question!.id,
      requestId: 'r1',
      submitted: true,
      serverNow: 250,
      stateVersion: expect.any(Number),
    });
    expect(JSON.stringify(ack)).not.toContain('correct');
    expect(JSON.stringify(ack)).not.toContain('points');

    const duplicate = engine.answer({
      actorId: 'host',
      questionId: hostState.question!.id,
      choice,
      requestId: 'r1',
      receivedAt: 300,
    });
    expect(duplicate).toEqual(ack);

    expect(() =>
      engine.answer({
        actorId: 'host',
        questionId: hostState.question!.id,
        choice,
        requestId: 'r2',
        receivedAt: 300,
      }),
    ).toThrow(/already answered/i);

    const afterSubmit = engine.stateFor('host', 300);
    expect(afterSubmit.you.submitted).toBe(true);
    expect(afterSubmit.you.choice).toBeNull();
    expect(afterSubmit.question?.right).not.toHaveProperty('value');
    expect(afterSubmit.standings).toBeNull();
    expect(afterSubmit.roundResult).toBeNull();
  });

  it('exposes which players still have to answer', () => {
    const engine = makeEngine();
    engine.sweep(0);
    const state = engine.stateFor('host', 0);
    engine.answer({ actorId: 'host', questionId: state.question!.id, choice: correctChoiceFor(state), requestId: 'host-lock', receivedAt: 100 });
    const rows = engine.standings();
    expect(rows.find((row) => row.actorId === 'host')?.answered).toBe(true);
    expect(rows.find((row) => row.actorId === 'guest')?.answered).toBe(false);
  });

  it('reveals immediately when every eligible player has answered', () => {
    const engine = makeEngine();
    engine.sweep(0);
    const state = engine.stateFor('host', 0);
    const correct = correctChoiceFor(state);
    engine.answer({ actorId: 'host', questionId: state.question!.id, choice: correct, requestId: 'host-fast', receivedAt: 100 });
    expect(engine.revealWhenAllEligibleAnswered(100)).toEqual([]);
    engine.answer({ actorId: 'guest', questionId: state.question!.id, choice: correct, requestId: 'guest-fast', receivedAt: 200 });
    expect(engine.revealWhenAllEligibleAnswered(200).map((event) => event.type)).toEqual(['REVEAL']);
    expect(engine.phase).toBe('REVEAL');
    expect(engine.stateFor('host', 200).question?.closesAt).toBe(1_000);
  });

  it('reveals synchronized correctness, points and standings at the deadline', () => {
    const engine = makeEngine();
    engine.sweep(0);
    const hostState = engine.stateFor('host', 0);
    const correct = correctChoiceFor(hostState);
    const wrong = correct === 'HIGHER' ? 'LOWER' : 'HIGHER';
    engine.answer({
      actorId: 'host',
      questionId: hostState.question!.id,
      choice: correct,
      requestId: 'host-1',
      receivedAt: 250,
    });
    engine.answer({
      actorId: 'guest',
      questionId: hostState.question!.id,
      choice: wrong,
      requestId: 'guest-1',
      receivedAt: 100,
    });

    expect(engine.sweep(999)).toEqual([]);
    const events = engine.sweep(1_000);
    expect(events.map((event) => event.type)).toEqual(['REVEAL']);
    const host = engine.stateFor('host', 1_000);
    const guest = engine.stateFor('guest', 1_000);
    expect(host.question?.correctChoice).toBe(correct);
    expect(host.question?.right.value).toBe(
      ITEMS.find((item) => item.id === host.question?.right.id)?.value,
    );
    expect(host.you.pointsThisRound).toBe(775);
    expect(guest.you.pointsThisRound).toBe(0);
    expect(host.standings).toMatchObject([
      { rank: 1, actorId: 'host', nickname: 'Host', score: 775 },
      { rank: 2, actorId: 'guest', nickname: 'Guest', score: 0 },
    ]);
    expect(host.roundResult?.answers).toHaveLength(2);
    expect(host.roundResult?.correctChoice).toBe(correct);
    expect(JSON.stringify(host.question)).toContain('"value"');
  });

  it('rejects answers at or after the deadline and after reveal', () => {
    const engine = makeEngine();
    engine.sweep(0);
    const state = engine.stateFor('host', 0);
    expect(() =>
      engine.answer({
        actorId: 'host',
        questionId: state.question!.id,
        choice: 'HIGHER',
        requestId: 'late',
        receivedAt: 1_000,
      }),
    ).toThrow(/deadline/i);
    engine.sweep(1_000);
    expect(() =>
      engine.answer({
        actorId: 'host',
        questionId: state.question!.id,
        choice: 'HIGHER',
        requestId: 'after',
        receivedAt: 1_100,
      }),
    ).toThrow(/not accepting/i);
  });

  it('advances rounds and finishes with final standings', () => {
    const engine = makeEngine({ roundCount: 2 });
    engine.sweep(0);
    let state = engine.stateFor('host', 0);
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'r1h',
      receivedAt: 100,
    });
    engine.answer({
      actorId: 'guest',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'r1g',
      receivedAt: 200,
    });
    engine.sweep(1_000);
    engine.sweep(1_500);
    state = engine.stateFor('host', 1_500);
    expect(state.roundNumber).toBe(2);
    expect(state.phase).toBe('QUESTION');
    expect(state.question?.id).toBe('q2');
    // Same requestId in a later question must not replay the old receipt.
    const ack = engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'r1h',
      receivedAt: 1_600,
    });
    expect(ack.questionId).toBe('q2');
    engine.answer({
      actorId: 'guest',
      questionId: state.question!.id,
      choice: correctChoiceFor(state) === 'HIGHER' ? 'LOWER' : 'HIGHER',
      requestId: 'r2g',
      receivedAt: 1_700,
    });
    engine.sweep(2_500);
    engine.sweep(3_000);
    const finished = engine.stateFor('guest', 3_000);
    expect(finished.phase).toBe('FINISHED');
    expect(finished.status).toBe('FINISHED');
    expect(finished.standings).not.toBeNull();
    expect(engine.finalScores().map((row) => row.actorId).sort()).toEqual(['guest', 'host']);
  });

  it('serves the same receipt after the shared match finishes', () => {
    const engine = makeEngine({ roundCount: 1 });
    engine.sweep(0);
    const state = engine.stateFor('host', 0);
    const ack = engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'finish-retry',
      receivedAt: 250,
    });
    engine.sweep(1_000);
    engine.sweep(1_500);
    expect(engine.stateFor('host', 1_500).phase).toBe('FINISHED');
    const retry = engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'finish-retry',
      receivedAt: 1_600,
    });
    expect(retry).toEqual(ack);
    expect(() =>
      engine.answer({
        actorId: 'host',
        questionId: state.question!.id,
        choice: 'HIGHER',
        requestId: 'finish-new',
        receivedAt: 1_600,
      }),
    ).toThrow(/not accepting/i);
  });

  it('removes a kicked player from future standings', () => {
    const engine = makeEngine();
    engine.sweep(0);
    const state = engine.stateFor('host', 0);
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'r1',
      receivedAt: 100,
    });
    engine.removePlayer('guest');
    expect(() => engine.stateFor('guest', 100)).toThrow(EngineError);
    engine.sweep(1_000);
    expect(engine.standings().map((row) => row.actorId)).toEqual(['host']);
    expect(engine.finalScores().map((row) => row.actorId)).toEqual(['host']);
  });
});
