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

export const createRoomSchema = z
  .object({
    playsetId: identifier,
    nickname,
    mode: z.enum(['PVP_SPEED', 'PVP_SCORE_RACE', 'PVP_SPEED_STREAK', 'PVP_SPEED_HP']),
  })
  .strict();

export const joinRoomSchema = z
  .object({
    code: roomCode,
    nickname,
  })
  .strict();

export const roomIdParamSchema = z.object({ id: roomId });
export const kickPlayerSchema = z.object({ actorId }).strict();
export const socketAnswerSchema = z
  .object({
    questionId: z.string().min(1).max(64),
    choice: z.enum(['HIGHER', 'LOWER']),
    requestId: z.string().min(1).max(64),
  })
  .strict();

export type CreateRoomBody = z.infer<typeof createRoomSchema>;
export type JoinRoomBody = z.infer<typeof joinRoomSchema>;
export type KickPlayerBody = z.infer<typeof kickPlayerSchema>;
export type SocketAnswerBody = z.infer<typeof socketAnswerSchema>;
