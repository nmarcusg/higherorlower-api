import type { GameMode } from '@prisma/client';

export type RoomMode = Extract<
  GameMode,
  'PVP_SPEED' | 'PVP_SCORE_RACE' | 'PVP_SPEED_STREAK' | 'PVP_SPEED_HP'
>;

export const ROOM_MODES: readonly RoomMode[] = [
  'PVP_SPEED',
  'PVP_SCORE_RACE',
  'PVP_SPEED_STREAK',
  'PVP_SPEED_HP',
] as const;

export const LOBBY_TTL_MS = 30 * 60_000;

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

export type ScoringMode = 'speed' | 'streak' | 'hp';

export interface StreakThreshold {
  atStreak: number;
  multiplier: number;
}

export interface RoomSettings {
  mode: RoomMode;
  rulesVersion: string;
  minPlayers: number;
  maxPlayers: number;
  lobbyTtlMs: number;
  hostGraceMs: number;
  countdownMs: number;
  roundCount: number;
  roundDurationMs: number;
  revealDurationMs: number;
  scoringMode?: ScoringMode;
  matchDurationMs?: number;
  feedbackDelayMs?: number;
  maxHp?: number;
  wrongDamage?: number;
  healPerCorrect?: number;
  streakThresholds?: StreakThreshold[];
}

const BASE = {
  minPlayers: 2,
  maxPlayers: 35,
  lobbyTtlMs: LOBBY_TTL_MS,
  hostGraceMs: 60_000,
  countdownMs: 3_000,
  roundCount: 5,
  roundDurationMs: 15_000,
  revealDurationMs: 3_000,
} as const;

/** Frozen rules for the first multiplayer preset. */
export const PVP_SPEED_PRESET: RoomSettings = Object.freeze({
  ...BASE,
  mode: 'PVP_SPEED',
  rulesVersion: 'pvp-speed-1.1.0',
  scoringMode: 'speed',
});

export const PVP_SCORE_RACE_PRESET: RoomSettings = Object.freeze({
  ...BASE,
  mode: 'PVP_SCORE_RACE',
  rulesVersion: 'pvp-score-race-1.1.0',
  scoringMode: 'speed',
  matchDurationMs: 300_000,
  feedbackDelayMs: 500,
  roundCount: 0,
  roundDurationMs: 0,
  revealDurationMs: 0,
});

export const PVP_SPEED_STREAK_PRESET: RoomSettings = Object.freeze({
  ...BASE,
  mode: 'PVP_SPEED_STREAK',
  // Correction: the original preset advertised a ×2 tier at streak 8, but the
  // five-round match can never reach it. Keep the five-round length and the
  // reachable thresholds only.
  rulesVersion: 'pvp-speed-streak-1.1.0',
  scoringMode: 'streak',
  streakThresholds: [
    { atStreak: 3, multiplier: 1.25 },
    { atStreak: 5, multiplier: 1.5 },
  ],
});

export const PVP_SPEED_HP_PRESET: RoomSettings = Object.freeze({
  ...BASE,
  mode: 'PVP_SPEED_HP',
  rulesVersion: 'pvp-speed-hp-1.1.0',
  scoringMode: 'hp',
  maxHp: 100,
  wrongDamage: 25,
  healPerCorrect: 10,
});

const PRESETS: Record<RoomMode, RoomSettings> = {
  PVP_SPEED: PVP_SPEED_PRESET,
  PVP_SCORE_RACE: PVP_SCORE_RACE_PRESET,
  PVP_SPEED_STREAK: PVP_SPEED_STREAK_PRESET,
  PVP_SPEED_HP: PVP_SPEED_HP_PRESET,
};

export function isRoomMode(value: unknown): value is RoomMode {
  return typeof value === 'string' && value in PRESETS;
}

export function presetForMode(mode: RoomMode): RoomSettings {
  return PRESETS[mode];
}
