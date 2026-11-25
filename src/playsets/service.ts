import { isPlaysetFresh, freshnessDefinitionForPlayset } from '../catalog/freshness';
import { sizedImageUrl } from '../catalog/image-url';
import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type CreatorTier,
  type ModerationState,
  type PlaysetStatus,
  type PlaysetVisibility,
  type PrismaClient,
} from '@prisma/client';
import type { Env } from '../env';
import type { EngineItem } from '../games/engine';
import { ApiError } from '../middleware/error-handler';
import { formatPlaysetDisplayValue } from './format';
import { deleteStorageObject, playsetMediaPublicPrefix } from './media';
import { computeAutoFlags } from './moderation';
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
  decimalPlaces?: number | null;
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
  moderationState?: 'UNREVIEWED' | 'APPROVED' | 'HIDDEN';
  creator?: {
    handle: string;
    displayName: string;
    tier: CreatorTier;
  } | null;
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
  decimalPlaces?: number | null;
  revision: number;
  items: EngineItem[];
}

type PlaysetRow = {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  decimalPlaces?: number | null;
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
    decimalPlaces: row.decimalPlaces ?? null,
    revision: row.revision,
    itemCount: row._count?.items ?? 0,
    ...(row.updatedAt ? { updatedAt: row.updatedAt.toISOString() } : {}),
  };
}

/** Public, approved playsets (and official non-hidden system sets) only. */
export async function listPublishedPlaysets(
  prisma: PrismaClient,
  query: ListPlaysetsQuery,
): Promise<PlaysetPage> {
  const andClauses: Prisma.PlaysetWhereInput[] = [];
  if (query.kind === 'system') {
    andClauses.push({
      id: { startsWith: 'system-' },
      moderationState: { notIn: ['HIDDEN', 'REMOVED'] },
    });
  } else if (query.kind === 'custom') {
    andClauses.push({
      NOT: { id: { startsWith: 'system-' } },
      moderationState: 'APPROVED',
    });
  } else {
    andClauses.push({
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
    });
  }
  if (query.q) {
    andClauses.push({
      OR: [
        { title: { contains: query.q, mode: 'insensitive' } },
        { description: { contains: query.q, mode: 'insensitive' } },
        { metricName: { contains: query.q, mode: 'insensitive' } },
      ],
    });
  }
  const where: Prisma.PlaysetWhereInput = {
    status: 'PUBLISHED',
    visibility: 'PUBLIC',
    AND: andClauses,
  };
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
 * (UNLISTED). Moderator-REMOVED sets return `null` (404).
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
      moderationState: id.startsWith('system-') ? { notIn: ['HIDDEN', 'REMOVED'] } : { not: 'REMOVED' },
    },
    include: {
      items: { orderBy: { sortOrder: 'asc' } },
    },
  });
  if (!row) return null;

  let creator: PlaysetDetail['creator'] = null;
  if (row.creatorId) {
    try {
      const profileDelegate = (prisma as unknown as { creatorProfile?: PrismaClient['creatorProfile'] }).creatorProfile;
      const profile = profileDelegate
        ? await profileDelegate.findUnique({
            where: { userId: row.creatorId },
            select: { handle: true, displayName: true, tier: true },
          })
        : null;
      if (profile) creator = profile;
    } catch {
      creator = null;
    }
  }

  return {
    ...toSummary({ ...row, _count: { items: row.items.length } }),
    visibility: row.visibility === 'UNLISTED' ? 'UNLISTED' : 'PUBLIC',
    moderationState:
      row.moderationState === 'HIDDEN'
        ? 'HIDDEN'
        : row.moderationState === 'APPROVED'
          ? 'APPROVED'
          : 'UNREVIEWED',
    ...(creator ? { creator } : {}),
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
      // Guest solo may play publicly visible or directly-linked (UNLISTED) sets, unless moderator-REMOVED (or system-HIDDEN).
      where: {
        id: playsetId,
        status: 'PUBLISHED',
        visibility: { in: ['PUBLIC', 'UNLISTED'] },
        moderationState: playsetId.startsWith('system-')
          ? { notIn: ['HIDDEN', 'REMOVED'] }
          : { not: 'REMOVED' },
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
      decimalPlaces: row.decimalPlaces ?? null,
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
  mediaId?: string | null;
  sourceLabel: string;
  sourceYear?: number | null;
}

interface StoredItem {
  id?: string;
  name: string;
  value: Prisma.Decimal;
  displayValue: string;
  imageUrl: string | null;
  mediaId: string | null;
  attribution: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

interface CreatorItemRow {
  id: string;
  name: string;
  value: Prisma.Decimal;
  displayValue: string;
  imageUrl: string | null;
  mediaId?: string | null;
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
  decimalPlaces?: number | null;
  visibility: PlaysetVisibility;
  status: PlaysetStatus;
  revision: number;
  moderationState?: ModerationState;
  moderationReason?: string | null;
  publishedAt?: Date | null;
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
  mediaId: string | null;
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
  decimalPlaces: number | null;
  visibility: PlaysetVisibility;
  status: PlaysetStatus;
  moderationState: ModerationState;
  moderationReason: string | null;
  publishedAt: string | null;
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
    decimalPlaces: row.decimalPlaces ?? null,
    visibility: row.visibility,
    status: row.status,
    moderationState: row.moderationState ?? 'UNREVIEWED',
    moderationReason: row.moderationReason ?? null,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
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
      mediaId: item.mediaId ?? null,
      attribution: item.attribution,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear,
      sortOrder: item.sortOrder,
    })),
  };
}

