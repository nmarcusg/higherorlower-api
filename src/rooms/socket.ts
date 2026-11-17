import type { Server, Socket } from 'socket.io';
import type { PrismaClient } from '@prisma/client';
import { hashToken } from '../middleware/game-auth';
import { EngineError } from './engine';
import type { RoomRuntime } from './runtime';
import { socketAnswerSchema } from './schemas';

export interface RoomSocketDeps {
  prisma: PrismaClient;
  runtime: RoomRuntime;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function safeError(err: unknown): { code: string; message: string } {
  if (err instanceof EngineError) return { code: err.code, message: err.message };
  return { code: 'ROOM_ERROR', message: 'Room command failed.' };
}

/**
 * Attach Socket.IO gameplay to the HTTP server.
 *
 * Handshake auth: `{ sessionId, gameToken }`. The token is hashed and matched
 * against the membership row; the socket never supplies its own actorId.
 * Lifecycle mutations remain HTTP-authoritative. Socket commands are only
 * attach/resync/answer.
 */
export function attachRoomSockets(io: Server, { prisma, runtime }: RoomSocketDeps): void {
  io.use(async (socket, next) => {
    const auth = socket.handshake.auth as { sessionId?: unknown; gameToken?: unknown };
    if (
      typeof auth.sessionId !== 'string' ||
      !SESSION_ID_PATTERN.test(auth.sessionId) ||
      typeof auth.gameToken !== 'string' ||
      !TOKEN_PATTERN.test(auth.gameToken)
    ) {
      next(new Error('UNAUTHORIZED'));
      return;
    }
    const tokenHash = hashToken(auth.gameToken);
    const membership = await prisma.gameResult.findFirst({
      where: { sessionId: auth.sessionId, tokenHash },
      select: {
        actorId: true,
        credentialExpiresAt: true,
        status: true,
        session: { select: { status: true } },
      },
    });
    if (!membership || membership.credentialExpiresAt.getTime() <= Date.now()) {
      next(new Error('UNAUTHORIZED'));
      return;
    }
    const terminal =
      membership.session.status === 'CANCELLED' || membership.session.status === 'FINISHED';
    if (membership.status !== 'ACTIVE' && !terminal) {
      next(new Error('FORBIDDEN'));
      return;
    }

    socket.data.roomSessionId = auth.sessionId;
    socket.data.roomActorId = membership.actorId;
    socket.data.roomTokenHash = tokenHash;
    next();
  });

  io.on('connection', (socket: Socket) => {
    const sessionId = socket.data.roomSessionId as string;
    const actorId = socket.data.roomActorId as string;
    const tokenHash = socket.data.roomTokenHash as string;

    void runtime.attach(sessionId, tokenHash, socket).catch((err: unknown) => {
      socket.emit('room:error', safeError(err));
      socket.disconnect(true);
    });

    socket.on('room:answer', async (payload: unknown, ack?: unknown) => {
      const respond = typeof ack === 'function' ? ack : undefined;
      try {
        const body = socketAnswerSchema.parse(payload);
        const accepted = await runtime.answer(sessionId, actorId, body);
        socket.emit('answer:accepted', accepted);
        respond?.({ ok: true, ...accepted });
      } catch (err) {
        const error = safeError(err);
        socket.emit('room:error', error);
        respond?.({ ok: false, error });
      }
    });

    socket.on('room:resync', (ack?: unknown) => {
      const respond = typeof ack === 'function' ? ack : undefined;
      try {
        const state = runtime.stateFor(sessionId, actorId);
        if (!state) {
          respond?.({ ok: false, error: { code: 'ROOM_NOT_RUNNING', message: 'This room is not running.' } });
          return;
        }
        socket.emit('room:state', state);
        respond?.({ ok: true, state });
      } catch (err) {
        respond?.({ ok: false, error: safeError(err) });
      }
    });

    socket.on('disconnect', () => {
      runtime.detach(socket);
    });
  });
}
