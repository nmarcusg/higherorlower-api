import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { computeAutoFlags, createPlaysetReport } from '../src/playsets/moderation';
import {
  createCreatorPlayset,
  getPublishedPlayset,
  listPublishedPlaysets,
  loadSessionContent,
  publishCreatorPlayset,
  updateCreatorPlayset,
} from '../src/playsets/service';
import type { Env } from '../src/env';

const envWithStorage: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 100, sessionMax: 20, answerMax: 100, readMax: 100 },
  logLevel: 'fatal',
  supabase: { url: 'https://proj.supabase.co', anonKey: 'anon' },
  playsetImagesBucket: 'playset-images',
  trustProxy: 0,
  providerKeys: {},
};

const fiveValidItems = [
  { name: 'Alpha', value: 1, sourceLabel: 'Wiki' },
  { name: 'Beta', value: 2, sourceLabel: 'Wiki' },
  { name: 'Gamma', value: 3, sourceLabel: 'Wiki' },
  { name: 'Delta', value: 4, sourceLabel: 'Wiki' },
  { name: 'Epsilon', value: 5, sourceLabel: 'Wiki' },
];

describe('moderation auto-flags, visitor reports & visibility gates', () => {
  it('flags profanity, URLs, and duplicate item names on save/publish', () => {
    const flags = computeAutoFlags({
      title: 'Join https://spam.example NSFW list',
      description: 'desc',
      items: [
        { name: 'Same', sourceLabel: 'x' },
        { name: 'Same', sourceLabel: 'x' },
        { name: 'Same', sourceLabel: 'x' },
        { name: 'Other', sourceLabel: 'x' },
      ],
    });
    expect(flags).toEqual(expect.arrayContaining(['PROFANITY_TEXT', 'URL_IN_TEXT', 'DUPLICATE_ITEMS']));
  });

  it('rejects reporting official system playsets and allows idempotent visitor reports on custom sets', async () => {
    const prisma = {
      playset: { findFirst: vi.fn().mockResolvedValue({ id: 'custom-1' }) },
      playsetReport: {
        upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => ({
          id: 'rep-1',
          playsetId: create.playsetId,
          reason: create.reason,
          status: 'OPEN',
          createdAt: new Date('2026-11-24T00:00:00Z'),
        })),
      },
    } as unknown as PrismaClient;

    await expect(
      createPlaysetReport(prisma, envWithStorage, {
        playsetId: 'system-movies',
        reason: 'SPAM',
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'CANNOT_REPORT_OFFICIAL' });

    const rep = await createPlaysetReport(prisma, envWithStorage, {
      playsetId: 'custom-1',
      reason: 'SPAM',
      details: 'Duplicate fake stats',
      deviceId: 'device_12345678',
    });
    expect(rep.id).toBe('rep-1');
    expect(rep.status).toBe('OPEN');
  });

  it('excludes HIDDEN and REMOVED sets from public list, and REMOVED sets from getPublishedPlayset & loadSessionContent', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = {
      $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
      playset: { findMany, count, findFirst },
    } as unknown as PrismaClient;

    await listPublishedPlaysets(prisma, { limit: 20, offset: 0, kind: 'all' });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'PUBLISHED',
          visibility: 'PUBLIC',
          AND: [
            {
              OR: [
                {
                  id: { startsWith: 'system-' },
                  moderationState: { notIn: ['HIDDEN', 'REMOVED'] },
                },
                {
                  NOT: { id: { startsWith: 'system-' } },
                  moderationState: 'APPROVED',
                },
              ],
            },
          ],
        }),
      }),
    );

    await getPublishedPlayset(prisma, 'custom-1');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          moderationState: { not: 'REMOVED' },
        }),
      }),
    );

    await loadSessionContent(prisma, 'custom-1');
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          moderationState: { not: 'REMOVED' },
        }),
      }),
    );
  });
});

