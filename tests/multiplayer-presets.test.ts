import { describe, expect, it } from 'vitest';
import {
  EngineError,
  SpeedEngine,
  type EnginePublicState,
} from '../src/rooms/engine';
import { ScoreRaceEngine } from '../src/rooms/score-race-engine';
import { readRoomSettings } from '../src/rooms/service';
import {
  PVP_SCORE_RACE_PRESET,
  PVP_SPEED_HP_PRESET,
  PVP_SPEED_PRESET,
  PVP_SPEED_STREAK_PRESET,
  presetForMode,
  type RoomSettings,
} from '../src/rooms/presets';
import type { Prisma } from '@prisma/client';

const ITEMS = [
  { id: 'a', name: 'Alpha', value: 10, displayValue: '10', imageUrl: null },
  { id: 'b', name: 'Beta', value: 20, displayValue: '20', imageUrl: null },
  { id: 'c', name: 'Gamma', value: 30, displayValue: '30', imageUrl: null },
];

const PLAYERS = [
  { actorId: 'host', nickname: 'Host' },
  { actorId: 'guest', nickname: 'Guest' },
];

function speed(settings: RoomSettings) {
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
    expect(presetForMode('PVP_SPEED').rulesVersion).toBe('pvp-speed-1.1.0');
    expect(presetForMode('PVP_SCORE_RACE').rulesVersion).toBe('pvp-score-race-1.1.0');
    expect(presetForMode('PVP_SPEED_STREAK').rulesVersion).toBe('pvp-speed-streak-1.1.0');
    expect(presetForMode('PVP_SPEED_HP').rulesVersion).toBe('pvp-speed-hp-1.1.0');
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
    ]);
    expect(PVP_SPEED_HP_PRESET.maxHp).toBe(100);
    expect(PVP_SPEED_HP_PRESET.wrongDamage).toBe(25);
    expect(PVP_SPEED_HP_PRESET.healPerCorrect).toBe(10);
  });
});

describe('frozen rules compatibility', () => {
  it('does not reinterpret an existing streak session with the corrected preset', () => {
    const legacy = {
      ...PVP_SPEED_STREAK_PRESET,
      rulesVersion: 'pvp-speed-streak-1.0.0',
      streakThresholds: [
        { atStreak: 3, multiplier: 1.25 },
        { atStreak: 5, multiplier: 1.5 },
        { atStreak: 8, multiplier: 2 },
      ],
    };
    const read = readRoomSettings({ settings: legacy as unknown as Prisma.JsonValue });
    expect(read.rulesVersion).toBe('pvp-speed-streak-1.0.0');
    expect(read.streakThresholds).toContainEqual({ atStreak: 8, multiplier: 2 });
  });
});

