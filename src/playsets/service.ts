import { isPlaysetFresh, freshnessDefinitionForPlayset } from '../catalog/freshness';
import { sizedImageUrl } from '../catalog/image-url';
import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type PlaysetStatus,
  type PlaysetVisibility,
  type PrismaClient,
} from '@prisma/client';
import type { EngineItem } from '../games/engine';
import { ApiError } from '../middleware/error-handler';
import {
  CREATOR_ITEMS_MAX,
  CREATOR_PUBLISH_MIN_ITEMS,
  type CreateCreatorPlaysetBody,
  type ListPlaysetsQuery,
  type UpdateCreatorPlaysetBody,
} from './schemas';

export interface PlaysetSummary {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  itemCount: number;
  revision: number;
  updatedAt?: string;
}

/** A preview item intentionally omits numeric values. */
export interface PlaysetPreviewItem {
  id: string;
  name: string;
  imageUrl: string | null;
  attribution: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

export interface PlaysetDetail extends PlaysetSummary {
  visibility: 'PUBLIC' | 'UNLISTED';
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
  updatedAt?: Date;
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
    ...(row.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : {}),
  };
}

/** Public, published playsets only (private and unlisted are excluded). */
export async function listPublishedPlaysets(
  prisma: PrismaClient,
  query: ListPlaysetsQuery,
): Promise<PlaysetPage> {
  const where: Prisma.PlaysetWhereInput = { status: 'PUBLISHED', visibility: 'PUBLIC' };
  if (query.kind === 'system') {
    where.id = { startsWith: 'system-' };
  } else if (query.kind === 'custom') {
    where.NOT = { id: { startsWith: 'system-' } };
  }
  if (query.q) {
    where.OR = [
      { title: { contains: query.q, mode: 'insensitive' } },
      { description: { contains: query.q, mode: 'insensitive' } },
      { metricName: { contains: query.q, mode: 'insensitive' } },
    ];
  }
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
    visibility: row.visibility === 'UNLISTED' ? 'UNLISTED' : 'PUBLIC',
    items: row.items.map((item) => ({
      id: item.id,
      name: item.name,
      imageUrl: sizedImageUrl(item.imageUrl),
      attribution: item.attribution,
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
  now = Date.now(),
): Promise<SessionContent | null> {
  const read = async (tx: Prisma.TransactionClient) => {
    if (freshnessDefinitionForPlayset(playsetId)) {
      await tx.$queryRaw`SELECT id FROM playsets WHERE id = ${playsetId} FOR UPDATE`;
      if (!(await isPlaysetFresh(tx, playsetId, now))) return null;
    }
    const row = await tx.playset.findFirst({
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
        imageUrl: sizedImageUrl(item.imageUrl),
        attribution: item.attribution,
        sourceLabel: item.sourceLabel,
        sourceYear: item.sourceYear,
      })),
    };
  };
  return freshnessDefinitionForPlayset(playsetId) ? prisma.$transaction(read) : read(prisma);
}

// --- Owner-scoped creator authoring -------------------------------------------
//
// Every read/write is scoped by the server-derived `creatorId`; a missing or
// foreign set is reported as `404` so ownership is never disclosed. Field limits
// (see schemas) are separate from the request-body byte caps enforced in routes.

/** Exclusive upper bound of a stored magnitude (`Decimal(30, 6)`). */
const MAX_VALUE_MAGNITUDE = new Prisma.Decimal('1e24');

/** Decimal serialization scale for stored comparison values. */
const VALUE_SCALE = 6;

/**
 * Normalize a finite JSON number to the stored scale exactly once (half-up).
 * The returned Decimal is the only value persisted.
 */
export function normalizeValue(value: number): Prisma.Decimal {
  return new Prisma.Decimal(String(value)).toDecimalPlaces(
    VALUE_SCALE,
    Prisma.Decimal.ROUND_HALF_UP,
  );
}

/** Reject a normalized magnitude of `1e24` or more (`400 VALUE_OUT_OF_RANGE`). */
function assertValueInRange(normalized: Prisma.Decimal): Prisma.Decimal {
  if (normalized.abs().gte(MAX_VALUE_MAGNITUDE)) {
    throw ApiError.badRequest('Item value is out of range.', 'VALUE_OUT_OF_RANGE');
  }
  return normalized;
}

/** Only PUBLIC and UNLISTED sets may be published (D1). */
export function isPublishableVisibility(visibility: PlaysetVisibility): boolean {
  return visibility === 'PUBLIC' || visibility === 'UNLISTED';
}

interface RawCreatorItem {
  id?: string;
  name: string;
  value: number;
  displayValue?: string;
  imageUrl?: string | null;
  sourceLabel: string;
  sourceYear?: number | null;
}

interface StoredItem {
  id?: string;
  name: string;
  value: Prisma.Decimal;
  displayValue: string;
  imageUrl: string | null;
  attribution: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

/** Normalize one item; `displayValue` defaults to the canonical stored string.
 * `fallbackImageUrl` keeps an existing image when the caller omits the field. */
function toStoredItem(item: RawCreatorItem, fallbackImageUrl: string | null): StoredItem {
  const value = assertValueInRange(normalizeValue(item.value));
  return {
    id: item.id,
    name: item.name,
    value,
    displayValue: item.displayValue ?? value.toFixed(VALUE_SCALE),
    imageUrl: item.imageUrl !== undefined ? item.imageUrl : fallbackImageUrl,
    attribution: null,
    sourceLabel: item.sourceLabel,
    sourceYear: item.sourceYear ?? null,
  };
}

interface CreatorItemRow {
  id: string;
  name: string;
  value: Prisma.Decimal;
  displayValue: string;
  imageUrl: string | null;
  attribution: string | null;
  sourceLabel: string;
  sourceYear: number | null;
  sortOrder: number;
}

interface CreatorPlaysetRow {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  visibility: PlaysetVisibility;
  status: PlaysetStatus;
  revision: number;
  updatedAt: Date;
  items?: CreatorItemRow[];
  _count?: { items: number };
}

/** Owner-visible item, including the numeric value (owner-only). */
export interface CreatorPlaysetItem {
  id: string;
  name: string;
  value: number;
  displayValue: string;
  imageUrl: string | null;
  attribution: string | null;
  sourceLabel: string;
  sourceYear: number | null;
  sortOrder: number;
}

export interface CreatorPlaysetSummary {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  visibility: PlaysetVisibility;
  status: PlaysetStatus;
  revision: number;
  itemCount: number;
  updatedAt: string;
}

export interface CreatorPlaysetDetail extends CreatorPlaysetSummary {
  items: CreatorPlaysetItem[];
}

export interface CreatorPlaysetPage {
  total: number;
  limit: number;
  offset: number;
  playsets: CreatorPlaysetSummary[];
}

function toCreatorSummary(row: CreatorPlaysetRow): CreatorPlaysetSummary {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    metricName: row.metricName,
    metricUnit: row.metricUnit,
    visibility: row.visibility,
    status: row.status,
    revision: row.revision,
    itemCount: row._count?.items ?? row.items?.length ?? 0,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toCreatorDetail(row: CreatorPlaysetRow): CreatorPlaysetDetail {
  return {
    ...toCreatorSummary(row),
    items: (row.items ?? []).map((item) => ({
      id: item.id,
      name: item.name,
      value: Number(item.value),
      displayValue: item.displayValue,
      imageUrl: item.imageUrl,
      attribution: item.attribution,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear,
      sortOrder: item.sortOrder,
    })),
  };
}

/** `GET /me/playsets` — the caller's own sets (any status/visibility). */
export async function listOwnedPlaysets(
  prisma: PrismaClient,
  creatorId: string,
  query: ListPlaysetsQuery,
): Promise<CreatorPlaysetPage> {
  const where = { creatorId };
  const [rows, total] = await prisma.$transaction([
    prisma.playset.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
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
    playsets: rows.map(toCreatorSummary),
  };
}

/** `GET /me/playsets/:id` — owner-only; foreign or missing ids are `404`. */
export async function getOwnedPlayset(
  prisma: PrismaClient,
  creatorId: string,
  id: string,
): Promise<CreatorPlaysetDetail> {
  const row = await prisma.playset.findFirst({
    where: { id, creatorId },
    include: { items: { orderBy: { sortOrder: 'asc' } } },
  });
  if (!row) throw ApiError.notFound('Playset not found.');
  return toCreatorDetail(row);
}

/** `POST /me/playsets` — new sets are PRIVATE drafts (D2). */
export async function createCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  input: CreateCreatorPlaysetBody,
): Promise<CreatorPlaysetDetail> {
  const id = randomUUID();
  const items = input.items.map((item) => toStoredItem(item, null));
  await prisma.playset.create({
    data: {
      id,
      creatorId,
      title: input.title,
      description: input.description,
      metricName: input.metricName,
      metricUnit: input.metricUnit,
      visibility: input.visibility ?? 'PRIVATE',
      status: 'DRAFT',
      revision: 1,
      items: {
        create: items.map((item, index) => ({
          name: item.name,
          value: item.value,
          displayValue: item.displayValue,
          imageUrl: item.imageUrl,
          attribution: item.attribution,
          sourceLabel: item.sourceLabel,
          sourceYear: item.sourceYear,
          sortOrder: index,
        })),
      },
    },
  });
  return getOwnedPlayset(prisma, creatorId, id);
}

/**
 * `PUT /me/playsets/:id` — full item replacement that reverts the set to a DRAFT.
 * Items are normalized and range-checked before any write; the guarded update,
 * delete and re-insert run in one transaction so a failure changes nothing.
 */
export async function updateCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  id: string,
  input: UpdateCreatorPlaysetBody,
): Promise<CreatorPlaysetDetail> {
  const existing = await prisma.playset.findFirst({
    where: { id, creatorId },
    include: { items: { select: { id: true, imageUrl: true, attribution: true } } },
  });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.status === 'ARCHIVED') {
    throw new ApiError(409, 'SET_ARCHIVED', 'Archived playsets cannot be edited.');
  }

  const retainedImage = new Map(existing.items.map((item) => [item.id, item.imageUrl]));
  const retainedAttribution = new Map(existing.items.map((item) => [item.id, item.attribution]));
  const seen = new Set<string>();
  const items = input.items.map((item) => {
    if (item.id !== undefined) {
      if (seen.has(item.id)) {
        throw ApiError.badRequest('Duplicate item id.', 'DUPLICATE_ITEM_ID');
      }
      seen.add(item.id);
      if (!retainedImage.has(item.id)) {
        throw ApiError.badRequest('Item id does not belong to this playset.', 'INVALID_ITEM_ID');
      }
    }
    const imageUrl = item.id !== undefined ? retainedImage.get(item.id) ?? null : null;
    return { ...toStoredItem(item, imageUrl), attribution: item.id !== undefined ? retainedAttribution.get(item.id) ?? null : null };
  });

  await prisma.$transaction(async (tx) => {
    const guarded = await tx.playset.updateMany({
      where: { id, creatorId, revision: input.expectedRevision },
      data: {
        title: input.title,
        description: input.description,
        metricName: input.metricName,
        metricUnit: input.metricUnit,
        visibility: input.visibility,
        status: 'DRAFT',
        revision: { increment: 1 },
      },
    });
    if (guarded.count === 0) {
      throw ApiError.conflict('Playset changed since it was loaded.', 'REVISION_CONFLICT');
    }

    await tx.playsetItem.deleteMany({ where: { playsetId: id } });
    if (items.length > 0) {
      await tx.playsetItem.createMany({
        data: items.map((item, index) => ({
          id: item.id,
          playsetId: id,
          name: item.name,
          value: item.value,
          displayValue: item.displayValue,
          imageUrl: item.imageUrl,
          attribution: item.attribution,
          sourceLabel: item.sourceLabel,
          sourceYear: item.sourceYear,
          sortOrder: index,
        })),
      });
    }
  });

  return getOwnedPlayset(prisma, creatorId, id);
}

/** `POST /me/playsets/:id/publish` — PUBLIC/UNLISTED only (D1). */
export async function publishCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  id: string,
  expectedRevision: number,
): Promise<CreatorPlaysetDetail> {
  const existing = await prisma.playset.findFirst({
    where: { id, creatorId },
    include: { items: { select: { value: true } } },
  });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.status === 'ARCHIVED') {
    throw new ApiError(409, 'SET_ARCHIVED', 'Archived playsets cannot be published.');
  }

  const itemCount = existing.items.length;
  if (itemCount < CREATOR_PUBLISH_MIN_ITEMS || itemCount > CREATOR_ITEMS_MAX) {
    throw ApiError.badRequest(
      `A published playset needs between ${CREATOR_PUBLISH_MIN_ITEMS} and ${CREATOR_ITEMS_MAX} items.`,
      'PUBLISH_ITEMS_OUT_OF_RANGE',
    );
  }

  // Distinctness must use the same representation the engine compares.
  const distinct = new Set(existing.items.map((item) => Number(item.value)));
  if (distinct.size < 2) {
    throw ApiError.badRequest(
      'A published playset needs at least two distinct values.',
      'PUBLISH_DISTINCT_VALUES_REQUIRED',
    );
  }

  if (!isPublishableVisibility(existing.visibility)) {
    throw ApiError.badRequest(
      'Only PUBLIC or UNLISTED playsets can be published.',
      'PUBLISH_VISIBILITY_REQUIRED',
    );
  }

  const guarded = await prisma.playset.updateMany({
    where: { id, creatorId, revision: expectedRevision },
    data: { status: 'PUBLISHED', revision: { increment: 1 } },
  });
  if (guarded.count === 0) {
    throw ApiError.conflict('Playset changed since it was loaded.', 'REVISION_CONFLICT');
  }
  return getOwnedPlayset(prisma, creatorId, id);
}

