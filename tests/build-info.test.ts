import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import { buildInfo } from '../src/build-info';
import type { Env } from '../src/env';
import { GameRuntime } from '../src/games/runtime';

const HEX = '0123456789abcdef0123456789abcdef01234567';

describe('buildInfo', () => {
  it('prefers BUILD_COMMIT and normalizes it', () => {
    const info = buildInfo('production', {
      BUILD_COMMIT: HEX.toUpperCase(),
      RENDER_GIT_COMMIT: 'ffffffffffffffffffffffffffffffffffffffff',
    });
    expect(info.commit).toBe(HEX);
    expect(info.commitShort).toBe(HEX.slice(0, 7));
    expect(info.environment).toBe('production');
  });

  it('falls back to RENDER_GIT_COMMIT', () => {
    const info = buildInfo('production', { RENDER_GIT_COMMIT: HEX });
    expect(info.commit).toBe(HEX);
    expect(info.commitShort).toBe(HEX.slice(0, 7));
  });

  it('returns unknown for missing or malformed commits', () => {
    for (const source of [{}, { RENDER_GIT_COMMIT: 'not-a-sha' }, { BUILD_COMMIT: '1234' }]) {
      const info = buildInfo('test', source);
      expect(info.commit).toBe('unknown');
      expect(info.commitShort).toBeNull();
    }
  });

  it('normalizes a valid BUILD_TIME and ignores an invalid one', () => {
    const valid = buildInfo('production', { BUILD_TIME: '2026-11-17T06:00:00Z' });
    expect(valid.builtAt).toBe('2026-11-17T06:00:00.000Z');

    const invalid = buildInfo('production', { BUILD_TIME: 'not-a-date' });
    expect(invalid.builtAt).toBeNull();
  });

  it('never serializes secret-like environment values', () => {
    const info = buildInfo('production', {
      BUILD_COMMIT: HEX,
      DATABASE_URL: 'postgres://secret',
      SUPABASE_ANON_KEY: 'secret',
      TMDB_API_KEY: 'secret',
      GAME_TOKEN_TTL_DAYS: '7',
    });
    const serialized = JSON.stringify(info).toLowerCase();
    for (const forbidden of ['database_url', 'supabase', 'tmdb', 'token', 'secret', 'password']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(Object.keys(info).sort()).toEqual(
      ['builtAt', 'commit', 'commitShort', 'environment', 'node', 'service', 'version'].sort(),
    );
  });
});

describe('GET /api/v1/version', () => {
  const testEnv: Env = {
    nodeEnv: 'test',
    port: 0,
    databaseUrl: '',
    frontendOrigins: [],
    gameTokenTtlDays: 7,
    rateLimit: {
      windowMs: 60_000,
      max: 100_000,
      sessionMax: 100_000,
      answerMax: 100_000,
      readMax: 100_000,
    },
    logLevel: 'fatal',
    supabase: {},
    trustProxy: 0,
    tmdbApiKey: undefined,
    providerKeys: {},
  };

  let runtime: GameRuntime;
  let server: Server;
  let baseUrl: string;
  const previousCommit = process.env.BUILD_COMMIT;

  beforeAll(async () => {
    process.env.BUILD_COMMIT = HEX;
    runtime = new GameRuntime({
      finalizer: { finalize: async () => undefined },
      sweepIntervalMs: 100_000,
    });
    const app = createApp({
      env: testEnv,
      prisma: {} as PrismaClient,
      runtime,
    });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    runtime?.stop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousCommit === undefined) delete process.env.BUILD_COMMIT;
    else process.env.BUILD_COMMIT = previousCommit;
  });

  it('serves safe build identity without authentication', async () => {
    const res = await fetch(`${baseUrl}/api/v1/version`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.service).toBe('higher-or-lower-api');
    expect(body.commit).toBe(HEX);
    expect(body.commitShort).toBe(HEX.slice(0, 7));
    expect(body.environment).toBe('test');
    expect(typeof body.version).toBe('string');
    expect(typeof body.node).toBe('string');
  });
});
