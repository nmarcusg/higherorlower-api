import { defineConfig } from 'vitest/config';

/**
 * The DB-backed suites (`tests/api.test.ts` and `tests/creator-playsets.test.ts`)
 * share one PostgreSQL database. `tests/api.test.ts` asserts global row counts
 * (for example `playset.count() === 4`) and clears session/result tables in its
 * setup, so it must never be interleaved with another suite's writes. Run test
 * files sequentially to keep those assertions deterministic.
 */
export default defineConfig({
  test: {
    // Pin absence to an empty value before Prisma imports can load .env.
    // Database suites require an explicitly supplied disposable connection.
    env: { DATABASE_URL: process.env.DATABASE_URL ?? '' },
    fileParallelism: false,
  },
});
