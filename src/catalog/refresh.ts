import { DecapiError } from './decapi';
import { ProviderIdentityError } from './provider-identities';
import { MonthlyListenersSnapshotError } from './monthly-listeners-snapshot';
import { MetrikaError } from './metrika';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { isSyntheticPlayset, isValidItemValue, normalizeItemName } from '../playsets/validation';
import {
  buildProviderDataset,
  ProviderError,
  type FetchLike,
  type ProviderContext,
  type ProviderItem,
} from './adapters';
import { CATEGORY_DEFINITIONS, categoryDefinition, isProviderConfigured } from './definitions';
import { ingestCatalogImages } from './image-compression';

export type RefreshAction =
  | 'created'
  | 'updated'
  | 'skipped'
  | 'unavailable'
  | 'would-create'
  | 'would-update'
  | 'failed';

export interface RefreshOutcome {
  categoryId: string;
  action: RefreshAction;
  itemCount: number;
  duplicatesRemoved: number;
  reason?: string;
}

export interface RefreshOptions {
  categories: string[] | 'all';
  dryRun?: boolean;
  force?: boolean;
  maxItems?: number;
  minItems?: number;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  now?: number;
}

export class RefreshValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefreshValidationError';
  }
}

const MAX_VALUE_MAGNITUDE = 1e24;
const MAX_ITEMS = 200;
const MIN_ITEMS = 2;

interface PreparedItems {
  items: ProviderItem[];
  duplicatesRemoved: number;
}

/**
 * Validate, normalize, deduplicate and bound provider items.
 *
 * Duplicate policy: keep the first provider-order item for the same
 * case-insensitive name and source year. Provider order is meaningful
 * (popularity/rank), and keeping the year preserves remakes. Invalid values or
 * labels fail the whole category rather than silently dropping content.
 */
export function prepareItems(items: ProviderItem[], maxItems: number, minItems = MIN_ITEMS): PreparedItems {
  if (!Number.isInteger(maxItems) || maxItems < MIN_ITEMS || maxItems > MAX_ITEMS) {
    throw new RefreshValidationError(
      `maxItems must be an integer between ${MIN_ITEMS} and ${MAX_ITEMS}.`,
    );
  }
  if (!Number.isInteger(minItems) || minItems < MIN_ITEMS || minItems > maxItems) {
    throw new RefreshValidationError(`minItems must be an integer between ${MIN_ITEMS} and maxItems (${maxItems}).`);
  }

  const seen = new Set<string>();
  const prepared: ProviderItem[] = [];
  let duplicatesRemoved = 0;

  for (const item of items) {
    if (!isValidItemValue(item.value)) {
      throw new RefreshValidationError('Provider returned an item without a finite numeric value.');
    }
    const value = Number(item.value.toFixed(6));
    if (!Number.isFinite(value) || Math.abs(value) >= MAX_VALUE_MAGNITUDE) {
      throw new RefreshValidationError('Provider returned an item value that is out of range.');
    }
    const name = normalizeItemName(item.name);
    const sourceLabel = item.sourceLabel.trim();
    if (!name || !sourceLabel) {
      throw new RefreshValidationError('Provider returned an item without a usable name or source label.');
    }
    const sourceYear = item.sourceYear === null || item.sourceYear === undefined
      ? null
      : Number.isInteger(item.sourceYear) && item.sourceYear > 0 && item.sourceYear <= 9999
        ? item.sourceYear
        : null;
    const key = `${name.toLowerCase()}|${sourceYear ?? ''}`;
    if (seen.has(key)) {
      duplicatesRemoved += 1;
      continue;
    }
    seen.add(key);

    prepared.push({
      name,
      value,
      displayValue: item.displayValue.trim() || String(value),
      imageUrl: item.imageUrl ?? null,
      attribution: item.attribution?.trim() || null,
      sourceLabel,
      sourceYear,
    });
  }

  const bounded = prepared.slice(0, maxItems);
  if (bounded.length < minItems) {
    throw new RefreshValidationError(`Provider returned ${bounded.length} usable items; at least ${minItems} are required.`);
  }
  if (new Set(bounded.map((item) => item.value)).size < 2) {
    throw new RefreshValidationError('Provider returned fewer than two distinct values.');
  }

  return { items: bounded, duplicatesRemoved };
}

