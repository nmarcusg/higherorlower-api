import { approvedMetricIdentities } from './provider-identities';
import type { ProviderItem } from './adapters';

type Fetch = (url: string, init?: { signal?: AbortSignal; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text?(): Promise<string> }>;
export interface DecapiContext { fetch: Fetch; timeoutMs: number; maxItems: number; now?: number }
export class DecapiError extends Error {}

// DecAPI's controller and underlying Twitch repository each cache for 120s.
const CACHE_ALLOWANCE_MS = 240_000;
// The first 50 approved identities are the dated TwitchMetrics top-followed
// seed. Keep DecAPI refreshes aligned to that reviewed roster segment.
const REQUEST_LIMIT = 50;

/** Offline refresh only. Requests are sequential and never retried. */
export async function buildDecapiItems(ctx: DecapiContext): Promise<{ items: ProviderItem[]; collectedAt: string }> {
  if (!Number.isInteger(ctx.maxItems) || ctx.maxItems < 2 || ctx.maxItems > 200) throw new DecapiError('DecAPI item limit is invalid.');
  const identities = approvedMetricIdentities('twitch-followers').slice(0, Math.min(ctx.maxItems, REQUEST_LIMIT));
  const items: ProviderItem[] = [];
  let oldest = Infinity;
  for (const identity of identities) {
    const started = ctx.now ?? Date.now();
    let response: Awaited<ReturnType<Fetch>>;
    try {
      response = await ctx.fetch(`https://decapi.me/twitch/followcount/${encodeURIComponent(identity.identifier)}`, { method: 'GET', headers: { Accept: 'text/plain' }, signal: AbortSignal.timeout(ctx.timeoutMs) });
    } catch { throw new DecapiError('DecAPI request transport failure.'); }
    if (!response.ok) throw new DecapiError(`DecAPI request failed with HTTP ${Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 'error'}.`);
    let body: string;
    try { if (!response.text) throw new Error(); body = (await response.text()).trim(); }
    catch { throw new DecapiError('DecAPI returned an invalid response.'); }
    if (!/^(0|[1-9][0-9]*)$/.test(body)) throw new DecapiError('DecAPI returned an unavailable or invalid follower count.');
    const value = Number(body);
    if (!Number.isSafeInteger(value)) throw new DecapiError('DecAPI returned an unavailable or invalid follower count.');
    oldest = Math.min(oldest, started - CACHE_ALLOWANCE_MS);
    items.push({ name: identity.name, value, displayValue: `${value.toLocaleString('en-US')} followers`, imageUrl: identity.imageUrl, sourceLabel: 'DecAPI Twitch followers', sourceYear: null });
  }
  return { items, collectedAt: new Date(oldest).toISOString() };
}
