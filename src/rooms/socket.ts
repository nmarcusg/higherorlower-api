import type { Server, Socket } from 'socket.io';
import { resolveSocketClientIp } from './client-ip';
import type { PrismaClient } from '@prisma/client';
import { hashToken } from '../middleware/game-auth';
import { EngineError } from './engine';
import type { RoomRuntime } from './runtime';
import { socketAnswerSchema } from './schemas';
import { getRoomState } from './service';

export interface RoomSocketLimits {
  maxConnectionsPerIp: number;
  maxEventsPerSecond: number;
}

export interface RoomSocketDeps {
  prisma: PrismaClient;
  runtime: RoomRuntime;
  trustProxy?: number;
  limits?: Partial<RoomSocketLimits>;
}

const DEFAULT_LIMITS: RoomSocketLimits = {
  maxConnectionsPerIp: 50,
  maxEventsPerSecond: 20,
};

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
export function attachRoomSockets(io: Server, { prisma, runtime, limits, trustProxy = 0 }: RoomSocketDeps): void {
  const limitsValue: RoomSocketLimits = { ...DEFAULT_LIMITS, ...limits };
  const connectionsByIp = new Map<string, number>();
  const spectatorsByIp = new Map<string, number>();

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
        role: true,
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

    const ip = resolveSocketClientIp(socket.handshake.address, socket.handshake.headers['x-forwarded-for'], trustProxy);
    if (membership.role === 'SPECTATOR' && (spectatorsByIp.get(ip) ?? 0) >= 10) {
      next(new Error('ROOM_SPECTATOR_LIMIT'));
      return;
    }
    const current = connectionsByIp.get(ip) ?? 0;
    if (current >= limitsValue.maxConnectionsPerIp) {
      next(new Error('ROOM_CONNECTION_LIMIT'));
      return;
    }
    connectionsByIp.set(ip, current + 1);
    if (membership.role === 'SPECTATOR') spectatorsByIp.set(ip, (spectatorsByIp.get(ip) ?? 0) + 1);

    socket.data.roomSessionId = auth.sessionId;
    socket.data.roomActorId = membership.actorId;
    socket.data.roomRole = membership.role;
    socket.data.roomTokenHash = tokenHash;
    socket.data.roomIp = ip;
    next();
  });

  io.on('connection', (socket: Socket) => {
    const sessionId = socket.data.roomSessionId as string;
    const actorId = socket.data.roomActorId as string;
    const tokenHash = socket.data.roomTokenHash as string;
    const ip = socket.data.roomIp as string | undefined;
    let eventWindowStart = Date.now();
    let eventCount = 0;
    const allowEvent = (): boolean => {
      const now = Date.now();
      if (now - eventWindowStart >= 1_000) {
        eventWindowStart = now;
        eventCount = 0;
      }
      eventCount += 1;
      return eventCount <= limitsValue.maxEventsPerSecond;
    };

    void runtime.attach(sessionId, tokenHash, socket).catch((err: unknown) => {
      socket.emit('room:error', safeError(err));
      socket.disconnect(true);
    });

    socket.on('room:answer', async (payload: unknown, ack?: unknown) => {
      const respond = typeof ack === 'function' ? ack : undefined;
      if (!allowEvent()) {
        const error = { code: 'RATE_LIMITED', message: 'Too many room commands.' };
        socket.emit('room:error', error);
        respond?.({ ok: false, error });
        return;
      }
      try {
        const body = socketAnswerSchema.parse(payload);
        const accepted = await runtime.answer(sessionId, actorId, body, socket);
        socket.emit('answer:accepted', accepted);
        respond?.({ ok: true, ...accepted });
      } catch (err) {
        const error = safeError(err);
        socket.emit('room:error', error);
        respond?.({ ok: false, error });
      }
    });

    socket.on('room:resync', async (payload?: unknown, ack?: unknown) => {
      const respond =
        typeof ack === 'function'
          ? ack
          : typeof payload === 'function'
            ? payload
            : undefined;
      if (!allowEvent()) {
        const error = { code: 'RATE_LIMITED', message: 'Too many room commands.' };
        socket.emit('room:error', error);
        respond?.({ ok: false, error });
        return;
      }
      try {
        let state: unknown = runtime.stateFor(sessionId, actorId, socket);
        if (!state && runtime.isReadOnlyWatcherSocket(sessionId, actorId, socket)) {
          const view = await getRoomState(prisma, sessionId, tokenHash);
          state = runtime.readOnlyStateFor(sessionId, actorId, socket, view);
        }
        if (!state && runtime.isPostmatchSocket(sessionId, actorId, socket)) {
          state = await getRoomState(prisma, sessionId, tokenHash);
          if (!runtime.isPostmatchSocket(sessionId, actorId, socket)) {
            throw new EngineError(403, 'NOT_ATTACHED', 'Attach to the room before resyncing.');
          }
        }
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
      if (ip) {
        const remaining = (connectionsByIp.get(ip) ?? 1) - 1;
        if (remaining <= 0) connectionsByIp.delete(ip);
        else connectionsByIp.set(ip, remaining);
        if (socket.data.roomRole === 'SPECTATOR') {
          const spectatorRemaining = (spectatorsByIp.get(ip) ?? 1) - 1;
          if (spectatorRemaining <= 0) spectatorsByIp.delete(ip);
          else spectatorsByIp.set(ip, spectatorRemaining);
        }
      }
      runtime.detach(socket);
    });
  });
}
