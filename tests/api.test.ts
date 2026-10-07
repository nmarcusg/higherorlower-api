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
import { createPrismaFinalizer, createSoloSession, endSession } from '../src/games/service';
import { seedSyntheticFixtures } from '../prisma/seed';

const hasDb = Boolean(process.env.DATABASE_URL);

const testEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: process.env.DATABASE_URL ?? '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 100_000, sessionMax: 100_000, answerMax: 100_000 },
  logLevel: 'fatal',
  appwrite: {},
  tmdbApiKey: undefined,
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

  it('seeds the four synthetic playsets idempotently', async () => {
    const first = await seedSyntheticFixtures(prisma);
    const second = await seedSyntheticFixtures(prisma);
    expect(first).toEqual({ playsets: 4, items: 64 });
    expect(second).toEqual({ playsets: 4, items: 64 });

    const playsets = await prisma.playset.count();
    const items = await prisma.playsetItem.count();
    expect(playsets).toBe(4);
    expect(items).toBe(64);
  });
});

function hashOf(token: string): string {
  // Mirrors the server's storage of sha256(token) as hex.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(token).digest('hex');
}