/** `POST /me/playsets/:id/unpublish` — back to an editable DRAFT. */
export async function unpublishCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  id: string,
  expectedRevision: number,
): Promise<CreatorPlaysetDetail> {
  const existing = await prisma.playset.findFirst({ where: { id, creatorId } });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.status === 'ARCHIVED') {
    throw new ApiError(409, 'SET_ARCHIVED', 'Archived playsets cannot be unpublished.');
  }

  const guarded = await prisma.playset.updateMany({
    where: { id, creatorId, revision: expectedRevision },
    data: { status: 'DRAFT', revision: { increment: 1 } },
  });
  if (guarded.count === 0) {
    throw ApiError.conflict('Playset changed since it was loaded.', 'REVISION_CONFLICT');
  }
  return getOwnedPlayset(prisma, creatorId, id);
}

/** `POST /me/playsets/:id/archive` — idempotent; no revision bump if archived (D3). */
export async function archiveCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  id: string,
  expectedRevision: number,
): Promise<CreatorPlaysetDetail> {
  const existing = await prisma.playset.findFirst({ where: { id, creatorId } });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.status === 'ARCHIVED') {
    return getOwnedPlayset(prisma, creatorId, id);
  }

  const guarded = await prisma.playset.updateMany({
    where: { id, creatorId, revision: expectedRevision },
    data: { status: 'ARCHIVED', revision: { increment: 1 } },
  });
  if (guarded.count === 0) {
    throw ApiError.conflict('Playset changed since it was loaded.', 'REVISION_CONFLICT');
  }
  return getOwnedPlayset(prisma, creatorId, id);
}
