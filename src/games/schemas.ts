import { z } from 'zod';

const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Invalid identifier.');

const sessionId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9-]+$/, 'Invalid session id.');

const deviceId = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid device id.');

/** `POST /sessions`. Strict: unknown authority fields are rejected. */
export const createSessionSchema = z
  .object({
    playsetId: identifier,
    mode: z.enum(['CLASSIC', 'TIME_ATTACK']),
    deviceId: deviceId.optional(),
  })
  .strict();

/** `POST /sessions/:id/answers`. Strict: client score/timer fields are rejected. */
export const submitAnswerSchema = z
  .object({
    questionId: z.string().min(1).max(64),
    choice: z.enum(['HIGHER', 'LOWER']),
    requestId: z.string().min(1).max(128),
  })
  .strict();

export const sessionIdParamSchema = z.object({ id: sessionId });

export type CreateSessionBody = z.infer<typeof createSessionSchema>;
export type SubmitAnswerBody = z.infer<typeof submitAnswerSchema>;
