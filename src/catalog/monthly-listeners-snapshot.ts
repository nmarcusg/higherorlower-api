import { open } from 'node:fs/promises';
import { approvedMetricIdentities } from './provider-identities';
import type { ProviderItem } from './adapters';

export interface MonthlyListenersSnapshotContext { snapshotPath?: string; now?: number; maxItems: number }
export class MonthlyListenersSnapshotError extends Error {}
const MAX_AGE = 14 * 86_400_000;
const MAX_BYTES = 128 * 1024;
const record = (value: unknown): Record<string, unknown> | null => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const utcTime = (value: unknown): number => {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return NaN;
  const n = Date.parse(value);
  return Number.isFinite(n) && new Date(n).toISOString() === value ? n : NaN;
};

/** Read a complete, operator-reviewed local snapshot. This function performs no network requests. */
export async function buildMonthlyListenersSnapshotItems(ctx: MonthlyListenersSnapshotContext): Promise<{ items: ProviderItem[]; collectedAt: string }> {
  if (!ctx.snapshotPath) throw new MonthlyListenersSnapshotError('Monthly listeners snapshot is not configured.');
  if (!Number.isInteger(ctx.maxItems) || ctx.maxItems < 2 || ctx.maxItems > 200) throw new MonthlyListenersSnapshotError('Monthly listeners item limit is invalid.');
  const now = ctx.now ?? Date.now();
  if (!Number.isFinite(now)) throw new MonthlyListenersSnapshotError('Monthly listeners clock is invalid.');
  let payload: unknown;
  try {
    const file = await open(ctx.snapshotPath, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error();
      // A bounded read remains bounded even if a file is replaced or grows during import.
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_BYTES) throw new Error();
      payload = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await file.close(); }
  } catch { throw new MonthlyListenersSnapshotError('Monthly listeners snapshot could not be read.'); }
  const manifest = record(payload); const source = record(manifest?.source);
  const observed = utcTime(manifest?.observedAt); const reviewed = utcTime(manifest?.reviewedAt);
  if (manifest?.version !== 1 || manifest.category !== 'music-monthly-listeners' || manifest.metric !== 'SpotifyMonthlyListeners' || source?.name !== 'Spotify' || source.url !== 'https://open.spotify.com/' || typeof manifest.reviewer !== 'string' || !manifest.reviewer.trim() || manifest.reviewer.length > 200 || !Number.isFinite(observed) || !Number.isFinite(reviewed) || observed > reviewed || reviewed > now || now - observed > MAX_AGE || now - reviewed > MAX_AGE || !Array.isArray(manifest.items) || manifest.items.length < 2 || manifest.items.length > 200) throw new MonthlyListenersSnapshotError('Monthly listeners snapshot metadata is invalid or stale.');
  const identities = new Map(approvedMetricIdentities('music-monthly-listeners').map(row => [row.identifier, row]));
  const seen = new Set<string>(); const values = new Set<number>(); const items: ProviderItem[] = [];
  for (const value of manifest.items) {
    const row = record(value); const id = row?.spotifyArtistId;
    const identity = typeof id === 'string' ? identities.get(id) : undefined;
    if (!identity || row?.name !== identity.name || seen.has(identity.identifier) || row.sourceUrl !== `https://open.spotify.com/artist/${identity.identifier}` || !Number.isSafeInteger(row.value) || (row.value as number) < 0) throw new MonthlyListenersSnapshotError('Monthly listeners snapshot contains an invalid item.');
    seen.add(identity.identifier); values.add(row.value as number);
    const count = row.value as number;
    items.push({ name: identity.name, value: count, displayValue: `${count.toLocaleString('en-US')} monthly listeners`, imageUrl: identity.imageUrl, sourceLabel: 'Spotify monthly listeners (reviewed snapshot)', sourceYear: null });
  }
  if (values.size < 2 || new Set(items.slice(0, ctx.maxItems).map(item => item.value)).size < 2) throw new MonthlyListenersSnapshotError('Monthly listeners snapshot needs at least two distinct values.');
  return { items: items.slice(0, ctx.maxItems), collectedAt: manifest.observedAt as string };
}
