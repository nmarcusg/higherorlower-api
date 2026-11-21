import type { Prisma } from '@prisma/client';
import { CATEGORY_DEFINITIONS, type CategoryDefinition } from './definitions';

export const METRIKA_MAX_AGE_MS = 14 * 86_400_000;

/** Metrika's lastRefreshedAt is the oldest source collection time in the import. */
export function isCategoryFresh(
  definition: CategoryDefinition,
  collectedAt: Date | null | undefined,
  now: number,
): boolean {
  if (definition.adapter !== 'metrika') return true;
  const time = collectedAt?.getTime();
  return time !== undefined && Number.isFinite(time) && time <= now && now - time <= METRIKA_MAX_AGE_MS;
}

export function metrikaDefinitionForPlayset(playsetId: string): CategoryDefinition | undefined {
  return CATEGORY_DEFINITIONS.find((definition) => definition.adapter === 'metrika' && definition.playsetId === playsetId);
}

/** Caller holds the playset row lock, serializing the check with imports. */
export async function isPlaysetFresh(tx: Prisma.TransactionClient, playsetId: string, now: number): Promise<boolean> {
  const definition = metrikaDefinitionForPlayset(playsetId);
  if (!definition) return true;
  const category = await tx.category.findUnique({ where: { id: definition.id }, select: { lastRefreshedAt: true } });
  return isCategoryFresh(definition, category?.lastRefreshedAt, now);
}
