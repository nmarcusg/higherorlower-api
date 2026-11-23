import { describe, expect, it } from 'vitest';
import { SpeedEngine } from '../src/rooms/engine';
import { ScoreRaceEngine } from '../src/rooms/score-race-engine';
import { PVP_SCORE_RACE_PRESET, PVP_SPEED_HP_PRESET, PVP_SPEED_PRESET, PVP_SPEED_STREAK_PRESET } from '../src/rooms/presets';

const items = [
  { id: 'a', name: 'Alpha', value: 10, displayValue: '10', imageUrl: null },
  { id: 'b', name: 'Beta', value: 20, displayValue: '20', imageUrl: null },
  { id: 'c', name: 'Gamma', value: 30, displayValue: '30', imageUrl: null },
];

function makeSpeed(settings: typeof PVP_SPEED_PRESET) {
  return new SpeedEngine({ sessionId: 'watch-test', players: [{ actorId: 'a', nickname: 'A' }, { actorId: 'b', nickname: 'B' }], items,
    settings: { ...settings, countdownMs: 0, roundCount: 3, roundDurationMs: 1000, revealDurationMs: 100 }, startTime: 0, rulesVersion: 'v1', random: () => 0.2, questionIds: () => 'q1' });
}

describe('forfeit and spectator watch projection', () => {
  it.each([PVP_SPEED_PRESET, PVP_SPEED_STREAK_PRESET, PVP_SPEED_HP_PRESET])('freezes and preserves speed engine standings', (settings) => {
    const engine = makeSpeed(settings);
    engine.sweep(0);
    const state = engine.stateFor('a', 0);
    engine.answer({ actorId: 'a', questionId: state.question!.id, choice: 'HIGHER', requestId: 'r', receivedAt: 100 });
    engine.sweep(1000);
    const before = engine.standings().find((p) => p.actorId === 'a')!;
    engine.forfeitPlayer('a');
    engine.sweep(1100);
    expect(() => engine.answer({ actorId: 'a', questionId: 'q1', choice: 'HIGHER', requestId: 'new', receivedAt: 1200 })).toThrow();
    const after = engine.standings().find((p) => p.actorId === 'a')!;
    expect(after).toMatchObject({ score: before.score, hp: before.hp, streak: before.streak, maxStreak: before.maxStreak, eliminated: true, forfeitReason: 'DISCONNECT_FORFEIT' });
    const watch = engine.watchState(1200);
    // Spectators follow the same card but never the answer or the next value.
    expect(watch.question).toBeTruthy();
    expect((watch.question as { right?: Record<string, unknown> } | null)?.right).not.toHaveProperty('value');
    expect(JSON.stringify(watch)).not.toContain('correctChoice');
    expect(watch.standings).toHaveLength(2);
  });

  it('freezes score race standings and shares the card without the answer', () => {
    const engine = new ScoreRaceEngine({ sessionId: 'watch-race', players: [{ actorId: 'a', nickname: 'A' }, { actorId: 'b', nickname: 'B' }], items,
      settings: { ...PVP_SCORE_RACE_PRESET, countdownMs: 0, matchDurationMs: 2000 }, startTime: 0, rulesVersion: 'v1', random: () => 0.2, questionIds: () => 'race-q' });
    engine.sweep(0);
    const state = engine.stateFor('a', 0);
    engine.answer({ actorId: 'a', questionId: state.question!.id, choice: 'HIGHER', requestId: 'r', receivedAt: 100 });
    const before = engine.standings().find((p) => p.actorId === 'a')!;
    engine.forfeitPlayer('a');
    engine.sweep(500);
    expect(() => engine.answer({ actorId: 'a', questionId: 'race-q', choice: 'HIGHER', requestId: 'new', receivedAt: 600 })).toThrow();
    expect(engine.standings().find((p) => p.actorId === 'a')).toMatchObject({ score: before.score, eliminated: true, forfeitReason: 'DISCONNECT_FORFEIT' });
    const watch = engine.watchState(600);
    // Score Race gives every player their own question, so spectators get the
    // standings only — and never the answer.
    expect(JSON.stringify(watch)).not.toContain('correctChoice');
    expect(watch.standings).toHaveLength(2);
  });
});
