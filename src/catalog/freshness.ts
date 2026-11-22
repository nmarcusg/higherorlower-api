import type { Prisma } from '@prisma/client';
import { CATEGORY_DEFINITIONS, type CategoryDefinition } from './definitions';

export const METRIC_MAX_AGE_MS = 14 * 86_400_000;
export const METRIKA_MAX_AGE_MS = METRIC_MAX_AGE_MS;
const FRESHNESS_CATEGORY_IDS = new Set(['twitch-followers', 'music-monthly-listeners']);

/** The timestamp is the oldest source collection time in the import. */
export function isCategoryFresh(
  definition: CategoryDefinition,
  collectedAt: Date | null | undefined,
  now: number,
): boolean {
  if (!FRESHNESS_CATEGORY_IDS.has(definition.id)) return true;
  const time = collectedAt?.getTime();
  return time !== undefined && Number.isFinite(time) && time <= now && now - time <= METRIC_MAX_AGE_MS;
}

export function freshnessDefinitionForPlayset(playsetId: string): CategoryDefinition | undefined {
  return CATEGORY_DEFINITIONS.find((definition) => FRESHNESS_CATEGORY_IDS.has(definition.id) && definition.playsetId === playsetId);
}

export const metrikaDefinitionForPlayset = freshnessDefinitionForPlayset;

/** Caller holds the playset row lock, serializing the check with imports. */
export async function isPlaysetFresh(tx: Prisma.TransactionClient, playsetId: string, now: number): Promise<boolean> {
  const definition = freshnessDefinitionForPlayset(playsetId);
  if (!definition) return true;
  const category = await tx.category.findUnique({ where: { id: definition.id }, select: { lastRefreshedAt: true } });
  return isCategoryFresh(definition, category?.lastRefreshedAt, now);
}
