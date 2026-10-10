import { loadDotEnv } from './load-env';

/**
 * Load environment variables BEFORE any module that reads `process.env` at
 * import time (notably `@prisma/client`, which auto-loads `.env`).
 *
 * Entry points must import this module FIRST: ESM evaluates imports in order, so
 * an `import './bootstrap-env';` placed above `@prisma/client` guarantees the
 * chosen file (`ENV_FILE`, default `.env`) is applied first. Because
 * `process.loadEnvFile()` does not override already-set variables, Prisma's own
 * `.env` load then leaves our values intact.
 */
loadDotEnv();
