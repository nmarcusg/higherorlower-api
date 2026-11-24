import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import type { CreatorVerifier } from '../src/middleware/creator-auth';
import type { Env } from '../src/env';
import { GameRuntime } from '../src/games/runtime';
import { createPrismaFinalizer } from '../src/games/service';
import { seedSyntheticFixtures } from '../prisma/seed';
import {
  createCreatorItemSchema,
  createCreatorPlaysetSchema,
  updateCreatorPlaysetSchema,
} from '../src/playsets/schemas';

const hasDb = Boolean(process.env.DATABASE_URL);

/** Compact-JWS-shaped tokens so `extractCreatorJwt` accepts them. */
const JWT_A = 'aaa.bbb.creatora';
const JWT_B = 'aaa.bbb.creatorb';
const CREATOR_A = 'creator-a';
const CREATOR_B = 'creator-b';
const CREATOR_IDS = [CREATOR_A, CREATOR_B];

/** Injection seam mirroring a Supabase verifier backed by two creators. */
const verifyCreator: CreatorVerifier = async (jwt) => {
  if (jwt === JWT_A) return { id: CREATOR_A };
  if (jwt === JWT_B) return { id: CREATOR_B };
  const err = new Error('invalid access token') as Error & { status: number };
  err.status = 401;
  throw err;
};

const testEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: process.env.DATABASE_URL ?? '',
  frontendOrigins: ['http://allowed.example'],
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

interface ItemInput {
  id?: string;
  name: string;
  value: number;
  displayValue?: string;
  sourceLabel: string;
  sourceYear?: number | null;
}

interface CreatorPlaysetResponse {
  id: string;
  status: string;
  visibility: string;
  revision: number;
  items: {
    id: string;
    name: string;
    value: number;
    displayValue: string;
    imageUrl: string | null;
  }[];
}

function validItems(count = 5): ItemInput[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `Item ${i + 1}`,
    value: i + 1,
    sourceLabel: 'test',
  }));
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Creator Test Set',
    description: 'A set created by the creator test.',
    metricName: 'Metric',
    metricUnit: 'u',
    items: validItems(5),
    ...overrides,
  };
}

/**
 * Proxy around a real Prisma client whose interactive transaction exposes a
 * `playsetItem.createMany` that throws. Used to prove the update transaction
 * rolls back atomically.
 */
function wrapWithFailingCreateMany(base: PrismaClient): PrismaClient {
  const handler: ProxyHandler<PrismaClient> = {
    get(target, prop) {
      if (prop === '$transaction') {
        const original = Reflect.get(target, prop, target) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const [first, ...rest] = args;
          if (typeof first === 'function') {
            return original.call(
              target,
              async (tx: unknown) => {
                const txProxy = new Proxy(tx as object, {
                  get(t, p) {
                    if (p === 'playsetItem') {
                      const delegate = Reflect.get(t as object, p) as object;
                      return new Proxy(delegate, {
                        get(d, dp) {
                          if (dp === 'createMany') {
                            return async (): Promise<never> => {
                              throw new Error('injected createMany failure');
                            };
                          }
                          return Reflect.get(d as object, dp);
                        },
                      });
                    }
                    return Reflect.get(t as object, p);
                  },
                });
                return (first as (tx: unknown) => unknown)(txProxy);
              },
              ...rest,
            );
          }
          return original.apply(target, args);
        };
      }
      return Reflect.get(target, prop, target);
    },
  };
  return new Proxy(base, handler);
}

