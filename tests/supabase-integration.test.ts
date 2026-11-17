import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { createRequireCreator } from '../src/middleware/creator-auth';
import { errorHandler, notFoundHandler } from '../src/middleware/error-handler';
import { GameRuntime } from '../src/games/runtime';
import { createPrismaFinalizer } from '../src/games/service';
import { seedSyntheticFixtures } from '../prisma/seed';

/**
 * REAL local Supabase integration tests.
 *
 * Requires the Docker-based Supabase local stack (Auth + PostgreSQL) and is run
 * by `npm run test:supabase`, which starts the stack, applies the committed
 * Prisma migrations to an isolated database, and passes the local URLs/keys via
 * environment variables. Skipped entirely unless SUPABASE_TEST=1, so the normal
 * test suite stays fast and DB-free.
 *
 * No mocked Auth responses here: tokens come from the live local GoTrue server.
 * The protected creator route is mounted ONLY in this test harness.
 */
const ENABLED = process.env.SUPABASE_TEST === '1';

const SUPABASE_URL = process.env.SUPABASE_TEST_URL ?? '';
const ANON_KEY = process.env.SUPABASE_TEST_ANON_KEY ?? '';
const SERVICE_KEY = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY ?? '';
const JWT_EXPIRY_SECONDS = 8; // must match supabase/config.toml [auth] jwt_expiry

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe.skipIf(!ENABLED)('local Supabase integration', () => {
  let prisma: PrismaClient;
  let runtime: GameRuntime;
  let apiServer: Server;
  let creatorServer: Server;
  let apiUrl: string;
  let creatorUrl: string;
  let supa: SupabaseClient;
  let supaAdmin: SupabaseClient;

  let playsetId: string;
  let userId: string;
  let accessToken: string;
  const email = `hl-int-${Date.now()}-${randomUUID().slice(0, 8)}@example.com`;
  const password = 'Local-test-password-123!';
  const createdSessionIds: string[] = [];

  const env: Env = {
    nodeEnv: 'test',
    port: 0,
    databaseUrl: process.env.DATABASE_URL ?? '',
    frontendOrigins: [],
    gameTokenTtlDays: 7,
    rateLimit: { windowMs: 60_000, max: 100_000, sessionMax: 100_000, answerMax: 100_000, readMax: 100_000 },
    logLevel: 'fatal',
    supabase: { url: SUPABASE_URL, anonKey: ANON_KEY },
    trustProxy: 0,
    tmdbApiKey: undefined,
    providerKeys: {},
  };

  function listen(app: Express): Promise<{ server: Server; baseUrl: string }> {
    return new Promise((resolve) => {
      const server = createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
      });
    });
  }

  /** Minimal creator-only app: production middlewares, but a test-only route. */
  function buildCreatorApp(creatorEnv: Env): Express {
    const app = express();
    app.use(express.json({ limit: '32kb' }));
    const requireCreator = createRequireCreator(creatorEnv);
    const handler: express.RequestHandler = (req, res) => {
      res.json({
        creatorId: res.locals.creatorId,
        supplied: { bodyCreatorId: req.body?.creatorId ?? null, queryCreatorId: req.query.creatorId ?? null },
      });
    };
    app.get('/test/creator-only', requireCreator, handler);
    app.post('/test/creator-only', requireCreator, handler);
    app.use(notFoundHandler);
    app.use(errorHandler as unknown as express.ErrorRequestHandler);
    return app;
  }

  async function signIn(suffix = ''): Promise<{ token: string; id: string }> {
    const signupEmail = suffix ? `hl-int-${Date.now()}-${suffix}@example.com` : email;
    const { data: up, error: upErr } = await supa.auth.signUp({ email: signupEmail, password });
    if (upErr) throw upErr;
    const { data: inData, error: inErr } = await supa.auth.signInWithPassword({ email: signupEmail, password });
    if (inErr || !inData.session) throw inErr ?? new Error('no session');
    return { token: inData.session.access_token, id: inData.user!.id };
  }

  beforeAll(async () => {
    prisma = new PrismaClient();
    runtime = new GameRuntime({ finalizer: createPrismaFinalizer(prisma) });
    supa = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    supaAdmin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

    // Isolated test data: ensure a playset exists (idempotent fixtures).
    await seedSyntheticFixtures(prisma);
    const playset = await prisma.playset.findFirst({
      where: { status: 'PUBLISHED', visibility: 'PUBLIC' },
      orderBy: { id: 'asc' },
    });
    if (!playset) throw new Error('no seeded playset found in the isolated test database');
    playsetId = playset.id;

    const api = await listen(createApp({ env, prisma, runtime }));
    apiServer = api.server;
    apiUrl = api.baseUrl;
    const creator = await listen(buildCreatorApp(env));
    creatorServer = creator.server;
    creatorUrl = creator.baseUrl;

    const signedIn = await signIn();
    userId = signedIn.id;
    accessToken = signedIn.token;
  }, 60_000);

  afterAll(async () => {
    // Scoped cleanup: only rows this test created, plus the disposable auth user.
    try {
      if (createdSessionIds.length > 0) {
        await prisma.gameResult.deleteMany({ where: { sessionId: { in: createdSessionIds } } });
        await prisma.gameSession.deleteMany({ where: { id: { in: createdSessionIds } } });
      }
      if (userId) await supaAdmin.auth.admin.deleteUser(userId);
    } catch {
      /* best-effort cleanup */
    }
    runtime.stop();
    await new Promise<void>((r) => apiServer?.close(() => r()));
    await new Promise<void>((r) => creatorServer?.close(() => r()));
    await prisma.$disconnect();
  }, 30_000);

  it('derives creatorId from the verified Supabase user id', async () => {
    const res = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { creatorId: string };
    expect(body.creatorId).toBe(userId);
  });

  it('cannot be overridden by client-supplied creatorId', async () => {
    const res = await fetch(`${creatorUrl}/test/creator-only?creatorId=attacker`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ creatorId: 'attacker' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      creatorId: string;
      supplied: { bodyCreatorId: string | null; queryCreatorId: string | null };
    };
    expect(body.supplied.bodyCreatorId).toBe('attacker');
    expect(body.supplied.queryCreatorId).toBe('attacker');
    expect(body.creatorId).toBe(userId);
  });

  it('rejects missing, malformed and tampered tokens', async () => {
    const missing = await fetch(`${creatorUrl}/test/creator-only`);
    expect(missing.status).toBe(401);

    const malformed = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: 'Bearer not-a-jwt' },
    });
    expect(malformed.status).toBe(401);

    const tampered = `${accessToken.slice(0, -2)}${accessToken.endsWith('a') ? 'b' : 'a'}a`;
    const tamperedRes = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${tampered}` },
    });
    expect(tamperedRes.status).toBe(401);
  });

  it('separates creator and guest credentials in both directions', async () => {
    // A 64-hex guest token cannot authenticate as a creator.
    const asCreator = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${'a'.repeat(64)}` },
    });
    expect(asCreator.status).toBe(401);

    // A real Supabase token cannot authenticate a guest session route.
    const created = await fetch(`${apiUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playsetId, mode: 'CLASSIC' }),
    });
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    createdSessionIds.push(sessionId);

    const asGuest = await fetch(`${apiUrl}/api/v1/sessions/${sessionId}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(asGuest.status).toBe(401);
  });

  it('rejects an expired access token', async () => {
    const fresh = await signIn(`exp-${randomUUID().slice(0, 6)}`);
    const valid = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${fresh.token}` },
    });
    expect(valid.status).toBe(200);

    await sleep((JWT_EXPIRY_SECONDS + 2) * 1000);

    const expired = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${fresh.token}` },
    });
    expect(expired.status).toBe(401);

    await supaAdmin.auth.admin.deleteUser(fresh.id).catch(() => undefined);
  }, 40_000);

  it('records logout behaviour for the previously issued access token', async () => {
    const s = await signIn(`out-${randomUUID().slice(0, 6)}`);
    const before = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${s.token}` },
    });
    expect(before.status).toBe(200);

    await supa.auth.signOut();

    const after = await fetch(`${creatorUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${s.token}` },
    });
    // Record the ACTUAL result; do not assume immediate revocation.
    process.stdout.write(
      `[supabase-test] logout with same access token -> HTTP ${after.status} ` +
        `(${after.status === 200 ? 'still accepted until expiry' : 'rejected'})\n`,
    );
    expect([200, 401]).toContain(after.status);

    await supaAdmin.auth.admin.deleteUser(s.id).catch(() => undefined);
  }, 30_000);

  it('returns 503 when the auth provider is unavailable', async () => {
    const deadEnv: Env = { ...env, supabase: { url: 'http://127.0.0.1:1', anonKey: ANON_KEY } };
    const { server, baseUrl } = await listen(buildCreatorApp(deadEnv));
    try {
      const res = await fetch(`${baseUrl}/test/creator-only`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(res.status).toBe(503);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('persists a guest session and its ACTIVE membership row via Prisma', async () => {
    const created = await fetch(`${apiUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playsetId, mode: 'CLASSIC' }),
    });
    expect(created.status).toBe(201);
    const { sessionId, gameToken } = (await created.json()) as { sessionId: string; gameToken: string };
    createdSessionIds.push(sessionId);

    const state = await fetch(`${apiUrl}/api/v1/sessions/${sessionId}`, {
      headers: { authorization: `Bearer ${gameToken}` },
    });
    expect(state.status).toBe(200);

    const sessionRow = await prisma.gameSession.findUnique({ where: { id: sessionId } });
    expect(sessionRow).not.toBeNull();
    const membership = await prisma.gameResult.findFirst({ where: { sessionId } });
    expect(membership?.status).toBe('ACTIVE');
  });

  it('has no cloud configuration in use', () => {
    for (const value of [SUPABASE_URL, process.env.DATABASE_URL ?? '']) {
      expect(value).not.toMatch(/supabase\.(co|in|com)/i);
      expect(value).toMatch(/127\.0\.0\.1|localhost|::1/);
    }
  });
});