export interface CreatorLimits {
  tier: CreatorTier;
  maxPlaysets: number;
  maxItemsPerSet: number;
}

export async function getCreatorLimits(
  prisma: PrismaClient,
  creatorId: string,
): Promise<CreatorLimits> {
  const profileDelegate = (prisma as unknown as { creatorProfile?: PrismaClient['creatorProfile'] }).creatorProfile;
  if (!profileDelegate) {
    return { tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 };
  }
  const profile = await profileDelegate.findUnique({
    where: { userId: creatorId },
    select: { tier: true, maxPlaysets: true, maxItemsPerSet: true },
  });
  if (!profile) {
    return { tier: 'FREE', maxPlaysets: 3, maxItemsPerSet: 50 };
  }
  return profile;
}

/** Active slots count DRAFT + PUBLISHED + moderator-REMOVED (creator-ARCHIVED frees a slot). */
export async function countActivePlaysetSlots(
  prisma: PrismaClient,
  userIds: readonly string[],
): Promise<number> {
  if (userIds.length === 0) return 0;
  return prisma.playset.count({
    where: {
      creatorId: { in: [...userIds] },
      OR: [{ status: { in: ['DRAFT', 'PUBLISHED'] } }, { moderationState: 'REMOVED' }],
    },
  });
}

/** Resolve all free-tier accounts linked via shared device hash (anti-alt pool). */
export async function findLinkedFreeUserIds(
  prisma: PrismaClient,
  creatorId: string,
): Promise<string[]> {
  const deviceDelegate = (prisma as unknown as { creatorDevice?: PrismaClient['creatorDevice'] }).creatorDevice;
  const profileDelegate = (prisma as unknown as { creatorProfile?: PrismaClient['creatorProfile'] }).creatorProfile;
  if (!deviceDelegate || !profileDelegate) return [creatorId];

  const myDevices = await deviceDelegate.findMany({
    where: { userId: creatorId },
    select: { deviceHash: true },
  });
  if (myDevices.length === 0) return [creatorId];

  const linked = await deviceDelegate.findMany({
    where: { deviceHash: { in: myDevices.map((d) => d.deviceHash) } },
    select: { userId: true },
  });
  const candidateIds = [...new Set([creatorId, ...linked.map((d) => d.userId)])];
  if (candidateIds.length <= 1) return [creatorId];

  const freeProfiles = await profileDelegate.findMany({
    where: { userId: { in: candidateIds }, tier: 'FREE' },
    select: { userId: true },
  });
  return [...new Set([creatorId, ...freeProfiles.map((p) => p.userId)])];
}

