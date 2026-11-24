import { isCategoryFresh } from './freshness';
import type {
  CatalogRefreshStatus,
  CategoryDomain,
  CategoryValueKind,
  PrismaClient,
} from '@prisma/client';
import type { Env } from '../env';
import {
  CATEGORY_DEFINITIONS,
  categoryDefinition,
  isProviderConfigured,
  type CategoryDefinition,
} from './definitions';

export type CategoryAvailability = 'SUPPORTED' | 'DEGRADED' | 'UNAVAILABLE';

export interface CategoryPreviewItem {
  id: string;
  name: string;
  imageUrl: string | null;
  attribution: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

export interface CategoryFreshness {
  lastRefreshedAt: string | null;
  lastRefreshStatus: CatalogRefreshStatus;
}

export interface CategorySummary {
  id: string;
  title: string;
  description: string;
  domain: CategoryDomain;
  valueKind: CategoryValueKind;
  metric: { name: string; unit: string };
  provider: { key: string; metric: string; url: string | null };
  provenance: { label: string; sourceUrl: string | null };
  availability: CategoryAvailability;
  unavailableReason: string | null;
  freshness: CategoryFreshness;
  playable: boolean;
  playsetId: string | null;
  itemCount: number;
  synthetic: boolean;
  allowStaleOverride: boolean;
  moderationState: string | null;
}

export interface CategoryDetail extends CategorySummary {
  preview: CategoryPreviewItem[];
}

export interface CategoryPage {
  total: number;
  categories: CategorySummary[];
}

const SYNTHETIC_LABEL = /synthetic/i;

function isSyntheticItems(items: { sourceLabel: string }[]): boolean {
  if (items.length === 0) return false;
  return items.every((item) => SYNTHETIC_LABEL.test(item.sourceLabel));
}

/**
 * Idempotently create/update the 11 catalog rows. Static metadata is refreshed;
 * refresh status/freshness is never overwritten by a seed.
 */
export async function seedCatalogDefinitions(prisma: PrismaClient): Promise<number> {
  for (const definition of CATEGORY_DEFINITIONS) {
    const data = {
      title: definition.title,
      description: definition.description,
      domain: definition.domain,
      valueKind: definition.valueKind,
      metricName: definition.metricName,
      metricUnit: definition.metricUnit,
      providerKey: definition.providerKey,
      providerMetric: definition.providerMetric,
      providerUrl: definition.providerUrl,
      provenanceLabel: definition.provenanceLabel,
      playsetId: definition.playsetId,
      sortOrder: definition.sortOrder,
    };
    await prisma.category.upsert({
      where: { id: definition.id },
      create: {
        id: definition.id,
        ...data,
        lastRefreshStatus: 'NEVER',
      },
      update: data,
    });
  }
  return CATEGORY_DEFINITIONS.length;
}

interface LinkedPlayset {
  id: string;
  status: string;
  visibility: string;
  moderationState: string;
  moderationReason: string | null;
  items: {
    id: string;
    name: string;
    imageUrl: string | null;
    attribution: string | null;
    sourceLabel: string;
    sourceYear: number | null;
    value: unknown;
    sortOrder: number;
  }[];
}

function availabilityFor(
  definition: CategoryDefinition,
  env: Env,
  linked: LinkedPlayset | undefined,
  lastRefreshStatus: CatalogRefreshStatus,
  lastRefreshedAt: Date | null | undefined,
  allowStaleOverride: boolean,
  now: number,
): { availability: CategoryAvailability; unavailableReason: string | null; playable: boolean; synthetic: boolean } {
  const items = linked?.items ?? [];
  const distinct = new Set(items.map((item) => Number(item.value)));
  const moderationBlocked =
    linked?.moderationState === 'HIDDEN' || linked?.moderationState === 'REMOVED';
  const playable =
    !moderationBlocked &&
    linked?.status === 'PUBLISHED' &&
    (linked.visibility === 'PUBLIC' || linked.visibility === 'UNLISTED') &&
    items.length >= 2 &&
    distinct.size >= 2;
  const synthetic = isSyntheticItems(items);

  if (definition.adapter === null) {
    return {
      availability: 'UNAVAILABLE',
      unavailableReason:
        definition.unsupportedReason ?? 'This category is not available yet.',
      playable,
      synthetic,
    };
  }
  if (linked?.moderationState === 'REMOVED') {
    return {
      availability: 'UNAVAILABLE',
      unavailableReason: linked.moderationReason
        ? `Removed by administrators: ${linked.moderationReason}`
        : 'Removed by administrators.',
      playable: false,
      synthetic,
    };
  }
  if (linked?.moderationState === 'HIDDEN') {
    return {
      availability: 'UNAVAILABLE',
      unavailableReason: linked.moderationReason
        ? `Hidden by administrators: ${linked.moderationReason}`
        : 'Hidden by administrators.',
      playable: false,
      synthetic,
    };
  }
  const fresh = isCategoryFresh(definition, lastRefreshedAt, now, false);
  if (!fresh && !allowStaleOverride) {
    return { availability: 'UNAVAILABLE', unavailableReason: 'Provider data is stale or has not been refreshed.', playable: false, synthetic };
  }
  if (!playable) {
    return {
      availability: 'UNAVAILABLE',
      unavailableReason: 'No published content is available.',
      playable,
      synthetic,
    };
  }
  if (!fresh && allowStaleOverride) {
    return {
      availability: 'DEGRADED',
      unavailableReason: 'Stale cached data reinstated by administrator override.',
      playable,
      synthetic,
    };
  }
  if (synthetic) {
    return {
      availability: 'DEGRADED',
      unavailableReason: 'Only synthetic development data is available.',
      playable,
      synthetic,
    };
  }
  if (!isProviderConfigured(definition, env)) {
    return {
      availability: 'DEGRADED',
      unavailableReason:
        'Cached content is available, but the refresh source is not configured.',
      playable,
      synthetic,
    };
  }
  if (lastRefreshStatus === 'FAILED') {
    return {
      availability: 'DEGRADED',
      unavailableReason: 'The last provider refresh failed; cached content is served.',
      playable,
      synthetic,
    };
  }
  return { availability: 'SUPPORTED', unavailableReason: null, playable, synthetic };
}

async function buildDetails(
  prisma: PrismaClient,
  env: Env,
  definitions: readonly CategoryDefinition[],
): Promise<CategoryDetail[]> {
  const ids = definitions.map((definition) => definition.id);
  const rows = ids.length === 0
    ? []
    : await prisma.category.findMany({ where: { id: { in: ids } } });
  const byId = new Map(rows.map((row) => [row.id, row]));

  const playsetIds = definitions
    .map((definition) => definition.playsetId)
    .filter((id): id is string => typeof id === 'string');
  const playsets = playsetIds.length === 0
    ? []
    : await prisma.playset.findMany({
        where: { id: { in: playsetIds } },
        select: {
          id: true,
          status: true,
          visibility: true,
          moderationState: true,
          moderationReason: true,
          items: {
            orderBy: { sortOrder: 'asc' },
            select: {
              id: true,
              name: true,
              imageUrl: true,
              attribution: true,
              sourceLabel: true,
              sourceYear: true,
              value: true,
              sortOrder: true,
            },
          },
        },
      });
  const playsetById = new Map(playsets.map((playset) => [playset.id, playset]));

  const now = Date.now();
  return definitions.map((definition) => {
    const row = byId.get(definition.id);
    const linked = definition.playsetId
      ? playsetById.get(definition.playsetId)
      : undefined;
    const lastRefreshStatus = row?.lastRefreshStatus ?? 'NEVER';
    const allowStaleOverride = Boolean(row?.allowStaleOverride);
    const status = availabilityFor(
      definition,
      env,
      linked,
      lastRefreshStatus,
      row?.lastRefreshedAt,
      allowStaleOverride,
      now,
    );
    const items = linked?.items ?? [];

    return {
      id: definition.id,
      title: definition.title,
      description: definition.description,
      domain: definition.domain,
      valueKind: definition.valueKind,
      metric: { name: definition.metricName, unit: definition.metricUnit },
      provider: {
        key: definition.providerKey,
        metric: definition.providerMetric,
        url: definition.providerUrl,
      },
      provenance: {
        label: definition.provenanceLabel,
        sourceUrl: definition.providerUrl,
      },
      availability: status.availability,
      unavailableReason: status.unavailableReason,
      freshness: {
        lastRefreshedAt: row?.lastRefreshedAt
          ? row.lastRefreshedAt.toISOString()
          : null,
        lastRefreshStatus,
      },
      playable: status.playable,
      playsetId: definition.playsetId,
      itemCount: items.length,
      synthetic: status.synthetic,
      allowStaleOverride,
      moderationState: linked?.moderationState ?? null,
      preview: items.slice(0, 5).map((item) => ({
        id: item.id,
        name: item.name,
        imageUrl: item.imageUrl,
        attribution: item.attribution,
        sourceLabel: item.sourceLabel,
        sourceYear: item.sourceYear,
      })),
    };
  });
}

function toSummary(detail: CategoryDetail): CategorySummary {
  const { preview: _preview, ...summary } = detail;
  return summary;
}

/** All 11 categories, sorted by catalog order. */
export async function listCategories(prisma: PrismaClient, env: Env): Promise<CategoryPage> {
  const definitions = [...CATEGORY_DEFINITIONS].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
  );
  const details = await buildDetails(prisma, env, definitions);
  return {
    total: details.length,
    categories: details.map(toSummary),
  };
}

/** One category with safe preview items, or `null` for an unknown ID. */
export async function getCategory(
  prisma: PrismaClient,
  env: Env,
  id: string,
): Promise<CategoryDetail | null> {
  const definition = categoryDefinition(id);
  if (!definition) return null;
  const [detail] = await buildDetails(prisma, env, [definition]);
  return detail ?? null;
}
