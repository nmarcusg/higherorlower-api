import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { listPlaysetsQuerySchema } from '../src/playsets/schemas';
import { listPublishedPlaysets } from '../src/playsets/service';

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
          id: { startsWith: 'system-' },
        },
      }),
    );

    await listPublishedPlaysets(prisma, { limit: 24, offset: 0, kind: 'custom', q: 'movie' });
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          status: 'PUBLISHED',
          visibility: 'PUBLIC',
          NOT: { id: { startsWith: 'system-' } },
          OR: [
            { title: { contains: 'movie', mode: 'insensitive' } },
            { description: { contains: 'movie', mode: 'insensitive' } },
            { metricName: { contains: 'movie', mode: 'insensitive' } },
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
        },
        skip: 10,
        take: 24,
      }),
    );
  });
});