describe('creator slot caps (3 -> 25), anti-alt device pool & upload-only images', () => {
  it('blocks new external image URLs (IMAGE_UPLOAD_REQUIRED) while allowing managed uploads & unchanged legacy URLs', async () => {
    const prisma = {
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 }),
      },
      playset: { count: vi.fn().mockResolvedValue(0) },
      creatorDevice: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    await expect(
      createCreatorPlayset(
        prisma,
        'creator-1',
        {
          title: 'External image attempt',
          description: 'desc',
          metricName: 'Score',
          metricUnit: 'pts',
          items: [{ name: 'A', value: 1, sourceLabel: 's', imageUrl: 'https://evil.example/a.png' }],
        },
        envWithStorage,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'IMAGE_UPLOAD_REQUIRED' });

    const prismaEdit = {
      playset: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'set-1',
          status: 'DRAFT',
          moderationState: 'UNREVIEWED',
          items: [{ id: 'item-1', imageUrl: 'https://legacy.example/old.png', mediaId: null, attribution: null }],
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 }),
      },
      playsetItem: {
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        createMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(prismaEdit)),
    } as unknown as PrismaClient;

    // Retaining the existing legacy imageUrl via explicit repeat succeeds, while findFirst returns detail at the end.
    (prismaEdit.playset.findFirst as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        id: 'set-1',
        status: 'DRAFT',
        moderationState: 'UNREVIEWED',
        items: [{ id: 'item-1', imageUrl: 'https://legacy.example/old.png', mediaId: null, attribution: null }],
      })
      .mockResolvedValueOnce({
        id: 'set-1',
        title: 'Updated',
        description: 'desc',
        metricName: 'Score',
        metricUnit: 'pts',
        visibility: 'PUBLIC',
        status: 'DRAFT',
        moderationState: 'UNREVIEWED',
        moderationReason: null,
        publishedAt: null,
        revision: 2,
        updatedAt: new Date(),
        items: [
          {
            id: 'item-1',
            name: 'Kept',
            value: 1,
            displayValue: '1',
            imageUrl: 'https://legacy.example/old.png',
            mediaId: null,
            attribution: null,
            sourceLabel: 's',
            sourceYear: null,
            sortOrder: 0,
          },
        ],
      });

    const updated = await updateCreatorPlayset(
      prismaEdit,
      'creator-1',
      'set-1',
      {
        title: 'Updated',
        description: 'desc',
        metricName: 'Score',
        metricUnit: 'pts',
        visibility: 'PUBLIC',
        expectedRevision: 1,
        items: [{ id: 'item-1', name: 'Kept', value: 1, sourceLabel: 's', imageUrl: 'https://legacy.example/old.png' }],
      },
      envWithStorage,
    );
    expect(updated.items[0].imageUrl).toBe('https://legacy.example/old.png');
  });

  it('enforces Free 3-set cap + linked device alt pool and blocks publishing REMOVED sets', async () => {
    const prismaAlt = {
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 }),
        findMany: vi.fn().mockResolvedValue([{ userId: 'alt-1' }, { userId: 'alt-2' }]),
      },
      creatorDevice: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ deviceHash: 'hash-1' }])
          .mockResolvedValueOnce([{ userId: 'alt-1' }, { userId: 'alt-2' }]),
      },
      playset: {
        count: vi
          .fn()
          .mockResolvedValueOnce(1) // own active slots
          .mockResolvedValueOnce(3), // combined device pool across free accounts
      },
    } as unknown as PrismaClient;

    await expect(
      createCreatorPlayset(
        prismaAlt,
        'alt-2',
        {
          title: 'Alt 4th set',
          description: '',
          metricName: 'Score',
          metricUnit: 'pts',
          items: fiveValidItems,
        },
        envWithStorage,
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'FREE_TIER_DEVICE_LIMIT' });

    const prismaRemoved = {
      creatorRestriction: { findFirst: vi.fn().mockResolvedValue(null) },
      playset: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'removed-set',
          status: 'DRAFT',
          visibility: 'PUBLIC',
          moderationState: 'REMOVED',
          items: fiveValidItems,
        }),
      },
    } as unknown as PrismaClient;

    await expect(
      publishCreatorPlayset(prismaRemoved, 'creator-1', 'removed-set', 1),
    ).rejects.toMatchObject({ statusCode: 403, code: 'PLAYSET_REMOVED_BY_MODERATION' });
  });
});
