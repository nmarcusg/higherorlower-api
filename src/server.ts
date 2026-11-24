import './bootstrap-env';
import { createServer } from 'node:http';
import { Server as SocketServer } from 'socket.io';
import { loadEnv } from './env';
import { disconnectPrisma, getPrisma } from './prisma';
import { createApp } from './app';
import { GameRuntime } from './games/runtime';
import { cancelOrphanedSessions, createPrismaFinalizer } from './games/service';
import { cancelExpiredLobbies } from './rooms/service';
import { createRoomFinalizer, RoomRuntime } from './rooms/runtime';
import { attachRoomSockets } from './rooms/socket';
import { createSocketOptions } from './rooms/socket-options';
import { runDailyRollup } from './admin/rollup';

async function main(): Promise<void> {
  const env = loadEnv();
  const prisma = getPrisma();
  const runtime = new GameRuntime({
    finalizer: createPrismaFinalizer(prisma),
    sweepIntervalMs: 250,
  });
  let finalizeError: (err: unknown) => void = () => undefined;
  const roomRuntime = new RoomRuntime({
    prisma,
    finalizer: createRoomFinalizer(prisma),
    credentialTtlMs: env.gameTokenTtlDays * 86_400_000,
    sweepIntervalMs: 100,
    onFinalizeError: (err) => finalizeError(err),
  });
  const app = createApp({ env, prisma, runtime, roomRuntime });
  const logger = app.locals.logger as {
    info: (obj: unknown, msg?: string) => void;
    warn: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
  };
  finalizeError = () => {
    logger.error({ code: 'ROOM_FINALIZE_FAILED' }, 'room result finalization failed; will retry');
  };

  // A restart cancels orphaned active sessions instead of pretending to recover.
  try {
    const cancelled = await cancelOrphanedSessions(prisma);
    if (cancelled > 0) {
      logger.warn({ count: cancelled }, 'cancelled orphaned sessions from a previous process');
    }
  } catch (err) {
    logger.error({ code: 'ORPHAN_CANCEL_FAILED' }, 'could not cancel orphaned sessions');
  }

  runtime.start();

  // Lobbies that never start expire without deleting their rows.
  const lobbySweep = setInterval(() => {
    void cancelExpiredLobbies(prisma).catch(() => {
      logger.error({ code: 'LOBBY_SWEEP_FAILED' }, 'could not cancel expired lobbies');
    });
  }, 60_000);
  lobbySweep.unref();

  // Hourly idempotent analytics rollup into `daily_metrics`.
  const rollupSweep = setInterval(() => {
    void runDailyRollup(prisma).catch(() => {
      logger.error({ code: 'DAILY_ROLLUP_FAILED' }, 'could not run hourly daily metrics rollup');
    });
  }, 3_600_000);
  rollupSweep.unref();

  const server = createServer(app);
  const io = new SocketServer(server, createSocketOptions(env.frontendOrigins));
  attachRoomSockets(io, {
    prisma,
    runtime: roomRuntime,
    trustProxy: env.trustProxy,
    limits: {
      maxConnectionsPerIp: env.roomLimits?.maxSocketConnectionsPerIp,
      maxEventsPerSecond: env.roomLimits?.maxEventsPerSecond,
    },
  });
  roomRuntime.start();

  server.listen(env.port, () => {
    logger.info({ port: env.port }, 'server listening');
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    clearInterval(lobbySweep);
    clearInterval(rollupSweep);
    roomRuntime.stop();
    roomRuntime.closeAll('CANCELLED');
    runtime.stop();
    runtime.cancelAll();
    io.close();
    server.close(() => {
      void disconnectPrisma().finally(() => process.exit(0));
    });
    // Force exit if connections do not drain promptly.
    setTimeout(() => process.exit(0), 5_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main().catch((err: unknown) => {
  // Configuration and startup errors are redacted and never include secrets.
  const message = err instanceof Error ? err.message : 'Unknown startup error.';
  process.stderr.write(`Failed to start server: ${message}\n`);
  process.exit(1);
});