describe('shared mode identity', () => {
  it('carries the configured shared mode into serialized state', () => {
    for (const mode of ['PVP_SPEED', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP'] as const) {
      const settings = presetForMode(mode);
      const engine = speed({ ...settings, countdownMs: 0, roundCount: 2 });
      engine.sweep(0);
      const state = engine.stateFor('host', 0);
      expect(state.mode).toBe(mode);
      expect(state.rulesVersion).toBe(settings.rulesVersion);
    }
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

    // A retry of the previous question's request remains idempotent after advance.
    const retried = engine.answer({
      actorId: 'host',
      questionId: host.question!.id,
      choice: hostCorrect,
      requestId: 'h1',
      receivedAt: 300,
    });
    expect(retried).toEqual(ack);
    expect(engine.stateFor('host', 300).you.score).toBe(1);
  });

  it('keeps standings current and isolates returned snapshots', () => {
    const engine = race();
    engine.sweep(0);
    const first = engine.stateFor('host', 0);
    first.standings[0].score = 999;
    first.standings.pop();
    expect(engine.standings()).toHaveLength(2);
    expect(engine.standings().every((entry) => entry.score === 0)).toBe(true);

    engine.answer({ actorId: 'host', questionId: first.question!.id,
      choice: correctFor(first.question!), requestId: 'score', receivedAt: 100 });
    expect(engine.standings()[0]).toMatchObject({ actorId: 'host', score: 1, rank: 1 });
    engine.removePlayer('host');
    expect(engine.standings()).toEqual([expect.objectContaining({ actorId: 'guest', score: 0, rank: 1 })]);
  });

  it('invalidates cached standings for wrong answers and question advancement', () => {
    const engine = race();
    engine.sweep(0);
    const state = engine.stateFor('host', 0);
    const wrong = correctFor(state.question!) === 'HIGHER' ? 'LOWER' : 'HIGHER';
    engine.standings(); // populate cache before the zero-point answer

    engine.answer({ actorId: 'host', questionId: state.question!.id, choice: wrong, requestId: 'wrong', receivedAt: 100 });
    expect(engine.standings().find((entry) => entry.actorId === 'host')).toMatchObject({ score: 0, answered: true, roundNumber: 2 });

    engine.sweep(200);
    expect(engine.standings().find((entry) => entry.actorId === 'host')).toMatchObject({ answered: false, roundNumber: 2 });
  });

  it('finishes at the fixed match deadline and saves scores', () => {
    const engine = race();
    engine.sweep(0);
    const host = engine.stateFor('host', 0);
    const hostAck = engine.answer({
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
    const retried = engine.answer({
      actorId: 'host',
      questionId: host.question!.id,
      choice: correctFor(host.question!),
      requestId: 'h1',
      receivedAt: 1_300,
    });
    expect(retried).toEqual(hostAck);
    expect(() =>
      engine.answer({
        actorId: 'host',
        questionId: host.question!.id,
        choice: correctFor(host.question!),
        requestId: 'h1-new',
        receivedAt: 1_300,
      }),
    ).toThrow(/not accepting/i);
    expect(engine.finalScores()).toMatchObject([
      { actorId: 'host', score: 1 },
      { actorId: 'guest', score: 0 },
    ]);
  });
});

describe('PVP_SPEED_STREAK', () => {
  function streakEngine() {
    const engine = speed({
      ...PVP_SPEED_STREAK_PRESET,
      countdownMs: 0,
      roundDurationMs: 1_000,
      revealDurationMs: 100,
    });
    engine.sweep(0);
    return engine;
  }

  const timing = [
    { answerAt: 250, revealAt: 1_000 },
    { answerAt: 1_350, revealAt: 2_100 },
    { answerAt: 2_450, revealAt: 3_200 },
    { answerAt: 3_550, revealAt: 4_300 },
    { answerAt: 4_650, revealAt: 5_400 },
  ];

  it('exercises the shipped five-round preset thresholds and idempotent answers', () => {
    const engine = streakEngine();
    const expectedPoints = [775, 775, 968, 968, 1_162];
    timing.forEach((slot, index) => {
      const state = engine.stateFor('host', slot.answerAt);
      expect(state.phase).toBe('QUESTION');
      const ack = engine.answer({
        actorId: 'host',
        questionId: state.question!.id,
        choice: correctChoiceFor(state),
        requestId: `h${index + 1}`,
        receivedAt: slot.answerAt,
      });
      if (index === 0) {
        const retry = engine.answer({
          actorId: 'host',
          questionId: state.question!.id,
          choice: correctChoiceFor(state),
          requestId: 'h1',
          receivedAt: slot.answerAt + 1,
        });
        expect(retry).toEqual(ack);
        expect(() =>
          engine.answer({
            actorId: 'host',
            questionId: state.question!.id,
            choice: correctChoiceFor(state),
            requestId: 'h1-second',
            receivedAt: slot.answerAt + 2,
          }),
        ).toThrow(/already answered/i);
      }
      engine.sweep(slot.revealAt);
      const revealed = engine.stateFor('host', slot.revealAt);
      expect(revealed.you.streak).toBe(index + 1);
      expect(revealed.you.maxStreak).toBe(index + 1);
      expect(revealed.you.pointsThisRound).toBe(expectedPoints[index]);
      if (index < timing.length - 1) engine.sweep(slot.revealAt + 100);
    });
    engine.sweep(5_500);
    const final = engine.stateFor('host', 5_500);
    expect(final.phase).toBe('FINISHED');
    expect(final.you.maxStreak).toBe(5);
    expect(final.you.score).toBe(4_648);
    expect(engine.finalScores()[0]).toMatchObject({ actorId: 'host', maxStreak: 5 });
  });

  it('resets the streak after a wrong answer', () => {
    const engine = streakEngine();
    let state = engine.stateFor('host', 250);
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'w1',
      receivedAt: 250,
    });
    engine.sweep(1_000);
    engine.sweep(1_100);
    state = engine.stateFor('host', 1_350);
    const wrong = correctChoiceFor(state) === 'HIGHER' ? 'LOWER' : 'HIGHER';
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: wrong,
      requestId: 'w2',
      receivedAt: 1_350,
    });
    engine.sweep(2_100);
    expect(engine.stateFor('host', 2_100).you.streak).toBe(0);
    engine.sweep(2_200);
    state = engine.stateFor('host', 2_450);
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 'w3',
      receivedAt: 2_450,
    });
    engine.sweep(3_200);
    const after = engine.stateFor('host', 3_200);
    expect(after.you.streak).toBe(1);
    expect(after.you.pointsThisRound).toBe(775);
  });

  it('resets the streak after an unanswered timeout', () => {
    const engine = streakEngine();
    let state = engine.stateFor('host', 250);
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 't1',
      receivedAt: 250,
    });
    engine.sweep(1_000);
    engine.sweep(1_100);
    // Round 2 is deliberately unanswered.
    engine.sweep(2_100);
    expect(engine.stateFor('host', 2_100).you.streak).toBe(0);
    engine.sweep(2_200);
    state = engine.stateFor('host', 2_450);
    engine.answer({
      actorId: 'host',
      questionId: state.question!.id,
      choice: correctChoiceFor(state),
      requestId: 't3',
      receivedAt: 2_450,
    });
    engine.sweep(3_200);
    const after = engine.stateFor('host', 3_200);
    expect(after.you.streak).toBe(1);
    expect(after.you.pointsThisRound).toBe(775);
  });
});

