import identities from './data/music-spotify-identities.json';
import roster from './data/twitch-owner-review-roster.json';
import avatars from './data/twitch-avatar-images.json';
import type { ProviderItem } from './adapters';

type Category = 'music-monthly-listeners' | 'twitch-followers';
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
export interface MetrikaContext { fetch: Fetch; timeoutMs: number; maxItems: number; metrikaApiToken?: string; now?: number }
export class MetrikaError extends Error {}
type Identity = { identifier: string; name: string; imageUrl: string | null };
const MAX_AGE = 14 * 86_400_000;
const BATCH_SIZE = 10;
const ENDPOINT = 'https://metrika.run/api/v1/resources/search';
const object = (value: unknown): Record<string, unknown> | null => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Validated, owner-approved public identities only; historical metric snapshots are never read. */
export function metrikaIdentities(category: Category): Identity[] {
  let rows: Identity[];
  if (category === 'music-monthly-listeners') {
    const approved = identities.records.filter((row) => row.approved);
    if (identities.version !== 1 || approved.length !== 236 || approved.some((row) => !row.mbid || !row.name.trim() || !row.spotifyArtistId || !/^[A-Za-z0-9]{22}$/.test(row.spotifyArtistId)) || new Set(approved.map(row => row.mbid)).size !== approved.length) throw new MetrikaError('Metrika identity catalog is invalid.');
    // The backend item contract has no field for the Commons image attribution.
    rows = approved.map(row => ({ identifier: row.spotifyArtistId!, name: row.name, imageUrl: null }));
  } else {
    const approved = roster.items.filter(row => row.status === 'ownerApproved');
    if (roster.version !== 1 || approved.length !== 196 || approved.some(row => !/^[a-z0-9_]{1,25}$/.test(row.login) || row.id !== `twitch:${row.login}` || !row.displayLabel.trim())) throw new MetrikaError('Metrika identity catalog is invalid.');
    const entries: Record<string, { login: string; profileImageUrl: string }> = avatars.entries;
    rows = approved.map(row => {
      const avatar = entries[row.login];
      let imageUrl: string | null = null;
      if (avatar?.login === row.login) {
        try { const url = new URL(avatar.profileImageUrl); if (url.protocol === 'https:' && url.hostname === 'static-cdn.jtvnw.net') imageUrl = url.href; } catch { /* optional image */ }
      }
      return { identifier: row.login, name: row.displayLabel, imageUrl };
    });
  }
  if (new Set(rows.map(row => row.identifier)).size !== rows.length || new Set(rows.map(row => row.name.toLowerCase())).size !== rows.length) throw new MetrikaError('Metrika identity catalog is invalid.');
  return rows;
}

/** Invoked only by catalog refresh. Two requests for the default 20-item pool; no automatic retries. */
export async function buildMetrikaItems(category: Category, ctx: MetrikaContext): Promise<{ items: ProviderItem[]; collectedAt: string }> {
  if (!ctx.metrikaApiToken) throw new MetrikaError('Metrika token is not configured.');
  if (!Number.isInteger(ctx.maxItems) || ctx.maxItems < 2 || ctx.maxItems > 200) throw new MetrikaError('Metrika item limit is invalid.');
  const selected = metrikaIdentities(category).slice(0, ctx.maxItems);
  const platform = category === 'music-monthly-listeners' ? 'spotify' : 'twitch';
  const metricName = platform === 'spotify' ? 'views' : 'followers';
  const semantic = platform === 'spotify' ? 'monthly listeners' : 'followers';
  const items: ProviderItem[] = [];
  let oldest = Infinity;
  for (let offset = 0; offset < selected.length; offset += BATCH_SIZE) {
    const batch = selected.slice(offset, offset + BATCH_SIZE);
    let response: Awaited<ReturnType<Fetch>>;
    try { response = await ctx.fetch(ENDPOINT, { method: 'POST', headers: { Authorization: `Bearer ${ctx.metrikaApiToken}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ resources: batch.map(row => ({ platform, type: 'account', identifier: row.identifier })) }), signal: AbortSignal.timeout(ctx.timeoutMs) }); }
    catch { throw new MetrikaError('Metrika request transport failure.'); }
    if (!response.ok) throw new MetrikaError(`Metrika request failed with HTTP ${Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 'error'}.`);
    let payload: Record<string, unknown> | null;
    try { payload = object(await response.json()); } catch { throw new MetrikaError('Metrika returned malformed JSON.'); }
    if (!Array.isArray(payload?.data) || payload.data.length !== batch.length) throw new MetrikaError('Metrika response batch is incomplete.');
    for (let i = 0; i < batch.length; i++) {
      const identity = batch[i]!; const row = object(payload.data[i]);
      const metrics = object(row?.metrics); const metric = object(metrics?.[metricName]);
      const time = typeof metric?.collected_at === 'string' ? Date.parse(metric.collected_at) : NaN;
      const now = ctx.now ?? Date.now();
      if (!row || row.platform !== platform || row.type !== 'account' || row.identifier !== identity.identifier || row.status !== 'available' || !metric || metric.status !== 'available' || metric.semantic !== semantic || !Number.isSafeInteger(metric.value) || (metric.value as number) < 0 || !Number.isFinite(time) || time > now || now - time > MAX_AGE) throw new MetrikaError('Metrika returned an unavailable, stale, or invalid metric.');
      const value = metric.value as number;
      oldest = Math.min(oldest, time);
      items.push({ name: identity.name, value, displayValue: `${value.toLocaleString('en-US')} ${semantic}`, imageUrl: identity.imageUrl, sourceLabel: `Metrika ${platform} ${semantic}`, sourceYear: null });
    }
  }
  return { items, collectedAt: new Date(oldest).toISOString() };
}
