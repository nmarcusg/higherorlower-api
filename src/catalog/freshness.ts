import type { Prisma } from '@prisma/client';
import { CATEGORY_DEFINITIONS, type CategoryDefinition } from './definitions';

export const METRIC_MAX_AGE_MS = 14 * 86_400_000;
export const MONTHLY_METRIC_MAX_AGE_MS = 35 * 86_400_000;
const FRESHNESS_MAX_AGE_BY_ID: Record<string, number> = {
  'twitch-followers': METRIC_MAX_AGE_MS,
  'music-monthly-listeners': MONTHLY_METRIC_MAX_AGE_MS,
};

/** The timestamp is the oldest source collection time in the import. */
export function isCategoryFresh(
  definition: CategoryDefinition,
  collectedAt: Date | null | undefined,
  now: number,
  allowStaleOverride = false,
): boolean {
  if (allowStaleOverride) return true;
  if (!Object.hasOwn(FRESHNESS_MAX_AGE_BY_ID, definition.id)) return true;
  const maxAgeMs = FRESHNESS_MAX_AGE_BY_ID[definition.id];
  const time = collectedAt?.getTime();
  return time !== undefined && Number.isFinite(time) && time <= now && now - time <= maxAgeMs;
}

export function freshnessDefinitionForPlayset(playsetId: string): CategoryDefinition | undefined {
  return CATEGORY_DEFINITIONS.find(
    (definition) => Object.hasOwn(FRESHNESS_MAX_AGE_BY_ID, definition.id) && definition.playsetId === playsetId,
  );
}

/** Caller holds the playset row lock, serializing the check with imports. */
export async function isPlaysetFresh(tx: Prisma.TransactionClient, playsetId: string, now: number): Promise<boolean> {
  const definition = freshnessDefinitionForPlayset(playsetId);
  if (!definition) return true;
  const category = await tx.category.findUnique({
    where: { id: definition.id },
    select: { lastRefreshedAt: true, allowStaleOverride: true },
  });
  return isCategoryFresh(definition, category?.lastRefreshedAt, now, Boolean(category?.allowStaleOverride));
}
