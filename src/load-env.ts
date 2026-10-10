import { existsSync } from 'node:fs';

/**
 * Explicitly load a local `.env` file into `process.env`.
 *
 * Node 22 ships `process.loadEnvFile()`, so no dependency is required. This
 * module is imported only by entry points (the server, the seed script and the
 * provider import). Pure engine/runtime modules must never import it so their
 * tests stay independent of the environment and Prisma.
 */
export function loadDotEnv(path = process.env.ENV_FILE || '.env'): void {
  if (!existsSync(path)) return;
  process.loadEnvFile(path);
}