async function resolveStoredItems(
  prisma: PrismaClient,
  env: Env | undefined,
  creatorId: string,
  rawItems: RawCreatorItem[],
  formatting: { metricUnit: string; decimalPlaces: number | null },
  existingMap?: Map<string, { imageUrl: string | null; mediaId: string | null; attribution: string | null }>,
): Promise<StoredItem[]> {
  const mediaIds = [
    ...new Set(
      rawItems
        .map((item) => item.mediaId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];

  const mediaById = new Map<string, { id: string; publicUrl: string }>();
  if (mediaIds.length > 0) {
    const mediaRows = await prisma.uploadedMedia.findMany({
      where: { id: { in: mediaIds }, creatorId },
      select: { id: true, publicUrl: true },
    });
    for (const row of mediaRows) {
      mediaById.set(row.id, row);
    }
    for (const requestedId of mediaIds) {
      if (!mediaById.has(requestedId)) {
        throw ApiError.badRequest('Uploaded image does not belong to this creator.', 'INVALID_MEDIA_ID');
      }
    }
  }

  const managedPrefix = env ? playsetMediaPublicPrefix(env) : null;

  return rawItems.map((item) => {
    const value = assertValueInRange(normalizeValue(item.value));
    const retained = item.id !== undefined ? existingMap?.get(item.id) : undefined;
    const fallbackImageUrl = retained?.imageUrl ?? null;
    const fallbackMediaId = retained?.mediaId ?? null;
    const attribution = retained?.attribution ?? null;

    let imageUrl: string | null;
    let mediaId: string | null;

    if (typeof item.mediaId === 'string' && item.mediaId.length > 0) {
      const media = mediaById.get(item.mediaId)!;
      imageUrl = media.publicUrl;
      mediaId = media.id;
    } else if (item.mediaId === null || item.imageUrl === null) {
      imageUrl = null;
      mediaId = null;
    } else if (item.imageUrl === undefined) {
      imageUrl = fallbackImageUrl;
      mediaId = fallbackMediaId;
    } else {
      const isRetainedLegacy = Boolean(fallbackImageUrl && item.imageUrl === fallbackImageUrl);
      const isManaged = Boolean(managedPrefix && item.imageUrl.startsWith(managedPrefix));
      if (!isRetainedLegacy && !isManaged) {
        throw ApiError.badRequest(
          'External image URLs are no longer supported. Upload an image instead.',
          'IMAGE_UPLOAD_REQUIRED',
        );
      }
      imageUrl = item.imageUrl;
      mediaId = isRetainedLegacy ? fallbackMediaId : null;
    }

    const explicitDisplay = item.displayValue?.trim();
    return {
      id: item.id,
      name: item.name,
      value,
      displayValue: explicitDisplay
        ? explicitDisplay
        : formatPlaysetDisplayValue(value, formatting.metricUnit, formatting.decimalPlaces),
      imageUrl,
      mediaId,
      attribution,
      sourceLabel: item.sourceLabel,
      sourceYear: item.sourceYear ?? null,
    };
  });
}

async function assertNotRestricted(
  prisma: PrismaClient,
  creatorId: string,
  action: 'PUBLISH',
): Promise<void> {
  const restrictionDelegate = (prisma as unknown as { creatorRestriction?: PrismaClient['creatorRestriction'] }).creatorRestriction;
  if (!restrictionDelegate) return;
  const now = new Date();
  const hit = await restrictionDelegate.findFirst({
    where: {
      userId: creatorId,
      type: { in: action === 'PUBLISH' ? ['PUBLISH_BAN', 'SUSPENDED'] : ['SUSPENDED'] },
      liftedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    select: { type: true, reason: true },
  });
  if (hit) {
    throw new ApiError(
      403,
      hit.type === 'SUSPENDED' ? 'CREATOR_SUSPENDED' : 'CREATOR_PUBLISH_BANNED',
      `Your account is restricted from publishing: ${hit.reason}`,
    );
  }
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

/** `POST /me/playsets` — new sets are PRIVATE drafts (D2). Enforces Free/Pro slot & item caps. */
export async function createCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  input: CreateCreatorPlaysetBody,
  env?: Env,
): Promise<CreatorPlaysetDetail> {
  const limits = await getCreatorLimits(prisma, creatorId);
  if (input.items.length > limits.maxItemsPerSet) {
    throw ApiError.badRequest(
      `Your ${limits.tier === 'PRO' ? 'Creator Pro' : 'Free'} plan allows up to ${limits.maxItemsPerSet} items per playset.`,
      'TIER_ITEM_LIMIT_EXCEEDED',
    );
  }

  const ownSlots = await countActivePlaysetSlots(prisma, [creatorId]);
  if (ownSlots >= limits.maxPlaysets) {
    throw new ApiError(
      403,
      'PLAYSET_LIMIT_REACHED',
      limits.tier === 'PRO'
        ? `You have reached the ${limits.maxPlaysets}-playset limit. Archive or delete an unused playset to make room.`
        : `Free accounts can hold up to ${limits.maxPlaysets} active playsets. Archive or delete one, or upgrade to Creator Pro for 25 slots.`,
    );
  }

  if (limits.tier === 'FREE') {
    const linkedIds = await findLinkedFreeUserIds(prisma, creatorId);
    if (linkedIds.length > 1) {
      const poolSlots = await countActivePlaysetSlots(prisma, linkedIds);
      if (poolSlots >= limits.maxPlaysets) {
        throw new ApiError(
          403,
          'FREE_TIER_DEVICE_LIMIT',
          `This device has reached the Free tier limit of ${limits.maxPlaysets} active playsets across free accounts. Archive or delete a set, or upgrade to Creator Pro to unlock 25 slots.`,
        );
      }
    }
  }

  const id = randomUUID();
  const decimalPlaces = input.decimalPlaces ?? null;
  const items = await resolveStoredItems(prisma, env, creatorId, input.items, {
    metricUnit: input.metricUnit,
    decimalPlaces,
  });
  const autoFlags = computeAutoFlags({
    title: input.title,
    description: input.description,
    items: input.items,
  });

  await prisma.playset.create({
    data: {
      id,
      creatorId,
      title: input.title,
      description: input.description,
      metricName: input.metricName,
      metricUnit: input.metricUnit,
      decimalPlaces,
      visibility: input.visibility ?? 'PRIVATE',
      status: 'DRAFT',
      revision: 1,
      autoFlags,
      items: {
        create: items.map((item, index) => ({
          name: item.name,
          value: item.value,
          displayValue: item.displayValue,
          imageUrl: item.imageUrl,
          mediaId: item.mediaId,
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
  env?: Env,
): Promise<CreatorPlaysetDetail> {
  const existing = await prisma.playset.findFirst({
    where: { id, creatorId },
    include: {
      items: { select: { id: true, imageUrl: true, mediaId: true, attribution: true } },
    },
  });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.status === 'ARCHIVED') {
    throw new ApiError(409, 'SET_ARCHIVED', 'Archived playsets cannot be edited.');
  }
  if (existing.moderationState === 'REMOVED') {
    throw new ApiError(
      403,
      'PLAYSET_REMOVED_BY_MODERATION',
      'This playset was removed by moderation and cannot be edited.',
    );
  }

  const limits = await getCreatorLimits(prisma, creatorId);
  if (input.items.length > limits.maxItemsPerSet) {
    throw ApiError.badRequest(
      `Your ${limits.tier === 'PRO' ? 'Creator Pro' : 'Free'} plan allows up to ${limits.maxItemsPerSet} items per playset.`,
      'TIER_ITEM_LIMIT_EXCEEDED',
    );
  }

  const existingMap = new Map(
    existing.items.map((item) => [
      item.id,
      {
        imageUrl: item.imageUrl,
        mediaId: item.mediaId ?? null,
        attribution: item.attribution,
      },
    ]),
  );
  const seen = new Set<string>();
  for (const item of input.items) {
    if (item.id !== undefined) {
      if (seen.has(item.id)) {
        throw ApiError.badRequest('Duplicate item id.', 'DUPLICATE_ITEM_ID');
      }
      seen.add(item.id);
      if (!existingMap.has(item.id)) {
        throw ApiError.badRequest('Item id does not belong to this playset.', 'INVALID_ITEM_ID');
      }
    }
  }

  const nextDecimalPlaces =
    input.decimalPlaces !== undefined ? input.decimalPlaces : (existing.decimalPlaces ?? null);
  const items = await resolveStoredItems(
    prisma,
    env,
    creatorId,
    input.items,
    { metricUnit: input.metricUnit, decimalPlaces: nextDecimalPlaces },
    existingMap,
  );
  const autoFlags = computeAutoFlags({
    title: input.title,
    description: input.description,
    items: input.items,
  });
  const nextModerationState: ModerationState =
    existing.moderationState === 'APPROVED' ? 'UNREVIEWED' : existing.moderationState;

  await prisma.$transaction(async (tx) => {
    const guarded = await tx.playset.updateMany({
      where: { id, creatorId, revision: input.expectedRevision },
      data: {
        title: input.title,
        description: input.description,
        metricName: input.metricName,
        metricUnit: input.metricUnit,
        decimalPlaces: nextDecimalPlaces,
        visibility: input.visibility,
        status: 'DRAFT',
        moderationState: nextModerationState,
        autoFlags,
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
          mediaId: item.mediaId,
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
  await assertNotRestricted(prisma, creatorId, 'PUBLISH');

  const existing = await prisma.playset.findFirst({
    where: { id, creatorId },
    include: { items: { select: { name: true, sourceLabel: true, value: true } } },
  });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.status === 'ARCHIVED') {
    throw new ApiError(409, 'SET_ARCHIVED', 'Archived playsets cannot be published.');
  }
  if (existing.moderationState === 'REMOVED') {
    throw new ApiError(
      403,
      'PLAYSET_REMOVED_BY_MODERATION',
      'This playset was removed by moderation and cannot be republished.',
    );
  }

  const limits = await getCreatorLimits(prisma, creatorId);
  const maxItems = Math.min(CREATOR_ITEMS_MAX, limits.maxItemsPerSet);
  const itemCount = existing.items.length;
  if (itemCount < CREATOR_PUBLISH_MIN_ITEMS || itemCount > maxItems) {
    throw ApiError.badRequest(
      `A published playset needs between ${CREATOR_PUBLISH_MIN_ITEMS} and ${maxItems} items.`,
      itemCount > limits.maxItemsPerSet ? 'TIER_ITEM_LIMIT_EXCEEDED' : 'PUBLISH_ITEMS_OUT_OF_RANGE',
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

  const autoFlags = computeAutoFlags({
    title: existing.title,
    description: existing.description,
    items: existing.items,
  });

  const guarded = await prisma.playset.updateMany({
    where: { id, creatorId, revision: expectedRevision },
    data: {
      status: 'PUBLISHED',
      publishedAt: existing.publishedAt ?? new Date(),
      autoFlags,
      revision: { increment: 1 },
    },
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

const FREE_ARCHIVE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** `POST /me/playsets/:id/archive` — idempotent; frees a slot (24h cooldown on Free tier). */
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
  if (existing.moderationState === 'REMOVED') {
    throw new ApiError(
      403,
      'PLAYSET_REMOVED_BY_MODERATION',
      'Moderator-removed playsets still count against your slots and cannot be archived.',
    );
  }

  const limits = await getCreatorLimits(prisma, creatorId);
  if (limits.tier === 'FREE') {
    const cooldownSince = new Date(Date.now() - FREE_ARCHIVE_COOLDOWN_MS);
    const recentArchived = await prisma.playset.findFirst({
      where: {
        creatorId,
        status: 'ARCHIVED',
        id: { not: id },
        updatedAt: { gt: cooldownSince },
      },
      select: { id: true },
    });
    if (recentArchived) {
      throw new ApiError(
        429,
        'ARCHIVE_COOLDOWN',
        'Free accounts can archive at most one playset every 24 hours. Upgrade to Creator Pro for 25 slots.',
      );
    }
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

/**
 * `DELETE /me/playsets/:id` — permanently removes an owned playset (DRAFT, PUBLISHED, or ARCHIVED).
 * Frees an active slot when the set was not already ARCHIVED, with no 24h cooldown.
 */
export async function deleteCreatorPlayset(
  prisma: PrismaClient,
  creatorId: string,
  id: string,
  expectedRevision?: number,
  env?: Env,
): Promise<{ deleted: true; id: string; freedSlot: boolean }> {
  const existing = await prisma.playset.findFirst({
    where: { id, creatorId },
    select: {
      id: true,
      status: true,
      revision: true,
      moderationState: true,
      items: { select: { mediaId: true } },
    },
  });
  if (!existing) throw ApiError.notFound('Playset not found.');
  if (existing.moderationState === 'REMOVED') {
    throw new ApiError(
      403,
      'PLAYSET_REMOVED_BY_MODERATION',
      'Moderator-removed playsets still count against your slots and cannot be deleted.',
    );
  }
  if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
    throw ApiError.conflict('Playset changed since it was loaded.', 'REVISION_CONFLICT');
  }

  const candidateMediaIds = [
    ...new Set(
      (existing.items ?? [])
        .map((item) => item.mediaId)
        .filter((mediaId): mediaId is string => typeof mediaId === 'string' && mediaId.length > 0),
    ),
  ];

  await prisma.$transaction(async (tx) => {
    const current = await tx.playset.findFirst({
      where: {
        id,
        creatorId,
        ...(expectedRevision !== undefined ? { revision: expectedRevision } : {}),
      },
      select: { id: true },
    });
    if (!current) {
      throw ApiError.conflict('Playset changed since it was loaded.', 'REVISION_CONFLICT');
    }

    const notifDelegate = (tx as unknown as { creatorNotification?: PrismaClient['creatorNotification'] }).creatorNotification;
    if (notifDelegate) {
      await notifDelegate.updateMany({
        where: { userId: creatorId, playsetId: id },
        data: { playsetId: null },
      });
    }

    const sessionDelegate = (tx as unknown as { gameSession?: PrismaClient['gameSession'] }).gameSession;
    if (sessionDelegate) {
      await sessionDelegate.deleteMany({ where: { playsetId: id } });
    }

    await tx.playset.delete({ where: { id } });
  });

  if (candidateMediaIds.length > 0) {
    try {
      const itemDelegate = (prisma as unknown as { playsetItem?: PrismaClient['playsetItem'] }).playsetItem;
      const mediaDelegate = (prisma as unknown as { uploadedMedia?: PrismaClient['uploadedMedia'] }).uploadedMedia;
      if (itemDelegate && mediaDelegate) {
        for (const mediaId of candidateMediaIds) {
          const refs = await itemDelegate.count({ where: { mediaId } });
          if (refs === 0) {
            const media = await mediaDelegate.findFirst({
              where: { id: mediaId, creatorId },
              select: { id: true, storagePath: true },
            });
            if (media) {
              await mediaDelegate.deleteMany({ where: { id: mediaId, creatorId } });
              if (env) {
                await deleteStorageObject(env, media.storagePath);
              }
            }
          }
        }
      }
    } catch {
      // Media cleanup after playset deletion is strictly best-effort.
    }
  }

  return {
    deleted: true,
    id,
    freedSlot: existing.status !== 'ARCHIVED',
  };
}
