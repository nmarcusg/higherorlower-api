import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PrismaClient } from '@prisma/client';
import type { Env } from '../src/env';
import { createRequireCreator } from '../src/middleware/creator-auth';
import { requireGameToken } from '../src/middleware/game-auth';
import { errorHandler, notFoundHandler } from '../src/middleware/error-handler';

/**
 * HOSTED Supabase verification tests.
 *
 * Runs only with CLOUD_TEST=1 (see `npm run test:cloud`, which loads `.env.cloud`
 * and applies committed migrations first). Read/write access is limited to
 * uniquely-identified records created here and removed in afterAll. Synthetic
 * fixtures are NEVER seeded. The protected creator route is mounted only in this
 * test harness — nothing is added to the production app.
 */
const ENABLED = process.env.CLOUD_TEST === '1';
/** When set, skip everything that needs the database (direct conn may be IPv6-only). */
const AUTH_ONLY = process.env.CLOUD_AUTH_ONLY === '1';

// A distant pooler plus cold connections can exceed Vitest's 5s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const SUPABASE_URL = process.env.CLOUD_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLOUD_SUPABASE_ANON_KEY ?? '';
const TEST_EMAIL = process.env.CLOUD_TEST_EMAIL;
const TEST_PASSWORD = process.env.CLOUD_TEST_PASSWORD;
/**
 * Optional privileged key, used ONLY to create/delete a disposable, already-confirmed
 * test user. It is never used for application identity verification (that always
 * goes through the publishable key + supabase.auth.getUser).
 */
const SERVICE_ROLE_KEY = process.env.CLOUD_SERVICE_ROLE_KEY;

const APP_TABLES = ['categories', 'playsets', 'playset_items', 'game_sessions', 'game_results'];
const MARKER = `cloud-verify-${randomUUID()}`;

/** The hosted pooler can be intermittently unreachable; retry transient connection failures. */
async function withDbRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 2500 * attempt));
    }
  }
  throw lastErr;
}