/** Pure schema/numeric guards that do not need a database. */
describe('creator schemas (pure)', () => {
  const baseItem = { name: 'A', value: 1, sourceLabel: 's' };

  it('rejects NaN and Infinity item values', () => {
    expect(createCreatorItemSchema.safeParse({ ...baseItem, value: Number.NaN }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, value: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, value: Number.NEGATIVE_INFINITY }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, value: 0 }).success).toBe(true);
  });

  it('rejects server-owned id on create items', () => {
    expect(createCreatorItemSchema.safeParse({ ...baseItem, id: 'x' }).success).toBe(false);
  });

  it('accepts an optional https imageUrl and rejects other schemes', () => {
    expect(createCreatorItemSchema.safeParse({ ...baseItem, imageUrl: 'https://cdn.example.com/a.png' }).success).toBe(true);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, imageUrl: null }).success).toBe(true);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, imageUrl: 'http://cdn.example.com/a.png' }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, imageUrl: 'javascript:alert(1)' }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, imageUrl: 'not-a-url' }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, imageUrl: `https://x/${'a'.repeat(500)}` }).success).toBe(false);
  });

  it('enforces string boundaries on items', () => {
    expect(createCreatorItemSchema.safeParse({ ...baseItem, name: 'a'.repeat(101) }).success).toBe(false);
    expect(createCreatorItemSchema.safeParse({ ...baseItem, sourceLabel: 's'.repeat(101) }).success).toBe(false);
    expect(
      createCreatorItemSchema.safeParse({ ...baseItem, displayValue: 'd'.repeat(101) }).success,
    ).toBe(false);
    expect(
      createCreatorItemSchema.safeParse({
        name: 'a'.repeat(100),
        value: 1,
        sourceLabel: 's',
        displayValue: 'd'.repeat(100),
      }).success,
    ).toBe(true);
  });

  it('enforces create field boundaries and item count', () => {
    expect(createCreatorPlaysetSchema.safeParse(validBody({ title: 'ab' })).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ title: 'a'.repeat(101) })).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ title: 'abc' })).success).toBe(true);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ description: 'd'.repeat(501) })).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ metricName: 'm'.repeat(61) })).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ items: validItems(201) })).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ items: validItems(200) })).success).toBe(true);
  });

  it('rejects unknown authority fields and defaults an omitted items array on create', () => {
    expect(createCreatorPlaysetSchema.safeParse(validBody({ score: 9 })).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse(validBody({ status: 'PUBLISHED' })).success).toBe(false);
    const { items: _items, ...withoutItems } = validBody();
    const parsed = createCreatorPlaysetSchema.safeParse(withoutItems);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.items).toEqual([]);
  });

  it('update requires items and a positive expectedRevision', () => {
    const { items: _items, ...withoutItems } = validBody();
    expect(updateCreatorPlaysetSchema.safeParse({ ...withoutItems, expectedRevision: 1 }).success).toBe(false);
    expect(updateCreatorPlaysetSchema.safeParse({ ...validBody(), expectedRevision: 0 }).success).toBe(false);
    expect(updateCreatorPlaysetSchema.safeParse({ ...validBody(), expectedRevision: 1 }).success).toBe(true);
    expect(
      updateCreatorPlaysetSchema.safeParse({ ...validBody(), expectedRevision: 1, revision: 2 }).success,
    ).toBe(false);
  });
});

