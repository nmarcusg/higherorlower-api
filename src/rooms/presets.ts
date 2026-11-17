import type { GameMode } from '@prisma/client';

export type RoomMode = Extract<GameMode, 'PVP_SPEED'>;

export const ROOM_MODES: readonly RoomMode[] = ['PVP_SPEED'] as const;

export const LOBBY_TTL_MS = 30 * 60_000;

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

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
}

/** Frozen rules for the first multiplayer preset. */
export const PVP_SPEED_PRESET: RoomSettings = Object.freeze({
  mode: 'PVP_SPEED',
  rulesVersion: 'pvp-speed-1.0.0',
  minPlayers: 2,
  maxPlayers: 8,
  lobbyTtlMs: LOBBY_TTL_MS,
  hostGraceMs: 60_000,
  countdownMs: 3_000,
  roundCount: 5,
  roundDurationMs: 15_000,
  revealDurationMs: 3_000,
});

export function presetForMode(mode: RoomMode): RoomSettings {
  switch (mode) {
    case 'PVP_SPEED':
      return PVP_SPEED_PRESET;
    default:
      return PVP_SPEED_PRESET;
  }
}
