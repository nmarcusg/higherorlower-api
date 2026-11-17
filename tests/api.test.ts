import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import {
  GameRuntime,
  type FinalizePayload,
  type SessionFinalizer,
} from '../src/games/runtime';
import {
  cancelOrphanedSessions,
  createPrismaFinalizer,
  createSoloSession,
  endSession,
  getSessionState,
} from '../src/games/service';
import { loadFixtures, seedSyntheticFixtures } from '../prisma/seed';
import { isValidItemValue } from '../src/playsets/imports';

const hasDb = Boolean(process.env.DATABASE_URL);

const testEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: process.env.DATABASE_URL ?? '',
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

interface CreateResponse {
  sessionId: string;
  gameToken: string;
  state: PublicState;
}

interface PublicState {
  sessionId: string;
  questionId: string | null;
  stateVersion: number;
  phase: string;
  status: string;
  score: number;
  left: { id: string; name: string; displayValue?: string } | null;
  right: { id: string; name: string; displayValue?: string; value?: number } | null;
  [key: string]: unknown;
}

describe.skipIf(!hasDb)('HTTP API against PostgreSQL', () => {
  let prisma: PrismaClient;
  let runtime: GameRuntime;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.gameResult.deleteMany();
    await prisma.gameSession.deleteMany();
    await prisma.playset.deleteMany({ where: { id: { in: ['test-private', 'test-unlisted'] } } });
    await seedSyntheticFixtures(prisma);

    runtime = new GameRuntime({
      finalizer: createPrismaFinalizer(prisma),
      sweepIntervalMs: 100_000,
    });
    const app = createApp({ env: testEnv, prisma, runtime });
    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 30_000);

  afterAll(async () => {
    runtime.stop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await prisma.$disconnect();
  });

  async function createSession(
    playsetId = 'system-movies',
    mode: 'CLASSIC' | 'TIME_ATTACK' = 'CLASSIC',
  ): Promise<CreateResponse> {
    const res = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playsetId, mode }),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as CreateResponse;
  }

  const authHeaders = (token: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  });

  async function correctChoiceFor(
    leftId: string,
    rightId: string,
  ): Promise<'HIGHER' | 'LOWER'> {
    const rows = await prisma.playsetItem.findMany({
      where: { id: { in: [leftId, rightId] } },
    });
    const left = rows.find((row) => row.id === leftId);
    const right = rows.find((row) => row.id === rightId);
    if (!left || !right) throw new Error('missing items');
    return Number(right.value) > Number(left.value) ? 'HIGHER' : 'LOWER';
  }

  it('serves health and readiness', async () => {
    const health = await fetch(`${baseUrl}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok' });

    const ready = await fetch(`${baseUrl}/api/v1/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready' });
  });

  it('rate-limits strictly per actor and returns the 429 error envelope', async () => {
    const tightEnv: Env = {
      ...testEnv,
      rateLimit: {
        windowMs: 60_000,
        max: 100_000,
        sessionMax: 100_000,
        answerMax: 2,
        readMax: 2,
      },
    };
    const tightApp = createApp({ env: tightEnv, prisma, runtime });
    const tightServer = createServer(tightApp);
    await new Promise<void>((resolve) => {
      tightServer.listen(0, '127.0.0.1', resolve);
    });
    const tightUrl = `http://127.0.0.1:${(tightServer.address() as AddressInfo).port}`;

    const createOn = async (): Promise<CreateResponse> => {
      const res = await fetch(`${tightUrl}/api/v1/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ playsetId: 'system-movies', mode: 'CLASSIC' }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as CreateResponse;
    };
    const readState = (sessionId: string, token: string): Promise<Response> =>
      fetch(`${tightUrl}/api/v1/sessions/${sessionId}`, {
        headers: { authorization: `Bearer ${token}` },
      });

    try {
      const a = await createOn();
      const b = await createOn();

      // The same token (same IP) exhausts its own read bucket.
      expect((await readState(a.sessionId, a.gameToken)).status).toBe(200);
      expect((await readState(a.sessionId, a.gameToken)).status).toBe(200);

      const limited = await readState(a.sessionId, a.gameToken);
      expect(limited.status).toBe(429);
      const body = (await limited.json()) as {
        code: string;
        message: string;
        requestId: string;
      };
      expect(body.code).toBe('RATE_LIMITED');
      expect(typeof body.message).toBe('string');
      expect(typeof body.requestId).toBe('string');

      // Repeated attempts keep the bucket exhausted.
      expect((await readState(a.sessionId, a.gameToken)).status).toBe(429);

      // A different token from the same IP has an independent bucket.
      expect((await readState(b.sessionId, b.gameToken)).status).toBe(200);
      expect((await readState(b.sessionId, b.gameToken)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => tightServer.close(() => resolve()));
    }
  });

  it('creates a session with a token and hides the answer', async () => {
    const created = await createSession();
    expect(created.gameToken).toMatch(/^[a-f0-9]{64}$/);
    expect(created.state.right).not.toBeNull();
    expect(created.state.right!.displayValue).toBeUndefined();
    expect(created.state.right!.value).toBeUndefined();
    expect(created.state.left!.displayValue).toBeDefined();

    const raw = JSON.stringify(created.state);
    expect(raw).not.toContain('correctChoice');
    expect(raw).not.toContain('snapshot');
    expect(raw).not.toContain('hostTokenHash');
  });

  it('rejects missing, invalid and wrong-session credentials', async () => {
    const first = await createSession();
    const second = await createSession();

    const noAuth = await fetch(`${baseUrl}/api/v1/sessions/${first.sessionId}`);
    expect(noAuth.status).toBe(401);

    const badToken = await fetch(`${baseUrl}/api/v1/sessions/${first.sessionId}`, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    });
    expect(badToken.status).toBe(403);

    const wrongSession = await fetch(`${baseUrl}/api/v1/sessions/${second.sessionId}`, {
      headers: authHeaders(first.gameToken),
    });
    expect(wrongSession.status).toBe(403);
  });

  it('accepts an answer once and returns the cached receipt for a retry', async () => {
    const created = await createSession();
    const choice = await correctChoiceFor(created.state.left!.id, created.state.right!.id);
    const body = { questionId: created.state.questionId, choice, requestId: 'r1' };

    const first = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/answers`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { correct: boolean; score: number; right: { displayValue?: string } };
    expect(firstJson.correct).toBe(true);
    expect(firstJson.score).toBe(1);
    expect(firstJson.right.displayValue).toBeDefined();

    const retry = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/answers`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
      body: JSON.stringify(body),
    });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { score: number }).score).toBe(1);

    const secondDifferent = await fetch(
      `${baseUrl}/api/v1/sessions/${created.sessionId}/answers`,
      {
        method: 'POST',
        headers: authHeaders(created.gameToken),
        body: JSON.stringify({ questionId: created.state.questionId, choice: 'HIGHER', requestId: 'r2' }),
      },
    );
    expect(secondDifferent.status).toBe(409);

    const stale = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/answers`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
      body: JSON.stringify({ questionId: 'q999', choice: 'HIGHER', requestId: 'r3' }),
    });
    expect(stale.status).toBe(409);
  });

  it('rejects unknown authority fields in request bodies', async () => {
    const res = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playsetId: 'system-movies', mode: 'CLASSIC', score: 999 }),
    });
    expect(res.status).toBe(400);
  });

  it('finalizes a wrong Classic answer atomically and idempotently', async () => {
    const created = await createSession();
    const correct = await correctChoiceFor(created.state.left!.id, created.state.right!.id);
    const wrong = correct === 'HIGHER' ? 'LOWER' : 'HIGHER';

    const answer = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/answers`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
      body: JSON.stringify({ questionId: created.state.questionId, choice: wrong, requestId: 'w1' }),
    });
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as { correct: boolean }).correct).toBe(false);

    const endAgain = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/end`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
    });
    expect(endAgain.status).toBe(200);

    const results = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/results`, {
      headers: authHeaders(created.gameToken),
    });
    expect(results.status).toBe(200);
    const resultsJson = (await results.json()) as { status: string; score: number };
    expect(resultsJson.status).toBe('FINISHED');
    expect(resultsJson.score).toBe(0);

    const count = await prisma.gameResult.count({ where: { sessionId: created.sessionId } });
    expect(count).toBe(1);
  });

  it('does not expose another member results without the right token', async () => {
    const created = await createSession();
    const other = await createSession();
    const res = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/results`, {
      headers: authHeaders(other.gameToken),
    });
    expect(res.status).toBe(403);
  });

  it('keeps the frozen snapshot unchanged when the playset is edited', async () => {
    const created = await createSession();
    const originalLeft = created.state.left!.displayValue;

    await prisma.playset.update({
      where: { id: 'system-movies' },
      data: { title: 'Edited movies', metricName: 'Edited metric' },
    });

    const state = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}`, {
      headers: authHeaders(created.gameToken),
    });
    const stateJson = (await state.json()) as PublicState;
    expect(stateJson.left!.displayValue).toBe(originalLeft);

    const row = await prisma.gameSession.findUnique({ where: { id: created.sessionId } });
    expect((row!.snapshot as { title: string }).title).toBe('Movies');
  });

  it('retries finalization after an injected persistence failure', async () => {
    const realFinalizer = createPrismaFinalizer(prisma);
    let attempts = 0;
    const flakyFinalizer: SessionFinalizer = {
      async finalize(payload: FinalizePayload): Promise<void> {
        attempts += 1;
        if (attempts === 1) throw new Error('injected failure');
        await realFinalizer.finalize(payload);
      },
    };
    const flakyRuntime = new GameRuntime({ finalizer: flakyFinalizer, sweepIntervalMs: 100_000 });

    const created = await createSoloSession(
      prisma,
      flakyRuntime,
      { playsetId: 'system-movies', mode: 'CLASSIC' },
      7,
    );
    await endSession(prisma, flakyRuntime, created.sessionId, hashOf(created.gameToken));

    expect(attempts).toBeGreaterThanOrEqual(2);
    const row = await prisma.gameSession.findUnique({ where: { id: created.sessionId } });
    expect(row!.status).toBe('FINISHED');
    const count = await prisma.gameResult.count({ where: { sessionId: created.sessionId } });
    expect(count).toBe(1);
    flakyRuntime.stop();
  });

  it('seeds the synthetic playsets and category catalog idempotently', async () => {
    const first = await seedSyntheticFixtures(prisma);
    const second = await seedSyntheticFixtures(prisma);
    expect(first).toEqual({ playsets: 4, items: 64, categories: 11 });
    expect(second).toEqual({ playsets: 4, items: 64, categories: 11 });

    const playsets = await prisma.playset.count();
    const items = await prisma.playsetItem.count();
    expect(playsets).toBe(4);
    expect(items).toBe(64);
  });

  it('creates the membership row at creation and finalizes it in place', async () => {
    const realFinalizer = createPrismaFinalizer(prisma);
    const localRuntime = new GameRuntime({ finalizer: realFinalizer, sweepIntervalMs: 100_000 });
    const created = await createSoloSession(
      prisma,
      localRuntime,
      { playsetId: 'system-movies', mode: 'CLASSIC' },
      7,
    );

    const active = await prisma.gameResult.findFirst({ where: { sessionId: created.sessionId } });
    expect(active).not.toBeNull();
    expect(active!.status).toBe('ACTIVE');
    expect(active!.finishedAt).toBeNull();
    expect(active!.score).toBe(0);

    await endSession(prisma, localRuntime, created.sessionId, hashOf(created.gameToken));

    const finalized = await prisma.gameResult.findFirst({ where: { sessionId: created.sessionId } });
    expect(await prisma.gameResult.count({ where: { sessionId: created.sessionId } })).toBe(1);
    expect(finalized!.status).toBe('FINALIZED');
    expect(finalized!.finishedAt).not.toBeNull();

    const sessionRow = await prisma.gameSession.findUnique({ where: { id: created.sessionId } });
    const expectedExpiry = sessionRow!.finishedAt!.getTime() + 7 * 86_400_000;
    expect(sessionRow!.credentialExpiresAt.getTime()).toBe(expectedExpiry);
    expect(finalized!.credentialExpiresAt.getTime()).toBe(expectedExpiry);
    localRuntime.stop();
  });

  it('enforces the unique (sessionId, actorId) result constraint', async () => {
    const created = await createSession();
    const row = await prisma.gameSession.findUnique({ where: { id: created.sessionId } });

    await expect(
      prisma.gameResult.create({
        data: {
          sessionId: created.sessionId,
          actorId: row!.hostActorId,
          nickname: 'Dup',
          tokenHash: 'a'.repeat(64),
          credentialExpiresAt: new Date(),
          status: 'ACTIVE',
          score: 0,
          eliminated: false,
          finishedAt: null,
        },
      }),
    ).rejects.toThrow();
  });

  it('reports CANCELLED for a session cancelled by a restart', async () => {
    const localRuntime = new GameRuntime({
      finalizer: createPrismaFinalizer(prisma),
      sweepIntervalMs: 100_000,
    });
    const created = await createSoloSession(
      prisma,
      localRuntime,
      { playsetId: 'system-movies', mode: 'CLASSIC' },
      7,
    );
    localRuntime.stop();

    const cancelled = await cancelOrphanedSessions(prisma);
    expect(cancelled).toBeGreaterThanOrEqual(1);

    // The shared runtime never knew this session, so this exercises the DB path.
    const state = await getSessionState(prisma, runtime, created.sessionId, hashOf(created.gameToken));
    expect(state.status).toBe('CANCELLED');
    expect(state.phase).toBe('CANCELLED');
    expect(state.runtimeStatus).toBe('CANCELLED');

    const abandoned = await prisma.gameResult.findFirst({ where: { sessionId: created.sessionId } });
    expect(abandoned!.status).toBe('ABANDONED');
  });

  it('returns a terminal FINISHED receipt and an identical retry over HTTP', async () => {
    const created = await createSession();
    const correct = await correctChoiceFor(created.state.left!.id, created.state.right!.id);
    const wrong = correct === 'HIGHER' ? 'LOWER' : 'HIGHER';
    const body = { questionId: created.state.questionId, choice: wrong, requestId: 'term1' };

    const first = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/answers`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as Record<string, unknown>;
    expect(firstJson.status).toBe('FINISHED');
    expect(firstJson.phase).toBe('REVEAL');

    const retry = await fetch(`${baseUrl}/api/v1/sessions/${created.sessionId}/answers`, {
      method: 'POST',
      headers: authHeaders(created.gameToken),
      body: JSON.stringify(body),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(firstJson);
  });

  it('excludes PRIVATE playsets and rejects their detail and session creation', async () => {
    await prisma.playset.deleteMany({ where: { id: 'test-private' } });
    await prisma.playset.create({
      data: {
        id: 'test-private',
        title: 'Private set',
        description: 'x',
        metricName: 'm',
        metricUnit: 'u',
        visibility: 'PRIVATE',
        status: 'PUBLISHED',
        revision: 1,
        items: {
          create: [
            { id: 'test-private-1', name: 'A', value: 1, displayValue: '1', sourceLabel: 't', sortOrder: 0 },
            { id: 'test-private-2', name: 'B', value: 2, displayValue: '2', sourceLabel: 't', sortOrder: 1 },
          ],
        },
      },
    });

    const list = await fetch(`${baseUrl}/api/v1/playsets`);
    const listJson = (await list.json()) as { playsets: { id: string }[] };
    expect(listJson.playsets.some((p) => p.id === 'test-private')).toBe(false);

    const detail = await fetch(`${baseUrl}/api/v1/playsets/test-private`);
    expect(detail.status).toBe(404);

    const create = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playsetId: 'test-private', mode: 'CLASSIC' }),
    });
    expect(create.status).toBe(404);
  });

  it('serves UNLISTED detail without numeric values and starts a session from it', async () => {
    await prisma.playset.deleteMany({ where: { id: 'test-unlisted' } });
    await prisma.playset.create({
      data: {
        id: 'test-unlisted',
        title: 'Unlisted set',
        description: 'x',
        metricName: 'm',
        metricUnit: 'u',
        visibility: 'UNLISTED',
        status: 'PUBLISHED',
        revision: 1,
        items: {
          create: [
            { id: 'test-unlisted-1', name: 'A', value: 11, displayValue: '11 u', sourceLabel: 't', sortOrder: 0 },
            { id: 'test-unlisted-2', name: 'B', value: 22, displayValue: '22 u', sourceLabel: 't', sortOrder: 1 },
          ],
        },
      },
    });

    const detail = await fetch(`${baseUrl}/api/v1/playsets/test-unlisted`);
    expect(detail.status).toBe(200);
    const detailRaw = await detail.text();
    expect(detailRaw).not.toContain('"value"');
    expect(detailRaw).not.toContain('displayValue');

    const created = await createSession('test-unlisted');
    expect(created.state.left).not.toBeNull();
    expect((created.state.left as { imageUrl?: string | null }).imageUrl).toBeNull();
  });

  it('rejects non-finite item values at the import/seed boundary', async () => {
    expect(isValidItemValue(1.5)).toBe(true);
    expect(isValidItemValue('1')).toBe(false);
    expect(isValidItemValue(Number.NaN)).toBe(false);
    expect(isValidItemValue(Number.POSITIVE_INFINITY)).toBe(false);

    const fixtures = loadFixtures();
    for (const playset of fixtures.playsets) {
      for (const item of playset.items) {
        expect(isValidItemValue(item.value)).toBe(true);
      }
    }
  });
});

function hashOf(token: string): string {
  // Mirrors the server's storage of sha256(token) as hex.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(token).digest('hex');
}
