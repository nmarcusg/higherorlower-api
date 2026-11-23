import { describe, expect, it } from 'vitest';
import { readRoomSettings } from '../src/rooms/service';
import { createRoomSchema, transferHostSchema, updateRoomSettingsSchema } from '../src/rooms/schemas';

const createBody = (mode: string, extras: Record<string, unknown> = {}) => ({
  playsetId: 'public-set', nickname: 'Host', mode, ...extras,
});

describe('host configurable room settings', () => {
  it('accepts supported settings and defaults them when omitted', () => {
    expect(createRoomSchema.safeParse(createBody('PVP_SCORE_RACE')).success).toBe(true);
    expect(createRoomSchema.safeParse(createBody('PVP_SCORE_RACE', { matchDurationMinutes: 15 })).success).toBe(true);
    expect(createRoomSchema.safeParse(createBody('PVP_SPEED', { roundCount: 30, answerTimeSeconds: 3 })).success).toBe(true);
    expect(createRoomSchema.safeParse(createBody('PVP_SPEED_HP', { roundCount: 5, answerTimeSeconds: 10 })).success).toBe(true);
    expect(createRoomSchema.safeParse(createBody('PVP_SPEED_STREAK')).success).toBe(true);

    const race = readRoomSettings({ settings: { mode: 'PVP_SCORE_RACE' } });
    const rounds = readRoomSettings({ settings: { mode: 'PVP_SPEED' } });
    expect(race.matchDurationMs).toBe(300_000);
    expect(rounds.roundCount).toBe(5);
    expect(rounds.roundDurationMs).toBe(15_000);
  });

  it('rejects out of range, fractional, unsupported, and mode-irrelevant settings', () => {
    for (const minutes of [0, 16, 2.5]) {
      expect(createRoomSchema.safeParse(createBody('PVP_SCORE_RACE', { matchDurationMinutes: minutes })).success).toBe(false);
    }
    for (const rounds of [4, 31, 5.5]) {
      expect(createRoomSchema.safeParse(createBody('PVP_SPEED', { roundCount: rounds })).success).toBe(false);
    }
    for (const seconds of [1, 4, 20, 3.5]) {
      expect(createRoomSchema.safeParse(createBody('PVP_SPEED', { answerTimeSeconds: seconds })).success).toBe(false);
    }
    expect(createRoomSchema.safeParse(createBody('PVP_SPEED', { matchDurationMinutes: 5 })).success).toBe(false);
    expect(createRoomSchema.safeParse(createBody('PVP_SCORE_RACE', { roundCount: 5 })).success).toBe(false);
    expect(createRoomSchema.safeParse(createBody('PVP_SCORE_RACE', { answerTimeSeconds: 15 })).success).toBe(false);
  });

  it('preserves frozen settings on read, including legacy short round durations', () => {
    const race = readRoomSettings({ settings: { mode: 'PVP_SCORE_RACE', matchDurationMs: 42_000 } });
    const rounds = readRoomSettings({ settings: { mode: 'PVP_SPEED', roundCount: 2, roundDurationMs: 3_000 } });
    expect(race.matchDurationMs).toBe(42_000);
    expect(rounds.roundCount).toBe(2);
    expect(rounds.roundDurationMs).toBe(3_000);
  });

  it('validates updateRoomSettingsSchema patches and transferHostSchema payloads', () => {
    expect(updateRoomSettingsSchema.safeParse({ mode: 'PVP_SPEED', roundCount: 5, answerTimeSeconds: 15 }).success).toBe(true);
    expect(updateRoomSettingsSchema.safeParse({ mode: 'PVP_SCORE_RACE', matchDurationMinutes: 5 }).success).toBe(true);
    expect(updateRoomSettingsSchema.safeParse({ mode: 'PVP_SPEED', roundCount: 0 }).success).toBe(false);
    expect(updateRoomSettingsSchema.safeParse({ mode: 'PVP_SPEED', answerTimeSeconds: 0 }).success).toBe(false);

    const validActorId = '11111111-1111-4111-8111-111111111111';
    expect(transferHostSchema.safeParse({ actorId: validActorId }).success).toBe(true);
    expect(transferHostSchema.safeParse({ actorId: 'not-a-uuid' }).success).toBe(false);
    expect(transferHostSchema.safeParse({ actorId: validActorId, extra: true }).success).toBe(false);
  });
});