describe.skipIf(!ENABLED)('hosted Supabase verification', () => {
  let prisma: PrismaClient;
  let supa: SupabaseClient;
  let server: Server;
  let baseUrl: string;
  let createdPlaysetId: string | null = null;
  let autoCreatedUserId: string | null = null;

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

  function buildCreatorApp(): Express {
    const app = express();
    app.use(express.json({ limit: '32kb' }));
    const requireCreator = createRequireCreator(env);
    const handler: express.RequestHandler = (req, res) => {
      res.json({
        creatorId: res.locals.creatorId,
        suppliedCreatorId: req.body?.creatorId ?? req.query.creatorId ?? null,
      });
    };
    app.get('/test/creator-only', requireCreator, handler);
    app.post('/test/creator-only', requireCreator, handler);
    // Harness-only guest-token route using the real guest middleware.
    app.get('/test/guest-only', requireGameToken, (_req, res) => {
      res.json({ ok: true });
    });
    app.use(notFoundHandler);
    app.use(errorHandler as unknown as express.ErrorRequestHandler);
    return app;
  }

  beforeAll(async () => {
    if (!AUTH_ONLY) {
      prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
      // Warm the connection (cold pooler connections can fail once).
      await withDbRetry(() => prisma!.$queryRawUnsafe('SELECT 1'));
    }
    supa = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    await new Promise<void>((resolve) => {
      server = createServer(buildCreatorApp());
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    });
  }, 60_000);

  afterAll(async () => {
    // Scoped cleanup: only the record created by this run.
    try {
      if (createdPlaysetId) {
        await prisma.playsetItem.deleteMany({ where: { playsetId: createdPlaysetId } });
        await prisma.playset.deleteMany({ where: { id: createdPlaysetId } });
      }
    } catch {
      /* best-effort */
    }
    // Safety net: remove a disposable user if a test failed before its own cleanup.
    try {
      if (autoCreatedUserId && SERVICE_ROLE_KEY) {
        const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        await admin.auth.admin.deleteUser(autoCreatedUserId);
      }
    } catch {
      /* best-effort */
    }
    await new Promise<void>((r) => server?.close(() => r()));
    await prisma?.$disconnect();
  }, 30_000);

  it.skipIf(AUTH_ONLY)('has the application tables and the committed migration history', async () => {
    const tables = (
      await withDbRetry(() =>
        prisma.$queryRawUnsafe<Array<{ tablename: string }>>(
          `SELECT tablename FROM pg_tables WHERE schemaname='public'`,
        ),
      )
    ).map((t) => t.tablename);
    for (const t of APP_TABLES) expect(tables).toContain(t);

    const applied = (
      await withDbRetry(() =>
        prisma.$queryRawUnsafe<Array<{ migration_name: string }>>(
          `SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL`,
        ),
      )
    ).map((m) => m.migration_name);

    const localMigrations = readdirSync(path.join(process.cwd(), 'prisma', 'migrations'), {
      withFileTypes: true,
    })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    for (const name of localMigrations) expect(applied).toContain(name);
  });

  it.skipIf(AUTH_ONLY)('reports RLS state and grants for the application tables (no assumptions)', async () => {
    const rls = await prisma.$queryRawUnsafe<
      Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>
    >(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind='r' AND c.relname = ANY($1::text[])`,
    ).catch(async () =>
      prisma.$queryRawUnsafe<Array<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relkind='r'
            AND c.relname IN ('categories','playsets','playset_items','game_sessions','game_results')`,
      ),
    );

    const rlsByTable = new Map(rls.map((r) => [r.relname, r.relrowsecurity]));
    const enabled = APP_TABLES.filter((t) => rlsByTable.get(t) === true);
    process.stdout.write(
      `[cloud-verify] RLS enabled on Prisma-created tables: ` +
        `${enabled.length === 0 ? 'NONE' : enabled.join(', ')} ` +
        `(of ${APP_TABLES.length})\n`,
    );
    // We do not assume Supabase auto-enables RLS on Prisma-created tables; just require a definite answer.
    for (const t of APP_TABLES) expect(typeof rlsByTable.get(t)).toBe('boolean');

    const grants = await prisma.$queryRawUnsafe<Array<{ table_name: string; grantee: string }>>(
      `SELECT table_name, grantee FROM information_schema.role_table_grants
        WHERE table_schema='public' AND table_name IN ('categories','playsets','playset_items','game_sessions','game_results')`,
    );
    expect(grants.length).toBeGreaterThan(0);
  });

  it.skipIf(AUTH_ONLY)('can write and delete a uniquely-identified record and cascade its items', async () => {
    createdPlaysetId = `${MARKER}`;
    await prisma.playset.create({
      data: {
        id: createdPlaysetId,
        creatorId: null,
        title: 'Cloud verification (temporary)',
        description: 'Created and deleted by tests/cloud-integration.test.ts',
        metricName: 'Temporary metric',
        metricUnit: 'units',
        visibility: 'PRIVATE',
        status: 'DRAFT',
        revision: 1,
        items: {
          create: [
            { name: 'temp-a', value: 1, displayValue: '1', sourceLabel: 'cloud-verify', sortOrder: 0 },
            { name: 'temp-b', value: 2, displayValue: '2', sourceLabel: 'cloud-verify', sortOrder: 1 },
          ],
        },
      },
    });
    const items = await prisma.playsetItem.count({ where: { playsetId: createdPlaysetId } });
    expect(items).toBe(2);

    await prisma.playset.delete({ where: { id: createdPlaysetId } });
    const remaining = await prisma.playsetItem.count({ where: { playsetId: createdPlaysetId } });
    expect(remaining).toBe(0); // ON DELETE CASCADE
    createdPlaysetId = null;
  });

  it('rejects malformed / invalid / guest tokens through the real cloud auth server', async () => {
    const missing = await fetch(`${baseUrl}/test/creator-only`);
    expect(missing.status).toBe(401);

    const malformed = await fetch(`${baseUrl}/test/creator-only`, {
      headers: { authorization: 'Bearer not-a-jwt' },
    });
    expect(malformed.status).toBe(401);

    const bogusJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJub3BlIn0.invalidsignature';
    const invalid = await fetch(`${baseUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${bogusJwt}` },
    });
    expect(invalid.status).toBe(401);

    const guestToken = 'a'.repeat(64);
    const asCreator = await fetch(`${baseUrl}/test/creator-only`, {
      headers: { authorization: `Bearer ${guestToken}` },
    });
    expect(asCreator.status).toBe(401);

    // A Supabase-shaped token must not authenticate a guest-token route, while a
    // 64-hex guest token is accepted there (real guest middleware, harness route).
    const asGuest = await fetch(`${baseUrl}/test/guest-only`, {
      headers: { authorization: `Bearer ${bogusJwt}` },
    });
    expect(asGuest.status).toBe(401);

    const guestOk = await fetch(`${baseUrl}/test/guest-only`, {
      headers: { authorization: `Bearer ${guestToken}` },
    });
    expect(guestOk.status).toBe(200);
  });

  it('derives creatorId from a verified account (designated or auto-created)', async () => {
    let email = TEST_EMAIL;
    let password = TEST_PASSWORD;
    let disposableId: string | null = null;

    if (!email || !password) {
      if (!SERVICE_ROLE_KEY) {
        process.stdout.write(
          '[cloud-verify] valid-identity check SKIPPED: no designated account and no ' +
            'SUPABASE_SERVICE_ROLE_KEY configured (this project requires email confirmation, ' +
            'so a plain sign-up cannot sign in). See docs/SUPABASE_CLOUD_VERIFICATION.md.\n',
        );
        return;
      }
      // The privileged key is used ONLY to create an already-confirmed disposable user.
      // Identity verification itself still uses the publishable key below.
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      email = `cloud-verify-${randomUUID()}@example.com`;
      password = `Cv-${randomUUID()}-aA1!`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });
      if (createErr || !created.user) throw createErr ?? new Error('admin.createUser failed');
      disposableId = created.user.id;
      autoCreatedUserId = created.user.id;
      process.stdout.write('[cloud-verify] created a disposable, already-confirmed test user (credentials not printed)\n');
    }

    try {
      const { data, error } = await supa.auth.signInWithPassword({ email: email!, password: password! });
      if (error || !data.session) throw error ?? new Error('no session');
      const token = data.session.access_token;

      const ok = await fetch(`${baseUrl}/test/creator-only`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { creatorId: string }).creatorId).toBe(data.user.id);

      const override = await fetch(`${baseUrl}/test/creator-only?creatorId=attacker`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ creatorId: 'attacker' }),
      });
      expect(override.status).toBe(200);
      const body = (await override.json()) as { creatorId: string; suppliedCreatorId: string | null };
      expect(body.suppliedCreatorId).toBe('attacker');
      expect(body.creatorId).toBe(data.user.id);
    } finally {
      if (disposableId) {
        const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY!, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        await admin.auth.admin.deleteUser(disposableId).catch(() => undefined);
        autoCreatedUserId = null;
      }
    }
  }, 60_000);
});