describe('PVP_SPEED_HP', () => {
  it('heals correct answers by 10 HP without exceeding 100', () => {
    const engine = speed({
      ...PVP_SPEED_HP_PRESET,
      countdownMs: 0,
      roundCount: 5,
      roundDurationMs: 1_000,
      revealDurationMs: 100,
    });
    engine.sweep(0);
    expect(engine.stateFor('guest', 0).you.hp).toBe(100);
    let state = engine.stateFor('guest', 0);
    engine.answer({ actorId: 'guest', questionId: state.question!.id,
      choice: correctChoiceFor(state) === 'HIGHER' ? 'LOWER' : 'HIGHER',
      requestId: 'wrong', receivedAt: 100 });
    engine.sweep(1_000);
    expect(engine.stateFor('guest', 1_000).you.hp).toBe(75);

    for (const [round, expectedHp] of [[1, 85], [2, 95], [3, 100], [4, 100]] as const) {
      const start = round * 1_100;
      engine.sweep(start);
      state = engine.stateFor('guest', start);
      engine.answer({ actorId: 'guest', questionId: state.question!.id,
        choice: correctChoiceFor(state), requestId: `correct-${round}`, receivedAt: start + 100 });
      engine.sweep(start + 1_000);
      expect(engine.stateFor('guest', start + 1_000).you.hp).toBe(expectedHp);
    }
  });

  it('applies HP damage and elimination', () => {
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
    const eliminatingAck = engine.answer({
      actorId: 'guest',
      questionId: state.question!.id,
      choice: correctChoiceFor(state) === 'HIGHER' ? 'LOWER' : 'HIGHER',
      requestId: 'g2',
      receivedAt: 1_200,
    });
    engine.sweep(2_100);
    expect(engine.stateFor('guest', 2_100).you.hp).toBe(0);
    expect(engine.stateFor('guest', 2_100).you.eliminated).toBe(true);
    const eliminatedRetry = engine.answer({
      actorId: 'guest',
      questionId: state.question!.id,
      choice: 'HIGHER',
      requestId: 'g2',
      receivedAt: 2_200,
    });
    expect(eliminatedRetry).toEqual(eliminatingAck);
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
