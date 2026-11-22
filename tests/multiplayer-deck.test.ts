import { describe, expect, it } from 'vitest';
import { ItemDeck } from '../src/rooms/item-deck';
import { SpeedEngine } from '../src/rooms/engine';
import { ScoreRaceEngine } from '../src/rooms/score-race-engine';
import { PVP_SCORE_RACE_PRESET, PVP_SPEED_PRESET, PVP_SPEED_STREAK_PRESET, PVP_SPEED_HP_PRESET } from '../src/rooms/presets';

const items = Array.from({ length: 20 }, (_, i) => ({
  id: `item-${i}`, name: `Item ${i}`, value: i, displayValue: String(i), imageUrl: null,
}));

describe('multiplayer item decks', () => {
  it('draws every item once before reuse, then refills deterministically', () => {
    const run = () => {
      const deck = new ItemDeck(items, () => 0.37);
      return Array.from({ length: 20 }, () => deck.pair()).flatMap(({ left, right }) => [left.id, right.id]);
    };
    const draws = run();
    expect(new Set(draws.slice(0, 20)).size).toBe(20);
    expect(new Set(draws.slice(20)).size).toBe(20);
    expect(draws).toEqual(run());
  });

  it('skips ties without losing them and refills safely for small tied pools', () => {
    const tied = items.slice(0, 4).map((item, i) => ({ ...item, value: i === 3 ? 1 : 0 }));
    const deck = new ItemDeck(tied, () => 0.99);
    const pairs = Array.from({ length: 20 }, () => deck.pair());
    for (const { left, right } of pairs) {
      expect(left.id).not.toBe(right.id);
      expect(left.value).not.toBe(right.value);
    }
    expect(new Set(pairs.flatMap(({ left, right }) => [left.id, right.id])).size).toBe(4);
  });

  it.each([PVP_SPEED_PRESET, PVP_SPEED_STREAK_PRESET, PVP_SPEED_HP_PRESET])(
    'shares a non-repeating deck in $mode', (preset) => {
      const engine = new SpeedEngine({
        sessionId: 'speed', players: [{ actorId: 'a', nickname: 'A' }, { actorId: 'b', nickname: 'B' }],
        items, settings: { ...preset, countdownMs: 0, roundCount: 10, roundDurationMs: 1000, revealDurationMs: 0, maxHp: 10000 },
        startTime: 0, rulesVersion: 'test', random: () => 0.37,
      });
      const seen: string[] = [];
      for (let i = 0; i < 10; i++) {
        engine.sweep(i * 1000);
        const a = engine.stateFor('a', i * 1000).question!;
        const b = engine.stateFor('b', i * 1000).question!;
        expect(a).toEqual(b);
        seen.push(a.left.id, a.right.id);
      }
      expect(new Set(seen).size).toBe(20);
    },
  );

  it('keeps score-race player decks independent and questions private', () => {
    const engine = new ScoreRaceEngine({
      sessionId: 'race', players: [{ actorId: 'a', nickname: 'A' }, { actorId: 'b', nickname: 'B' }],
      items, settings: { ...PVP_SCORE_RACE_PRESET, countdownMs: 0, feedbackDelayMs: 0 },
      startTime: 0, rulesVersion: 'test', random: () => 0.37,
      questionIds: (() => { let n = 0; return () => `q${++n}`; })(),
    });
    engine.sweep(0);
    const guest = engine.stateFor('b', 0).question!;
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) {
      const question = engine.stateFor('a', i).question!;
      seen.push(question.left.id, question.right.id);
      expect(question.right).not.toHaveProperty('value');
      engine.answer({ actorId: 'a', questionId: question.id, choice: 'HIGHER', requestId: `r${i}`, receivedAt: i });
      engine.sweep(i);
      expect(engine.stateFor('b', i).question).toEqual(guest);
    }
    expect(new Set(seen).size).toBe(20);
  });
});
