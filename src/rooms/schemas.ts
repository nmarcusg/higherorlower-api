import { z } from 'zod';

const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Invalid identifier.');

const roomId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9-]+$/, 'Invalid room id.');

const nickname = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .regex(/^[^\u0000-\u001F\u007F]+$/, 'Invalid nickname.');

const roomCode = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .pipe(
    z
      .string()
      .length(6)
      .regex(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/, 'Invalid room code.'),
  );

const actorId = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    'Invalid actor id.',
  );

/** Stable per-browser id so one tab cannot take two seats in the same room. */
const deviceId = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid device id.');

const createRoomBaseSchema = z.object({
    playsetId: identifier,
    nickname,
    deviceId: deviceId.optional(),
    mode: z.enum(['PVP_SPEED', 'PVP_SCORE_RACE', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP']),
    /** Score race length; accepted only for PVP_SCORE_RACE. */
    matchDurationMinutes: z.number().int().min(1).max(15).optional(),
    /** Round-based modes only. */
    roundCount: z.number().int().min(5).max(30).optional(),
    /** Round-based modes only; maps to roundDurationMs in frozen settings. */
    answerTimeSeconds: z.union([z.literal(3), z.literal(5), z.literal(10), z.literal(15)]).optional(),
  }).strict();

export const createRoomSchema = createRoomBaseSchema.superRefine((value, ctx) => {
  if (value.mode === 'PVP_SCORE_RACE') {
    if (value.roundCount !== undefined || value.answerTimeSeconds !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'Round count and answer time apply only to round-based modes.' });
    }
  } else if (value.matchDurationMinutes !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'Match duration applies only to score race rooms.' });
  }
});

/** Host-only lobby edits; same field rules as create, all optional. */
export const updateRoomSettingsSchema = z
  .object({
    mode: z.enum(['PVP_SPEED', 'PVP_SCORE_RACE', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP']).optional(),
    playsetId: identifier.optional(),
    matchDurationMinutes: z.number().int().min(1).max(15).optional(),
    roundCount: z.number().int().min(5).max(30).optional(),
    answerTimeSeconds: z.union([z.literal(3), z.literal(5), z.literal(10), z.literal(15)]).optional(),
  })
  .strict();

export const joinRoomSchema = z
  .object({
    code: roomCode,
    nickname,
    deviceId: deviceId.optional(),
  })
  .strict();

export const roomIdParamSchema = z.object({ id: roomId });
export const previewRoomQuerySchema = z.object({
  code: z
    .string()
    .trim()
    .transform((value) => value.toUpperCase())
    .pipe(
      z
        .string()
        .min(4)
        .max(16)
        .regex(/^[A-Z0-9]+$/, 'Invalid room code.'),
    ),
});
export const setLobbyRoleSchema = z
  .object({
    role: z.enum(['PLAYER', 'SPECTATOR']),
  })
  .strict();
export const kickPlayerSchema = z.object({ actorId }).strict();
export const transferHostSchema = z.object({ actorId }).strict();
export const socketAnswerSchema = z
  .object({
    questionId: z.string().min(1).max(64),
    choice: z.enum(['HIGHER', 'LOWER']),
    requestId: z.string().min(1).max(64),
  })
  .strict();

export type CreateRoomBody = z.infer<typeof createRoomSchema>;
export type UpdateRoomSettingsBody = z.infer<typeof updateRoomSettingsSchema>;
export type JoinRoomBody = z.infer<typeof joinRoomSchema>;
export type SetLobbyRoleBody = z.infer<typeof setLobbyRoleSchema>;
export type KickPlayerBody = z.infer<typeof kickPlayerSchema>;
export type TransferHostBody = z.infer<typeof transferHostSchema>;
export type SocketAnswerBody = z.infer<typeof socketAnswerSchema>;
