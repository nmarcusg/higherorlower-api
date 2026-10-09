import type { PrismaClient } from '@prisma/client';
import type { EngineItem } from '../games/engine';
import type { ListPlaysetsQuery } from './schemas';

export interface PlaysetSummary {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  itemCount: number;
  revision: number;
}

/** A preview item intentionally omits numeric values. */
export interface PlaysetPreviewItem {
  id: string;
  name: string;
  imageUrl: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

export interface PlaysetDetail extends PlaysetSummary {
  items: PlaysetPreviewItem[];
}

export interface PlaysetPage {
  total: number;
  limit: number;
  offset: number;
  playsets: PlaysetSummary[];
}

export interface SessionContent {
  playsetId: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  revision: number;
  items: EngineItem[];
}

type PlaysetRow = {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  revision: number;
  _count?: { items: number };
};

function toSummary(row: PlaysetRow): PlaysetSummary {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    metricName: row.metricName,
    metricUnit: row.metricUnit,
    revision: row.revision,
    itemCount: row._count?.items ?? 0,
  };
}

/** Public, published playsets only (private and unlisted are excluded). */
export async function listPublishedPlaysets(
  prisma: PrismaClient,
  query: ListPlaysetsQuery,
): Promise<PlaysetPage> {
  const where = { status: 'PUBLISHED' as const, visibility: 'PUBLIC' as const };
  const [rows, total] = await prisma.$transaction([
    prisma.playset.findMany({
      where,
      orderBy: { title: 'asc' },
      skip: query.offset,
      take: query.limit,
      include: { _count: { select: { items: true } } },
    }),
    prisma.playset.count({ where }),
  ]);

  return {
    total,
    limit: query.limit,
    offset: query.offset,
    playsets: rows.map(toSummary),
  };
}

/**
 * A published playset that is publicly visible or reachable by direct link
 * (UNLISTED). Returns safe metadata plus previews with numeric values removed.
 */
export async function getPublishedPlayset(
  prisma: PrismaClient,
  id: string,
): Promise<PlaysetDetail | null> {
  const row = await prisma.playset.findFirst({
    where: {
      id,
      status: 'PUBLISHED',
      visibility: { in: ['PUBLIC', 'UNLISTED'] },
    },
    include: {
      items: { orderBy: { sortOrder: 'asc' } },
    },
  });
  if (!row) return null;

  return {
    ...toSummary({ ...row, _count: { items: row.items.length } }),
    items: row.items.map((item) => ({
      id: item.id,
      name: item.name,
      imageUrl: item.imageUrl,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear,
    })),
  };
}

/**
 * Full server-side content for freezing a session snapshot. The numeric `value`
 * is returned here but never serialized to a client response.
 */
export async function loadSessionContent(
  prisma: PrismaClient,
  playsetId: string,
): Promise<SessionContent | null> {
  const row = await prisma.playset.findFirst({
    // Guest solo may play publicly visible or directly-linked (UNLISTED) sets.
    where: {
      id: playsetId,
      status: 'PUBLISHED',
      visibility: { in: ['PUBLIC', 'UNLISTED'] },
    },
    include: { items: { orderBy: { sortOrder: 'asc' } } },
  });
  if (!row) return null;

  return {
    playsetId: row.id,
    title: row.title,
    description: row.description,
    metricName: row.metricName,
    metricUnit: row.metricUnit,
    revision: row.revision,
    items: row.items.map((item) => ({
      id: item.id,
      name: item.name,
      value: Number(item.value),
      displayValue: item.displayValue,
      imageUrl: item.imageUrl,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear,
    })),
  };
}