function safeRefreshError(err: unknown): string {
  if (err instanceof ProviderError || err instanceof MonthlyListenersSnapshotError || err instanceof MetrikaError || err instanceof DecapiError || err instanceof ProviderIdentityError || err instanceof RefreshValidationError) {
    return err.message.slice(0, 500);
  }
  return 'Provider refresh failed.';
}

function twitchItemKey(item: { name: string; sourceYear: number | null }): string {
  return `${normalizeItemName(item.name).toLocaleLowerCase()}|${item.sourceYear ?? ''}`;
}

/** Keep an already vetted Twitch avatar when an optional enrichment request
 * temporarily returns no image. New live/local vetted URLs always take priority.
 */
export function preserveTwitchImages<T extends { name: string; sourceYear: number | null; imageUrl: string | null }>(
  incoming: T[],
  previous: Array<{ name: string; sourceYear: number | null; imageUrl: string | null }>,
): T[] {
  const previousByKey = new Map<string, string>();
  for (const item of previous) {
    if (!item.imageUrl) continue;
    try {
      const url = new URL(item.imageUrl);
      if (url.protocol === 'https:' && url.hostname === 'static-cdn.jtvnw.net') {
        previousByKey.set(twitchItemKey(item), url.href);
      }
    } catch { /* ignore malformed historical image URLs */ }
  }
  return incoming.map((item) => item.imageUrl
    ? item
    : { ...item, imageUrl: previousByKey.get(twitchItemKey(item)) ?? null });
}

async function markRefreshFailed(
  prisma: PrismaClient,
  categoryId: string,
  reason: string,
): Promise<void> {
  try {
    await prisma.category.update({
      where: { id: categoryId },
      data: { lastRefreshStatus: 'FAILED', lastRefreshError: reason },
    });
  } catch {
    // The outer transaction did not run; a failed status write must not hide the
    // original refresh failure.
  }
}

