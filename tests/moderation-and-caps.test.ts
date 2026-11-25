import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { computeAutoFlags, createPlaysetReport } from '../src/playsets/moderation';
import {
  archiveCreatorPlayset,
  createCreatorPlayset,
  deleteCreatorPlayset,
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

  it('allows permanent deletion of active or archived playsets without cooldown, blocks REMOVED, and frees slots for creating new sets', async () => {
    let activeCount = 3;
    const notifUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const sessionDeleteMany = vi.fn().mockResolvedValue({ count: 2 });
    const playsetDelete = vi.fn(async () => {
      activeCount -= 1;
      return { id: 'set-active' };
    });
    const uploadedDeleteMany = vi.fn().mockResolvedValue({ count: 1 });

    const tx = {
      playset: {
        findFirst: vi.fn().mockResolvedValue({ id: 'set-active' }),
        delete: playsetDelete,
      },
      creatorNotification: { updateMany: notifUpdateMany },
      gameSession: { deleteMany: sessionDeleteMany },
    };

    const prismaActive = {
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 }),
      },
      creatorDevice: { findMany: vi.fn().mockResolvedValue([]) },
      playset: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'set-active',
          status: 'PUBLISHED',
          revision: 4,
          moderationState: 'UNREVIEWED',
          items: [{ mediaId: 'media-1' }],
        }),
        count: vi.fn(async () => activeCount),
        create: vi.fn().mockResolvedValue({ id: 'new-set-id' }),
      },
      playsetItem: {
        count: vi.fn().mockResolvedValue(0),
      },
      uploadedMedia: {
        findFirst: vi.fn().mockResolvedValue({ id: 'media-1', storagePath: 'creator-1/hash.webp' }),
        deleteMany: uploadedDeleteMany,
      },
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaClient;

    // 3/3 active slots used -> creating fails with PLAYSET_LIMIT_REACHED
    await expect(
      createCreatorPlayset(
        prismaActive,
        'creator-1',
        {
          title: 'Fourth set blocked',
          description: '',
          metricName: 'Score',
          metricUnit: 'pts',
          items: fiveValidItems,
        },
        envWithStorage,
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'PLAYSET_LIMIT_REACHED' });

    // Deleting active playset removes sessions, unlinks notifications, deletes set & orphaned media, and frees slot
    const deleted = await deleteCreatorPlayset(prismaActive, 'creator-1', 'set-active', 4, envWithStorage);
    expect(deleted).toEqual({ deleted: true, id: 'set-active', freedSlot: true });
    expect(notifUpdateMany).toHaveBeenCalledWith({
      where: { userId: 'creator-1', playsetId: 'set-active' },
      data: { playsetId: null },
    });
    expect(sessionDeleteMany).toHaveBeenCalledWith({ where: { playsetId: 'set-active' } });
    expect(playsetDelete).toHaveBeenCalledWith({ where: { id: 'set-active' } });
    expect(uploadedDeleteMany).toHaveBeenCalledWith({
      where: { id: 'media-1', creatorId: 'creator-1' },
    });
    expect(activeCount).toBe(2);

    // Deleting an ARCHIVED set also succeeds without cooldown, with freedSlot: false
    const txArchived = {
      playset: {
        findFirst: vi.fn().mockResolvedValue({ id: 'set-archived' }),
        delete: vi.fn().mockResolvedValue({ id: 'set-archived' }),
      },
      creatorNotification: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      gameSession: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    const prismaArchived = {
      playset: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'set-archived',
          status: 'ARCHIVED',
          revision: 2,
          moderationState: 'APPROVED',
          items: [],
        }),
      },
      $transaction: vi.fn(async (cb: (t: unknown) => Promise<unknown>) => cb(txArchived)),
    } as unknown as PrismaClient;
    await expect(
      deleteCreatorPlayset(prismaArchived, 'creator-1', 'set-archived', 2),
    ).resolves.toEqual({ deleted: true, id: 'set-archived', freedSlot: false });

    // Revision mismatch -> 409; Missing -> 404; Moderator REMOVED -> 403
    await expect(
      deleteCreatorPlayset(prismaArchived, 'creator-1', 'set-archived', 99),
    ).rejects.toMatchObject({ statusCode: 409, code: 'REVISION_CONFLICT' });

    const prismaMissing = {
      playset: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;
    await expect(deleteCreatorPlayset(prismaMissing, 'creator-1', 'missing')).rejects.toMatchObject({
      statusCode: 404,
    });

    const prismaRemoved = {
      playset: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'set-removed',
          status: 'PUBLISHED',
          revision: 1,
          moderationState: 'REMOVED',
          items: [],
        }),
      },
    } as unknown as PrismaClient;
    await expect(
      deleteCreatorPlayset(prismaRemoved, 'creator-1', 'set-removed', 1),
    ).rejects.toMatchObject({ statusCode: 403, code: 'PLAYSET_REMOVED_BY_MODERATION' });

    // Confirm archiving still triggers 24h cooldown on Free tier while delete did not block anything
    const prismaArchiveCooldown = {
      creatorProfile: {
        findUnique: vi.fn().mockResolvedValue({ tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 }),
      },
      playset: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: 's2', status: 'DRAFT', moderationState: 'UNREVIEWED' })
          .mockResolvedValueOnce({ id: 's1' }),
      },
    } as unknown as PrismaClient;
    await expect(archiveCreatorPlayset(prismaArchiveCooldown, 'creator-1', 's2', 1)).rejects.toMatchObject({
      statusCode: 429,
      code: 'ARCHIVE_COOLDOWN',
    });
  });
});
