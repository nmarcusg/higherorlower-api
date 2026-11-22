import { approvedMetricIdentities } from './provider-identities';
import type { ProviderItem, FetchLike } from './adapters';

export class MetrikaError extends Error {}

export interface MetrikaContext {
  fetch: FetchLike;
  timeoutMs: number;
  maxItems: number;
  metrikaApiToken?: string;
  now?: number;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_AGE = 14 * 86_400_000;
const BATCH_SIZE = 10;
const BATCH_SPACING_MS = 650;
const ENDPOINT = 'https://metrika.run/api/v1/resources/search';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/** Offline catalog refresh only: at most ceil(maxItems/10) batched requests. */
export async function buildMetrikaItems(
  ctx: MetrikaContext,
): Promise<{ items: ProviderItem[]; collectedAt: string }> {
  if (!ctx.metrikaApiToken) throw new MetrikaError('Metrika token is not configured.');
  if (!Number.isInteger(ctx.maxItems) || ctx.maxItems < 2 || ctx.maxItems > 200) {
    throw new MetrikaError('Metrika item limit is invalid.');
  }

  const selected = approvedMetricIdentities('music-monthly-listeners').slice(0, ctx.maxItems);
  const items: ProviderItem[] = [];
  let oldest = Infinity;
  for (let offset = 0; offset < selected.length; offset += BATCH_SIZE) {
    if (offset > 0) await (ctx.sleep ?? sleep)(BATCH_SPACING_MS);
    const batch = selected.slice(offset, offset + BATCH_SIZE);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await ctx.fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.metrikaApiToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ resources: batch.map((row) => ({
          platform: 'spotify', type: 'account', identifier: row.identifier,
        })) }),
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });
    } catch {
      throw new MetrikaError('Metrika request transport failure.');
    }
    if (!response.ok) {
      throw new MetrikaError(`Metrika request failed with HTTP ${Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 'error'}.`);
    }
    let payload: Record<string, unknown> | null;
    try { payload = object(await response.json()); }
    catch { throw new MetrikaError('Metrika returned malformed JSON.'); }
    if (!Array.isArray(payload?.data) || payload.data.length !== batch.length) {
      throw new MetrikaError('Metrika response batch is incomplete.');
    }
    for (let i = 0; i < batch.length; i += 1) {
      const identity = batch[i]!;
      const row = object(payload.data[i]);
      const metrics = object(row?.metrics);
      const metric = object(metrics?.views);
      const time = typeof metric?.collected_at === 'string' ? Date.parse(metric.collected_at) : NaN;
      const now = ctx.now ?? Date.now();
      if (!row || row.platform !== 'spotify' || row.type !== 'account' ||
        row.identifier !== identity.identifier || row.status !== 'available' ||
        !metric || metric.status !== 'available' || metric.semantic !== 'monthly listeners' ||
        !Number.isSafeInteger(metric.value) || (metric.value as number) < 0 ||
        !Number.isFinite(time) || time > now || now - time > MAX_AGE) {
        throw new MetrikaError('Metrika returned an unavailable, stale, or invalid metric.');
      }
      const value = metric.value as number;
      oldest = Math.min(oldest, time);
      items.push({
        name: identity.name,
        value,
        displayValue: `${value.toLocaleString('en-US')} monthly listeners`,
        imageUrl: identity.imageUrl,
        sourceLabel: 'Metrika spotify monthly listeners',
        sourceYear: null,
      });
    }
  }
  return { items, collectedAt: new Date(oldest).toISOString() };
}
