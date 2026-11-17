import { describe, expect, it } from 'vitest';
import {
  EngineError,
  SpeedEngine,
  type EnginePublicState,
} from '../src/rooms/engine';
import { ScoreRaceEngine } from '../src/rooms/score-race-engine';
import {
  PVP_SCORE_RACE_PRESET,
  PVP_SPEED_HP_PRESET,
  PVP_SPEED_PRESET,
  PVP_SPEED_STREAK_PRESET,
  presetForMode,
} from '../src/rooms/presets';

const ITEMS = [
  { id: 'a', name: 'Alpha', value: 10, displayValue: '10', imageUrl: null },
  { id: 'b', name: 'Beta', value: 20, displayValue: '20', imageUrl: null },
  { id: 'c', name: 'Gamma', value: 30, displayValue: '30', imageUrl: null },
];

const PLAYERS = [
  { actorId: 'host', nickname: 'Host' },
  { actorId: 'guest', nickname: 'Guest' },
];

function speed(settings: typeof PVP_SPEED_PRESET) {
  let n = 0;
  const sequence = [0, 0.5, 0.1, 0.9, 0.2, 0.7, 0.3, 0.6, 0.4, 0.8];
  return new SpeedEngine({
    sessionId: 'preset-test',
    players: PLAYERS,
    items: ITEMS,
    settings,
    startTime: 0,
    rulesVersion: settings.rulesVersion,
    random: () => sequence[n++ % sequence.length],
    questionIds: (() => {
      let q = 0;
      return () => `q${++q}`;
    })(),
  });
}

function correctChoiceFor(state: EnginePublicState): 'HIGHER' | 'LOWER' {
  const left = ITEMS.find((item) => item.id === state.question?.left.id);
  const right = ITEMS.find((item) => item.id === state.question?.right.id);
  if (!left || !right) throw new Error('missing question');
  return right.value > left.value ? 'HIGHER' : 'LOWER';
}

describe('multiplayer presets', () => {
  it('uses separate mode IDs and rules versions', () => {
    expect(presetForMode('PVP_SPEED').rulesVersion).toBe('pvp-speed-1.0.0');
    expect(presetForMode('PVP_SCORE_RACE').rulesVersion).toBe('pvp-score-race-1.0.0');
    expect(presetForMode('PVP_SPEED_STREAK').rulesVersion).toBe('pvp-speed-streak-1.0.0');
    expect(presetForMode('PVP_SPEED_HP').rulesVersion).toBe('pvp-speed-hp-1.0.0');
    expect(new Set([
      presetForMode('PVP_SPEED').rulesVersion,
      presetForMode('PVP_SCORE_RACE').rulesVersion,
      presetForMode('PVP_SPEED_STREAK').rulesVersion,
      presetForMode('PVP_SPEED_HP').rulesVersion,
    ]).size).toBe(4);
    expect(PVP_SCORE_RACE_PRESET.matchDurationMs).toBe(300_000);
    expect(PVP_SCORE_RACE_PRESET.feedbackDelayMs).toBe(500);
    expect(PVP_SPEED_STREAK_PRESET.streakThresholds).toEqual([
      { atStreak: 3, multiplier: 1.25 },
      { atStreak: 5, multiplier: 1.5 },
      { atStreak: 8, multiplier: 2 },
    ]);
    expect(PVP_SPEED_HP_PRESET.maxHp).toBe(100);
    expect(PVP_SPEED_HP_PRESET.wrongDamage).toBe(25);
    expect(PVP_SPEED_HP_PRESET.healPerCorrect).toBe(0);
  });
});

describe('PVP_SCORE_RACE', () => {
  function race() {
    let n = 0;
    const sequence = [0, 0.5, 0.1, 0.9, 0.2, 0.7, 0.3, 0.6];
    let q = 0;
    return new ScoreRaceEngine({
      sessionId: 'race-test',
      players: PLAYERS,
      items: ITEMS,
      settings: {
        ...PVP_SCORE_RACE_PRESET,
        countdownMs: 0,
        matchDurationMs: 1_200,
        feedbackDelayMs: 100,
      },
      startTime: 0,
      rulesVersion: PVP_SCORE_RACE_PRESET.rulesVersion,
      random: () => sequence[n++ % sequence.length],
      questionIds: () => `r${++q}`,
    });
  }

  function correctFor(question: { left: { id: string }; right: { id: string } }): 'HIGHER' | 'LOWER' {
    const left = ITEMS.find((item) => item.id === question.left.id);
    const right = ITEMS.find((item) => item.id === question.right.id);
    if (!left || !right) throw new Error('missing question');
    return right.value > left.value ? 'HIGHER' : 'LOWER';
  }

  it('progresses players independently with private correctness', () => {
    const engine = race();
    const events = engine.sweep(0);
    expect(events.map((event) => event.actorId).sort()).toEqual(['guest', 'host']);
    const host = engine.stateFor('host', 0);
    const guest = engine.stateFor('guest', 0);
    expect(host.question?.id).not.toBe(guest.question?.id);
    expect(host.matchEndsAt).toBe(1_200);
    expect(host.question?.right).not.toHaveProperty('value');
    expect(host.standings.map((row) => row.score)).toEqual([0, 0]);

    const hostCorrect = correctFor(host.question!);
    const ack = engine.answer({
      actorId: 'host',
      questionId: host.question!.id,
      choice: hostCorrect,
      requestId: 'h1',
      receivedAt: 100,
    });
    expect(ack).toMatchObject({ correct: true, points: 1, score: 1, nextQuestionAt: 200 });
    expect(engine.stateFor('guest', 100).standings.map((row) => row.score).sort()).toEqual([0, 1]);
    expect(engine.stateFor('host', 100).question?.right.value).toBeDefined();
    expect(engine.stateFor('host', 100).you.correct).toBe(true);

    const guestWrong = correctFor(guest.question!) === 'HIGHER' ? 'LOWER' : 'HIGHER';
    const guestAck = engine.answer({
      actorId: 'guest',
      questionId: guest.question!.id,
      choice: guestWrong,
      requestId: 'g1',
      receivedAt: 150,
    });
    expect(guestAck).toMatchObject({ correct: false, points: 0, score: 0, nextQuestionAt: 250 });

    expect(engine.sweep(199).filter((event) => event.actorId === 'host')).toEqual([]);
    const advanced = engine.sweep(200);
    expect(advanced).toEqual([
      expect.objectContaining({ type: 'QUESTION_OPENED', actorId: 'host' }),
    ]);
    expect(engine.stateFor('host', 200).question?.id).not.toBe(host.question?.id);
    expect(engine.stateFor('guest', 200).question?.id).toBe(guest.question?.id);
  });

  it('finishes at the fixed match deadline and saves scores', () => {
    const engine = race();
    engine.sweep(0);
    const host = engine.stateFor('host', 0);
    engine.answer({
      actorId: 'host',
      questionId: host.question!.id,
      choice: correctFor(host.question!),
      requestId: 'h1',
      receivedAt: 100,
    });
    const guest = engine.stateFor('guest', 0);
    expect(() =>
      engine.answer({
        actorId: 'guest',
        questionId: guest.question!.id,
        choice: correctFor(guest.question!),
        requestId: 'late',
        receivedAt: 1_200,
      }),
    ).toThrow(/deadline/i);
    const events = engine.sweep(1_200);
    expect(events.map((event) => event.type)).toEqual(['FINISHED']);
    expect(engine.phase).toBe('FINISHED');
    expect(engine.stateFor('host', 1_200).question).toBeNull();
    expect(engine.finalScores()).toMatchObject([
      { actorId: 'host', score: 1 },
      { actorId: 'guest', score: 0 },
    ]);
  });
});