describe.skipIf(!hasDb)('Owner-scoped creator playset API', () => {
  let prisma: PrismaClient;
  let runtime: GameRuntime;
  let app: Express;
  let server: Server;
  let baseUrl: string;

  const bearerA = { authorization: `Bearer ${JWT_A}`, 'content-type': 'application/json' };
  const bearerB = { authorization: `Bearer ${JWT_B}`, 'content-type': 'application/json' };
  const jsonHeaders = { 'content-type': 'application/json' };

  const meUrl = (): string => `${baseUrl}/api/v1/me/playsets`;

  async function startServer(appInstance: Express): Promise<{ server: Server; url: string }> {
    const s = createServer(appInstance);
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return { server: s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
  }

  async function createSet(overrides: Record<string, unknown> = {}): Promise<CreatorPlaysetResponse> {
    const res = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(validBody(overrides)),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as CreatorPlaysetResponse;
  }

  function updateRequest(id: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(`${meUrl()}/${id}`, { method: 'PUT', headers: bearerA, body: JSON.stringify(body) });
  }

  function postRequest(path: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(`${meUrl()}/${path}`, { method: 'POST', headers: bearerA, body: JSON.stringify(body) });
  }

  beforeAll(async () => {
    prisma = new PrismaClient();
    // Remove only rows owned by this suite's test creators.
    await prisma.gameResult.deleteMany({
      where: { session: { playset: { creatorId: { in: CREATOR_IDS } } } },
    });
    await prisma.gameSession.deleteMany({ where: { playset: { creatorId: { in: CREATOR_IDS } } } });
    await prisma.playset.deleteMany({ where: { creatorId: { in: CREATOR_IDS } } });
    await seedSyntheticFixtures(prisma);

    runtime = new GameRuntime({ finalizer: createPrismaFinalizer(prisma), sweepIntervalMs: 100_000 });
    app = createApp({ env: testEnv, prisma, runtime, verifyCreator });
    const started = await startServer(app);
    server = started.server;
    baseUrl = started.url;
  }, 30_000);

  afterAll(async () => {
    runtime?.stop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prisma) {
      await prisma.gameResult.deleteMany({
        where: { session: { playset: { creatorId: { in: CREATOR_IDS } } } },
      });
      await prisma.gameSession.deleteMany({ where: { playset: { creatorId: { in: CREATOR_IDS } } } });
      await prisma.playset.deleteMany({ where: { creatorId: { in: CREATOR_IDS } } });
      await prisma.$disconnect();
    }
  });

  it('requires a creator token and returns the safe 401 envelope', async () => {
    const noAuth = await fetch(meUrl());
    expect(noAuth.status).toBe(401);
    expect(((await noAuth.json()) as { code: string }).code).toBe('UNAUTHORIZED');

    const badShape = await fetch(meUrl(), { headers: { authorization: 'Bearer not-a-jwt' } });
    expect(badShape.status).toBe(401);
  });

  it('fails closed with 503 CREATOR_AUTH_UNAVAILABLE when unconfigured', async () => {
    const unconfigured = createApp({ env: testEnv, prisma, runtime });
    const started = await startServer(unconfigured);
    try {
      const res = await fetch(`${started.url}/api/v1/me/playsets`, {
        headers: { authorization: `Bearer ${JWT_A}` },
      });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe('CREATOR_AUTH_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
    }
  });

  it('allows PUT in the CORS preflight and rejects a disallowed origin', async () => {
    const preflight = await fetch(`${meUrl()}/abc`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://allowed.example',
        'access-control-request-method': 'PUT',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods') ?? '').toContain('PUT');

    const bad = await fetch(`${meUrl()}/abc`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example', 'access-control-request-method': 'PUT' },
    });
    expect(bad.status).toBe(403);
  });

  it('rejects invalid create bodies over HTTP', async () => {
    const withId = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(
        validBody({ items: [{ name: 'A', value: 1, sourceLabel: 's', id: 'client-owned' }] }),
      ),
    });
    expect(withId.status).toBe(400);
    expect(((await withId.json()) as { code: string }).code).toBe('VALIDATION_ERROR');

    const tooMany = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(validBody({ items: validItems(201) })),
    });
    expect(tooMany.status).toBe(400);

    const unknownField = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(validBody({ score: 999 })),
    });
    expect(unknownField.status).toBe(400);
  });

  it('creates an empty PRIVATE draft when items is omitted', async () => {
    const { items: _items, ...withoutItems } = validBody();
    const res = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(withoutItems),
    });
    expect(res.status).toBe(201);
    const draft = (await res.json()) as CreatorPlaysetResponse;
    expect(draft.items).toEqual([]);
    expect(draft.revision).toBe(1);
    expect(draft.status).toBe('DRAFT');
    expect(draft.visibility).toBe('PRIVATE');
  });

  it('normalizes and range-checks values, and defaults displayValue from storage', async () => {
    const set = await createSet({
      items: [
        { name: 'Rounded', value: 1.23456789, sourceLabel: 's' },
        { name: 'Big', value: 1e18, sourceLabel: 's' },
      ],
    });
    expect(set.items[0].value).toBeCloseTo(1.234568, 6);
    expect(set.items[0].displayValue).toBe('1.234568 u');
    expect(set.items[1].value).toBe(1e18);

    const row = await prisma.playsetItem.findUnique({ where: { id: set.items[0].id } });
    expect(String(row?.value)).toBe('1.234568');

    const tooBig = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(validBody({ items: [{ name: 'A', value: 1e24, sourceLabel: 's' }] })),
    });
    expect(tooBig.status).toBe(400);
    expect(((await tooBig.json()) as { code: string }).code).toBe('VALUE_OUT_OF_RANGE');

    const tooSmall = await fetch(meUrl(), {
      method: 'POST',
      headers: bearerA,
      body: JSON.stringify(validBody({ items: [{ name: 'A', value: -1e24, sourceLabel: 's' }] })),
    });
    expect(tooSmall.status).toBe(400);
    expect(((await tooSmall.json()) as { code: string }).code).toBe('VALUE_OUT_OF_RANGE');
  });

  it('treats values that collapse to the same Number as non-distinct on publish', async () => {
    const set = await createSet({
      items: [
        { name: 'A', value: 1.0000001, sourceLabel: 's' },
        { name: 'B', value: 1.0000004, sourceLabel: 's' },
        { name: 'C', value: 1.0000001, sourceLabel: 's' },
        { name: 'D', value: 1.0000004, sourceLabel: 's' },
        { name: 'E', value: 1.0000002, sourceLabel: 's' },
      ],
    });
    const rows = await prisma.playsetItem.findMany({ where: { playsetId: set.id } });
    expect(new Set(rows.map((r) => String(r.value))).size).toBe(1);

    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(400);
    expect(((await pub.json()) as { code: string }).code).toBe('PUBLISH_DISTINCT_VALUES_REQUIRED');
  });

  it('publishes when values stay distinct after normalization', async () => {
    const set = await createSet({
      visibility: 'UNLISTED',
      items: [
        { name: 'A', value: 1.0000004, sourceLabel: 's' },
        { name: 'B', value: 1.0000006, sourceLabel: 's' },
        { name: 'C', value: 2, sourceLabel: 's' },
        { name: 'D', value: 3, sourceLabel: 's' },
        { name: 'E', value: 4, sourceLabel: 's' },
      ],
    });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(200);
    expect(((await pub.json()) as CreatorPlaysetResponse).status).toBe('PUBLISHED');
  });

  it('rolls the whole update back when a write fails', async () => {
    const set = await createSet({ items: validItems(3) });
    const before = await prisma.playset.findUnique({ where: { id: set.id }, include: { items: true } });

    const failing = wrapWithFailingCreateMany(prisma);
    const failingApp = createApp({ env: testEnv, prisma: failing, runtime, verifyCreator });
    const started = await startServer(failingApp);
    try {
      const res = await fetch(`${started.url}/api/v1/me/playsets/${set.id}`, {
        method: 'PUT',
        headers: bearerA,
        body: JSON.stringify({ ...validBody({ items: validItems(4) }), expectedRevision: set.revision }),
      });
      expect(res.status).toBe(500);
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
    }

    const after = await prisma.playset.findUnique({ where: { id: set.id }, include: { items: true } });
    expect(after?.revision).toBe(before?.revision);
    expect(after?.items.length).toBe(3);
    expect(after?.items.map((i) => i.id).sort()).toEqual(before?.items.map((i) => i.id).sort());
  });

  it('retains stored images for known ids and stores creator-supplied urls', async () => {
    const set = await createSet({ items: validItems(2) });
    const retainedId = set.items[0].id;
    await prisma.playsetItem.update({
      where: { id: retainedId },
      data: { imageUrl: 'https://img.example/a.png' },
    });

    const res = await updateRequest(set.id, {
      ...validBody({
        items: [
          { id: retainedId, name: 'Kept', value: 5, sourceLabel: 's' },
          { name: 'Brand new', value: 6, sourceLabel: 's', imageUrl: 'https://img.example/new.png' },
          { name: 'No image', value: 7, sourceLabel: 's' },
        ],
      }),
      expectedRevision: set.revision,
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as CreatorPlaysetResponse;
    expect(updated.items.find((i) => i.id === retainedId)?.imageUrl).toBe('https://img.example/a.png');
    expect(updated.items.find((i) => i.name === 'Brand new')?.imageUrl).toBe('https://img.example/new.png');
    expect(updated.items.find((i) => i.name === 'No image')?.imageUrl).toBeNull();
  });

  it('clears a stored image when the creator sends null', async () => {
    const set = await createSet({
      items: [{ name: 'With image', value: 5, sourceLabel: 's', imageUrl: 'https://img.example/a.png' }],
    });
    expect(set.items[0].imageUrl).toBe('https://img.example/a.png');
    const res = await updateRequest(set.id, {
      ...validBody({
        items: [{ id: set.items[0].id, name: 'With image', value: 5, sourceLabel: 's', imageUrl: null }],
      }),
      expectedRevision: set.revision,
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as CreatorPlaysetResponse;
    expect(updated.items[0].imageUrl).toBeNull();
  });

  it('rejects duplicate and foreign item ids', async () => {
    const set = await createSet({ items: validItems(2) });
    const id = set.items[0].id;

    const dup = await updateRequest(set.id, {
      ...validBody({
        items: [
          { id, name: 'A', value: 1, sourceLabel: 's' },
          { id, name: 'B', value: 2, sourceLabel: 's' },
        ],
      }),
      expectedRevision: set.revision,
    });
    expect(dup.status).toBe(400);
    expect(((await dup.json()) as { code: string }).code).toBe('DUPLICATE_ITEM_ID');

    const foreign = await updateRequest(set.id, {
      ...validBody({
        items: [{ id: '00000000-0000-0000-0000-000000000000', name: 'X', value: 1, sourceLabel: 's' }],
      }),
      expectedRevision: set.revision,
    });
    expect(foreign.status).toBe(400);
    expect(((await foreign.json()) as { code: string }).code).toBe('INVALID_ITEM_ID');
  });

  it('accepts a 200-item payload under the 128 KiB creator cap but rejects an oversized body', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      name: `Item ${i}`,
      value: i + 1,
      sourceLabel: 'x'.repeat(80),
    }));
    const okBody = JSON.stringify({ ...validBody(), items });
    expect(Buffer.byteLength(okBody)).toBeLessThan(131072);
    const ok = await fetch(meUrl(), { method: 'POST', headers: bearerA, body: okBody });
    expect(ok.status).toBe(201);

    const huge = JSON.stringify({ ...validBody(), title: 'x'.repeat(140_000) });
    expect(Buffer.byteLength(huge)).toBeGreaterThan(131072);
    const oversized = await fetch(meUrl(), { method: 'POST', headers: bearerA, body: huge });
    expect(oversized.status).toBe(413);
    expect(((await oversized.json()) as { code: string }).code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('keeps non-creator routes at the 32 KiB cap', async () => {
    const huge = JSON.stringify({ playsetId: 'x'.repeat(40_000), mode: 'CLASSIC' });
    expect(Buffer.byteLength(huge)).toBeGreaterThan(32768);
    const res = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: huge,
    });
    expect(res.status).toBe(413);
  });

  it('rejects a stale revision with 409', async () => {
    const set = await createSet({ items: validItems(3) });
    const res = await updateRequest(set.id, {
      ...validBody({ items: validItems(3) }),
      expectedRevision: set.revision + 99,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('REVISION_CONFLICT');
  });

  it('lets exactly one of two concurrent same-revision updates win', async () => {
    const set = await createSet({ items: validItems(3) });
    const call = (): Promise<Response> =>
      updateRequest(set.id, {
        ...validBody({ items: validItems(3) }),
        expectedRevision: set.revision,
      });
    const [first, second] = await Promise.all([call(), call()]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const row = await prisma.playset.findUnique({ where: { id: set.id } });
    expect(row?.revision).toBe(set.revision + 1);
  });

  it('hides other creators and system sets as 404', async () => {
    const set = await createSet({ items: validItems(2) });
    const other = await fetch(`${meUrl()}/${set.id}`, { headers: { authorization: `Bearer ${JWT_B}` } });
    expect(other.status).toBe(404);
    expect(((await other.json()) as { code: string }).code).toBe('NOT_FOUND');

    const system = await fetch(`${meUrl()}/system-movies`, { headers: { authorization: `Bearer ${JWT_A}` } });
    expect(system.status).toBe(404);
  });

  it('serves UNLISTED public metadata without values and allows guest play', async () => {
    const set = await createSet({ visibility: 'UNLISTED', items: validItems(5) });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(200);

    const detail = await fetch(`${baseUrl}/api/v1/playsets/${set.id}`);
    expect(detail.status).toBe(200);
    const raw = await detail.text();
    expect(raw).not.toContain('"value"');
    expect(raw).not.toContain('displayValue');

    const session = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ playsetId: set.id, mode: 'CLASSIC' }),
    });
    expect(session.status).toBe(201);
  });

  it('lets a guest play a published PUBLIC creator set but not a draft', async () => {
    const draft = await createSet({ visibility: 'PUBLIC', items: validItems(5) });
    const draftSession = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ playsetId: draft.id, mode: 'CLASSIC' }),
    });
    expect(draftSession.status).toBe(404);

    const set = await createSet({ visibility: 'PUBLIC', items: validItems(5) });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(200);

    const guestDetail = await fetch(`${baseUrl}/api/v1/playsets/${set.id}`);
    expect(guestDetail.status).toBe(200);
    expect(await guestDetail.text()).not.toContain('"value"');

    const session = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ playsetId: set.id, mode: 'CLASSIC' }),
    });
    expect(session.status).toBe(201);
  });

  it('refuses to publish a PRIVATE set with 400', async () => {
    const set = await createSet({ items: validItems(5) });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(400);
    expect(((await pub.json()) as { code: string }).code).toBe('PUBLISH_VISIBILITY_REQUIRED');
  });

  it('refuses to publish fewer than five items', async () => {
    const set = await createSet({ visibility: 'UNLISTED', items: validItems(4) });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(400);
    expect(((await pub.json()) as { code: string }).code).toBe('PUBLISH_ITEMS_OUT_OF_RANGE');
  });

  it('freezes archived sets and never deletes their rows', async () => {
    const set = await createSet({ visibility: 'UNLISTED', items: validItems(5) });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(200);
    const published = (await pub.json()) as CreatorPlaysetResponse;

    const arch = await postRequest(`${set.id}/archive`, { expectedRevision: published.revision });
    expect(arch.status).toBe(200);
    const archived = (await arch.json()) as CreatorPlaysetResponse;
    expect(archived.status).toBe('ARCHIVED');

    // Idempotent: no revision bump.
    const again = await postRequest(`${set.id}/archive`, { expectedRevision: archived.revision });
    expect(again.status).toBe(200);
    expect(((await again.json()) as CreatorPlaysetResponse).revision).toBe(archived.revision);

    const edit = await updateRequest(set.id, {
      ...validBody({ items: validItems(5) }),
      expectedRevision: archived.revision,
    });
    expect(edit.status).toBe(409);
    expect(((await edit.json()) as { code: string }).code).toBe('SET_ARCHIVED');

    const publish = await postRequest(`${set.id}/publish`, { expectedRevision: archived.revision });
    expect(publish.status).toBe(409);
    expect(((await publish.json()) as { code: string }).code).toBe('SET_ARCHIVED');

    const unpublish = await postRequest(`${set.id}/unpublish`, { expectedRevision: archived.revision });
    expect(unpublish.status).toBe(409);

    const detail = await fetch(`${baseUrl}/api/v1/playsets/${set.id}`);
    expect(detail.status).toBe(404);

    const session = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ playsetId: set.id, mode: 'CLASSIC' }),
    });
    expect(session.status).toBe(404);

    // Rows persist.
    expect(await prisma.playset.count({ where: { id: set.id } })).toBe(1);
  });

  it('keeps a session snapshot frozen when the playset is edited afterwards', async () => {
    const set = await createSet({ visibility: 'UNLISTED', items: validItems(5) });
    const pub = await postRequest(`${set.id}/publish`, { expectedRevision: set.revision });
    expect(pub.status).toBe(200);
    const published = (await pub.json()) as CreatorPlaysetResponse;

    const sessionRes = await fetch(`${baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ playsetId: set.id, mode: 'CLASSIC' }),
    });
    expect(sessionRes.status).toBe(201);
    const session = (await sessionRes.json()) as {
      sessionId: string;
      gameToken: string;
      state: { left: { displayValue: string } };
    };
    const originalLeft = session.state.left.displayValue;

    const edit = await updateRequest(set.id, {
      ...validBody({ items: validItems(6) }),
      expectedRevision: published.revision,
    });
    expect(edit.status).toBe(200);

    const state = await fetch(`${baseUrl}/api/v1/sessions/${session.sessionId}`, {
      headers: { authorization: `Bearer ${session.gameToken}` },
    });
    expect(state.status).toBe(200);
    expect(((await state.json()) as { left: { displayValue: string } }).left.displayValue).toBe(
      originalLeft,
    );

    const row = await prisma.gameSession.findUnique({ where: { id: session.sessionId } });
    expect((row?.snapshot as { title: string }).title).toBe('Creator Test Set');
  });
});
