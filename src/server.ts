import './bootstrap-env';
import { loadEnv } from './env';
import { disconnectPrisma, getPrisma } from './prisma';
import { createApp } from './app';
import { GameRuntime } from './games/runtime';
import { cancelOrphanedSessions, createPrismaFinalizer } from './games/service';
import { cancelExpiredLobbies } from './rooms/service';

async function main(): Promise<void> {
  const env = loadEnv();
  const prisma = getPrisma();
  const runtime = new GameRuntime({
    finalizer: createPrismaFinalizer(prisma),
    sweepIntervalMs: 250,
  });
  const app = createApp({ env, prisma, runtime });
  const logger = app.locals.logger as {
    info: (obj: unknown, msg?: string) => void;
    warn: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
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

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port }, 'server listening');
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    clearInterval(lobbySweep);
    runtime.stop();
    runtime.cancelAll();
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