async function refreshOne(
  prisma: PrismaClient,
  env: Env,
  categoryId: string,
  options: RefreshOptions,
  context: ProviderContext,
  now: number,
): Promise<RefreshOutcome> {
  const definition = categoryDefinition(categoryId);
  if (!definition) {
    return {
      categoryId,
      action: 'failed',
      itemCount: 0,
      duplicatesRemoved: 0,
      reason: 'Unknown category id.',
    };
  }
  if (definition.adapter === null) {
    return {
      categoryId,
      action: 'unavailable',
      itemCount: 0,
      duplicatesRemoved: 0,
      reason: definition.unsupportedReason ?? 'No provider adapter is implemented for this category.',
    };
  }
  if (!isProviderConfigured(definition, env)) {
    return {
      categoryId,
      action: 'unavailable',
      itemCount: 0,
      duplicatesRemoved: 0,
      reason: 'Provider credentials are not configured.',
    };
  }

  try {
    const dataset = await buildProviderDataset(categoryId, context);
    const collectedAt = dataset.collectedAt === undefined ? now : Date.parse(dataset.collectedAt);
    if (!Number.isFinite(collectedAt) || collectedAt > now) {
      throw new RefreshValidationError('Provider collection timestamp is invalid or in the future.');
    }
    const prepared = prepareItems(dataset.items, context.maxItems, options.minItems ?? MIN_ITEMS);

    if (options.dryRun) {
      const existing = await prisma.playset.findUnique({
        where: { id: dataset.playsetId },
        include: { items: { select: { sourceLabel: true } } },
      });
      const protectedContent = existing && !options.force && !isSyntheticPlayset(existing.items);
      return {
        categoryId,
        action: protectedContent ? 'skipped' : existing ? 'would-update' : 'would-create',
        itemCount: prepared.items.length,
        duplicatesRemoved: prepared.duplicatesRemoved,
        ...(protectedContent ? { reason: 'Existing non-synthetic playset is not overwritten without --force.' } : {}),
      };
    }

    const compressedImages = await ingestCatalogImages(prepared.items, {
      supabaseUrl: env.supabase.url,
      supabaseSecretKey: env.supabase.secretKey,
      bucket: env.catalogImagesBucket,
      timeoutMs: context.timeoutMs,
    });
    const preparedWithImages = compressedImages.items;

    const action = await prisma.$transaction(async (tx): Promise<RefreshAction> => {
      // Serialize imports even when the playset row does not exist yet. Lock an
      // existing row as well so ordinary playset updates cannot race the check.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${dataset.playsetId}, 0))::text`;
      await tx.$queryRaw`SELECT id FROM playsets WHERE id = ${dataset.playsetId} FOR UPDATE`;
      const existing = await tx.playset.findUnique({
        where: { id: dataset.playsetId },
        include: { items: { select: { sourceLabel: true, name: true, sourceYear: true, imageUrl: true } } },
      });
      if (existing && !options.force && !isSyntheticPlayset(existing.items)) return 'skipped';

      const itemsToWrite = categoryId === 'twitch-followers' && existing
        ? preserveTwitchImages(preparedWithImages, existing.items)
        : preparedWithImages;

      await tx.playset.upsert({
        where: { id: dataset.playsetId },
        create: {
          id: dataset.playsetId,
          creatorId: null,
          title: dataset.title,
          description: dataset.description,
          metricName: dataset.metricName,
          metricUnit: dataset.metricUnit,
          visibility: 'PUBLIC',
          status: 'PUBLISHED',
          revision: 1,
        },
        update: {
          title: dataset.title,
          description: dataset.description,
          metricName: dataset.metricName,
          metricUnit: dataset.metricUnit,
          status: 'PUBLISHED',
          revision: { increment: 1 },
        },
      });
      await tx.playsetItem.deleteMany({ where: { playsetId: dataset.playsetId } });
      await tx.playsetItem.createMany({
        data: itemsToWrite.map((item, index) => ({
          playsetId: dataset.playsetId,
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
      await tx.category.update({
        where: { id: categoryId },
        data: {
          lastRefreshedAt: new Date(collectedAt),
          lastRefreshStatus: 'SUCCEEDED',
          lastRefreshError: null,
        },
      });
      return existing ? 'updated' : 'created';
    });

    return {
      categoryId,
      action,
      itemCount: prepared.items.length,
      duplicatesRemoved: prepared.duplicatesRemoved,
      ...(action === 'skipped' ? { reason: 'Existing non-synthetic playset is not overwritten without --force.' } : {}),
    };
  } catch (err) {
    const reason = safeRefreshError(err);
    if (!options.dryRun) await markRefreshFailed(prisma, categoryId, reason);
    return {
      categoryId,
      action: 'failed',
      itemCount: 0,
      duplicatesRemoved: 0,
      reason,
    };
  }
}

/**
 * Refresh selected catalog categories. Provider calls happen only here; never
 * from session/answer/catalog-read paths.
 */
export async function refreshCatalog(
  prisma: PrismaClient,
  env: Env,
  options: RefreshOptions,
): Promise<RefreshOutcome[]> {
  const ids = options.categories === 'all'
    ? CATEGORY_DEFINITIONS.map((definition) => definition.id)
    : options.categories;

  const now = options.now ?? Date.now();
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is not available. Node 22+ is required.');
  }
  const context: ProviderContext = {
    fetch: fetchImpl,
    timeoutMs: Math.max(1_000, options.timeoutMs ?? 15_000),
    maxItems: Math.min(MAX_ITEMS, Math.max(MIN_ITEMS, options.maxItems ?? 100)),
    tmdbApiKey: env.tmdbApiKey,
    youtubeApiKey: env.providerKeys.youtube,
    monthlyListenersSnapshotPath: env.monthlyListenersSnapshotPath,
    metrikaApiToken: env.providerKeys.metrikaApiToken,
    now,
    twitchClientId: env.providerKeys.twitchClientId,
    twitchClientSecret: env.providerKeys.twitchClientSecret,
    cache: new Map(),
  };

  const minItems = options.minItems ?? MIN_ITEMS;
  if (!Number.isInteger(minItems) || minItems < MIN_ITEMS || minItems > MAX_ITEMS) {
    throw new RefreshValidationError(`minItems must be an integer between ${MIN_ITEMS} and ${MAX_ITEMS}.`);
  }
  for (const id of ids) {
    const effectiveMaxItems = options.maxItems === undefined && id === 'twitch-followers'
      ? 60
      : context.maxItems;
    if (minItems > effectiveMaxItems) {
      throw new RefreshValidationError(`minItems (${minItems}) cannot exceed maxItems (${effectiveMaxItems}) for ${id}.`);
    }
  }

  const outcomes: RefreshOutcome[] = [];
  for (const id of ids) {
    const categoryContext = options.maxItems === undefined && id === 'twitch-followers'
      ? { ...context, maxItems: 60 }
      : context;
    outcomes.push(await refreshOne(prisma, env, id, options, categoryContext, now));
  }
  return outcomes;
}
