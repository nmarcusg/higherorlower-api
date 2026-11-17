/**
 * Pure playset import validation helpers.
 *
 * Kept free of Prisma, Express and environment loading so provider adapters,
 * seeds and tests can share the same rules.
 */

const SYNTHETIC_LABEL = /synthetic/i;

/** A comparison value must be a finite JSON number. */
export function isValidItemValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * A legacy synthetic playset is empty or every item is labelled synthetic.
 * Note: the catalog's public `synthetic` flag treats empty content differently;
 * this helper exists for overwrite protection.
 */
export function isSyntheticPlayset(items: { sourceLabel: string }[]): boolean {
  if (items.length === 0) return true;
  return items.every((item) => SYNTHETIC_LABEL.test(item.sourceLabel));
}

/** Trim and collapse internal whitespace for stable duplicate detection. */
export function normalizeItemName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}