describe('PVP_SPEED_STREAK', () => {
  it('applies the approved streak multiplier and resets on a miss', () => {
    const engine = speed({
      ...PVP_SPEED_STREAK_PRESET,
      countdownMs: 0,
      roundCount: 3,
      roundDurationMs: 1_000,
      revealDurationMs: 100,
    });
    engine.sweep(0);
    const timing = [
      { answerAt: 250, revealAt: 1_000 },
      { answerAt: 1_350, revealAt: 2_100 },
      { answerAt: 2_450, revealAt: 3_200 },
    ];
    timing.forEach((slot, index) => {
      const state = engine.stateFor('host', slot.answerAt);
      expect(state.phase).toBe('QUESTION');
      engine.answer({
        actorId: 'host',
        questionId: state.question!.id,
        choice: correctChoiceFor(state),
        requestId: `h${index + 1}`,
        receivedAt: slot.answerAt,
      });
      engine.sweep(slot.revealAt);
      const revealed = engine.stateFor('host', slot.revealAt);
      expect(revealed.you.streak).toBe(index + 1);
      if (index === 0) expect(revealed.you.pointsThisRound).toBe(775);
      if (index === 1) expect(revealed.you.pointsThisRound).toBe(775);
      if (index === 2) expect(revealed.you.pointsThisRound).toBe(968);
      if (index < 2) engine.sweep(slot.revealAt + 100);
    });
    engine.sweep(3_300);
    const final = engine.stateFor('host', 3_300);
    expect(final.phase).toBe('FINISHED');
    expect(final.you.maxStreak).toBe(3);
    expect(final.you.score).toBe(2_518);
    const scores = engine.finalScores();
    expect(scores[0]).toMatchObject({ actorId: 'host', maxStreak: 3 });
  });
});

describe('PVP_SPEED_HP', () => {
  it('applies HP damage, elimination and HP-free correct answers', () => {
    const engine = speed({
      ...PVP_SPEED_HP_PRESET,
      countdownMs: 0,
      roundCount: 3,
      roundDurationMs: 1_000,
      revealDurationMs: 100,
      maxHp: 100,
      wrongDamage: 60,
    });
    engine.sweep(0);
    let state = engine.stateFor('guest', 0);
    const wrong = correctChoiceFor(state) === 'HIGHER' ? 'LOWER' : 'HIGHER';
    engine.answer({
      actorId: 'guest',
      questionId: state.question!.id,
      choice: wrong,
      requestId: 'g1',
      receivedAt: 100,
    });
    engine.sweep(1_000);
    expect(engine.stateFor('guest', 1_000).you.hp).toBe(40);
    expect(engine.stateFor('guest', 1_000).you.eliminated).toBe(false);

    engine.sweep(1_100);
    state = engine.stateFor('guest', 1_100);
    engine.answer({
      actorId: 'guest',
      questionId: state.question!.id,
      choice: correctChoiceFor(state) === 'HIGHER' ? 'LOWER' : 'HIGHER',
      requestId: 'g2',
      receivedAt: 1_200,
    });
    engine.sweep(2_100);
    expect(engine.stateFor('guest', 2_100).you.hp).toBe(0);
    expect(engine.stateFor('guest', 2_100).you.eliminated).toBe(true);
    engine.sweep(2_200);
    state = engine.stateFor('guest', 2_200);
    expect(() =>
      engine.answer({
        actorId: 'guest',
        questionId: state.question!.id,
        choice: 'HIGHER',
        requestId: 'g3',
        receivedAt: 2_300,
      }),
    ).toThrow(EngineError);
    expect(engine.finalScores().find((row) => row.actorId === 'guest')).toMatchObject({
      finalHp: 0,
      eliminated: true,
      eliminationReason: 'HP_DEPLETED',
    });
  });
});
