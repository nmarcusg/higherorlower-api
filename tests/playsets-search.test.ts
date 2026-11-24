import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { listPlaysetsQuerySchema } from '../src/playsets/schemas';
import { getPublishedPlayset, listPublishedPlaysets } from '../src/playsets/service';

describe('public playset search and filtering', () => {
  it('validates and normalizes query parameters for GET /playsets', () => {
    expect(listPlaysetsQuerySchema.parse({})).toEqual({
      limit: 20,
      offset: 0,
      q: undefined,
      kind: 'all',
    });

    expect(
      listPlaysetsQuerySchema.parse({ limit: '24', offset: '0', q: '  ', kind: 'custom' }),
    ).toEqual({
      limit: 24,
      offset: 0,
      q: undefined,
      kind: 'custom',
    });

    expect(
      listPlaysetsQuerySchema.parse({ limit: '10', offset: '20', q: '  movies  ', kind: 'system' }),
    ).toEqual({
      limit: 10,
      offset: 20,
      q: 'movies',
      kind: 'system',
    });

    expect(listPlaysetsQuerySchema.safeParse({ kind: 'private' }).success).toBe(false);
    expect(listPlaysetsQuerySchema.safeParse({ q: 'a'.repeat(101) }).success).toBe(false);
  });

  it('builds case-insensitive search and system/custom kind filters in listPublishedPlaysets', async () => {
    const findMany = vi.fn(async () => []);
    const count = vi.fn(async () => 0);
    const prisma = {
      playset: { findMany, count },
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaClient;

    await listPublishedPlaysets(prisma, { limit: 24, offset: 0, kind: 'system', q: undefined });
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          status: 'PUBLISHED',
          visibility: 'PUBLIC',
          AND: [
            {
              id: { startsWith: 'system-' },
              moderationState: { notIn: ['HIDDEN', 'REMOVED'] },
            },
          ],
        },
      }),
    );

    await listPublishedPlaysets(prisma, { limit: 24, offset: 0, kind: 'custom', q: 'movie' });
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          status: 'PUBLISHED',
          visibility: 'PUBLIC',
          AND: [
            {
              NOT: { id: { startsWith: 'system-' } },
              moderationState: 'APPROVED',
            },
            {
              OR: [
                { title: { contains: 'movie', mode: 'insensitive' } },
                { description: { contains: 'movie', mode: 'insensitive' } },
                { metricName: { contains: 'movie', mode: 'insensitive' } },
              ],
            },
          ],
        },
      }),
    );

    await listPublishedPlaysets(prisma, { limit: 24, offset: 10, kind: 'all', q: undefined });
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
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
        },
        skip: 10,
        take: 24,
      }),
    );
  });

  it('exposes updatedAt on listPublishedPlaysets and visibility on getPublishedPlayset without numeric values', async () => {
    const updatedAt = new Date('2026-11-24T04:00:00.000Z');
    const row = {
      id: 'set-unlisted',
      title: 'Top Podcasts',
      description: 'Compare listener counts',
      metricName: 'Listeners',
      metricUnit: 'people',
      revision: 3,
      visibility: 'UNLISTED',
      updatedAt,
      _count: { items: 1 },
      items: [
        {
          id: 'item-1',
          name: 'Show A',
          value: 999999,
          imageUrl: null,
          attribution: null,
          sourceLabel: 'Creator',
          sourceYear: 2026,
        },
      ],
    };

    const prisma = {
      playset: {
        findMany: vi.fn(async () => [row]),
        count: vi.fn(async () => 1),
        findFirst: vi.fn(async () => row),
      },
      $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    } as unknown as PrismaClient;

    const listPage = await listPublishedPlaysets(prisma, { limit: 24, offset: 0, kind: 'all', q: undefined });
    expect(listPage.playsets[0]).toMatchObject({
      id: 'set-unlisted',
      updatedAt: '2026-11-24T04:00:00.000Z',
    });

    const detail = await getPublishedPlayset(prisma, 'set-unlisted');
    expect(detail).toMatchObject({
      id: 'set-unlisted',
      visibility: 'UNLISTED',
      updatedAt: '2026-11-24T04:00:00.000Z',
    });
    expect((detail?.items[0] as unknown as Record<string, unknown>)?.value).toBeUndefined();

    row.visibility = 'PUBLIC';
    const publicDetail = await getPublishedPlayset(prisma, 'set-unlisted');
    expect(publicDetail?.visibility).toBe('PUBLIC');
  });
});
