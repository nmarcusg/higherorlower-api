import youtubeCatalog from './data/youtube-channel-catalog.json';
import albumCounts from './data/artist-album-counts.snapshot.json';
import albumDates from './data/album-release-date.snapshot.json';
import { buildMetrikaItems } from './metrika';
import { buildMonthlyListenersSnapshotItems } from './monthly-listeners-snapshot';
import { buildDecapiItems } from './decapi';
import { categoryDefinition } from './definitions';
import { approvedMetricIdentities } from './provider-identities';
import { normalizeItemName } from '../playsets/validation';

/**
 * Provider adapters for catalog refresh.
 *
 * Fixed provider hosts only. Never accept a creator-supplied URL. Errors are
 * deliberately safe: they never include URLs (TMDB URLs contain the API key) or
 * response bodies.
 */

export interface ProviderItem {
  name: string;
  value: number;
  displayValue: string;
  imageUrl: string | null;
  attribution?: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

export interface ProviderDataset {
  categoryId: string;
  playsetId: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  items: ProviderItem[];
  collectedAt?: string;
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text?(): Promise<string> }>;

export interface ProviderContext {
  fetch: FetchLike;
  timeoutMs: number;
  maxItems: number;
  tmdbApiKey?: string;
  youtubeApiKey?: string;
  twitchClientId?: string;
  twitchClientSecret?: string;
  monthlyListenersSnapshotPath?: string;
  metrikaApiToken?: string;
  now?: number;
  /** Per-refresh cache so multiple categories can share one provider response. */
  cache: Map<string, Promise<unknown>>;
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

const TMDB_HOST = 'https://api.themoviedb.org';
const TMDB_IMAGE_HOST = 'https://image.tmdb.org';
const STEAMSPY_HOST = 'https://steamspy.com';

/** Fetch current Twitch avatar URLs for the approved roster in one Helix call. */
async function twitchAvatarUrls(ctx: ProviderContext, logins: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!ctx.twitchClientId || !ctx.twitchClientSecret || logins.length === 0) return result;
  try {
    const tokenParams = new URLSearchParams({
      client_id: ctx.twitchClientId,
      client_secret: ctx.twitchClientSecret,
      grant_type: 'client_credentials',
    });
    const token = asRecord(await readJson(ctx, `https://id.twitch.tv/oauth2/token?${tokenParams}`, { method: 'POST' }));
    if (typeof token?.access_token !== 'string') return result;
    const params = new URLSearchParams();
    for (const login of logins) params.append('login', login);
    const body = asRecord(await readJson(ctx, `https://api.twitch.tv/helix/users?${params}`, {
      headers: { 'Client-Id': ctx.twitchClientId, Authorization: `Bearer ${token.access_token}` },
    }));
    if (!Array.isArray(body?.data)) return result;
    for (const raw of body.data) {
      const user = asRecord(raw);
      if (typeof user?.login !== 'string' || typeof user.profile_image_url !== 'string') continue;
      try {
        const url = new URL(user.profile_image_url);
        if (url.protocol === 'https:' && url.hostname === 'static-cdn.jtvnw.net') {
          result.set(user.login.toLowerCase(), url.href);
        }
      } catch { /* ignore malformed optional image */ }
    }
  } catch {
    // Images are optional. A Helix image outage must not fail metric refresh.
  }
  return result;
}
const STEAM_CDN_HOST = 'https://cdn.akamai.steamstatic.com/steam/apps';

/** Stable Steam store header image, derived only from SteamSpy's numeric app ID. */
function steamHeaderUrl(appId: number): string {
  return `${STEAM_CDN_HOST}/${appId}/header.jpg`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

async function readJson(ctx: ProviderContext, url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<unknown> {
  const cached = ctx.cache.get(url);
  if (cached) return cached;

  const pending = (async () => {
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(ctx.timeoutMs) });
    } catch {
      throw new ProviderError('Provider request failed.');
    }
    if (!response.ok) {
      throw new ProviderError(`Provider request failed with status ${response.status}.`);
    }
    try {
      return await response.json();
    } catch {
      throw new ProviderError('Provider returned an invalid response.');
    }
  })();

  ctx.cache.set(url, pending);
  return pending;
}

function releaseDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function yearOf(date: string | null): number | null {
  if (!date) return null;
  const year = Number(date.slice(0, 4));
  return Number.isInteger(year) && year > 0 && year <= 9999 ? year : null;
}

/** Convert a YYYY-MM-DD date to whole UTC days since 1970-01-01. */
export function epochDays(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  if (Number.isNaN(ms)) return null;
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(ms / 86_400_000);
}

export function formatUsd(value: number): string {
  if (value >= 1e9) return `$${(value / 1e9).toFixed(2)} billion`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(1)} million`;
  if (value >= 1e3) return `$${Math.round(value / 1e3)} thousand`;
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function posterUrl(path: unknown): string | null {
  return typeof path === 'string' && path.length > 0
    ? `${TMDB_IMAGE_HOST}/t/p/w342${path}`
    : null;
}

function datasetFor(categoryId: string, items: ProviderItem[]): ProviderDataset {
  const definition = categoryDefinition(categoryId);
  if (!definition || !definition.playsetId) {
    throw new ProviderError('Category has no linked system playset.');
  }
  return {
    categoryId,
    playsetId: definition.playsetId,
    title: definition.title,
    description: definition.description,
    metricName: definition.metricName,
    metricUnit: definition.metricUnit,
    items,
  };
}

async function* tmdbPopular(ctx: ProviderContext): AsyncGenerator<Record<string, unknown>> {
  if (!ctx.tmdbApiKey) throw new ProviderError('TMDB_API_KEY is not configured.');
  // Allow backfill for invalid and duplicate entries while bounding provider traffic.
  const maxPages = Math.min(20, Math.max(2, Math.ceil(ctx.maxItems / 20) * 2));
  const seen = new Set<number>();
  for (let page = 1; page <= maxPages; page++) {
    const url = `${TMDB_HOST}/3/movie/popular?api_key=${encodeURIComponent(ctx.tmdbApiKey)}&language=en-US&page=${page}`;
    const payload = asRecord(await readJson(ctx, url));
    const results = Array.isArray(payload?.results) ? payload.results : [];
    if (!results.length) break;
    let newIds = 0;
    for (const value of results) {
      const row = asRecord(value);
      if (!row || typeof row.id !== 'number' || seen.has(row.id)) continue;
      seen.add(row.id);
      newIds++;
      yield row;
    }
    if (!newIds || (typeof payload?.total_pages === 'number' && page >= payload.total_pages)) break;
  }
}

async function tmdbDetails(
  ctx: ProviderContext,
  id: number,
): Promise<Record<string, unknown> | null> {
  if (!ctx.tmdbApiKey) throw new ProviderError('TMDB_API_KEY is not configured.');
  const url = `${TMDB_HOST}/3/movie/${id}?api_key=${encodeURIComponent(ctx.tmdbApiKey)}&language=en-US`;
  return asRecord(await readJson(ctx, url));
}

async function buildMovieRating(ctx: ProviderContext): Promise<ProviderDataset> {
  const items: ProviderItem[] = [];
  const seenNames = new Set<string>();
  for await (const row of tmdbPopular(ctx)) {
    const name = typeof row.title === 'string' ? row.title : null;
    const vote = typeof row.vote_average === 'number' ? row.vote_average : null;
    if (!name || vote === null || vote <= 0) continue;
    const date = releaseDate(row.release_date);
    const key = `${normalizeItemName(name).toLowerCase()}|${yearOf(date) ?? ''}`;
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    items.push({
      name,
      value: vote,
      displayValue: `${vote.toFixed(1)} / 10`,
      imageUrl: posterUrl(row.poster_path),
      sourceLabel: 'TMDB vote average',
      sourceYear: yearOf(date),
    });
    if (items.length >= ctx.maxItems) break;
  }
  return datasetFor('movie-rating', items);
}

async function buildMovieReleaseDate(ctx: ProviderContext): Promise<ProviderDataset> {
  const items: ProviderItem[] = [];
  const seenNames = new Set<string>();
  for await (const row of tmdbPopular(ctx)) {
    const name = typeof row.title === 'string' ? row.title : null;
    const date = releaseDate(row.release_date);
    const days = date ? epochDays(date) : null;
    if (!name || !date || days === null) continue;
    const key = `${normalizeItemName(name).toLowerCase()}|${yearOf(date) ?? ''}`;
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    items.push({
      name,
      value: days,
      displayValue: date,
      imageUrl: posterUrl(row.poster_path),
      sourceLabel: 'TMDB release date',
      sourceYear: yearOf(date),
    });
    if (items.length >= ctx.maxItems) break;
  }
  return datasetFor('movie-release-date', items);
}

async function buildMovieRevenue(ctx: ProviderContext): Promise<ProviderDataset> {
  const items: ProviderItem[] = [];
  const seenNames = new Set<string>();
  for await (const candidate of tmdbPopular(ctx)) {
    const id = typeof candidate.id === 'number' ? candidate.id : null;
    if (id === null) continue;
    const details = await tmdbDetails(ctx, id);
    if (!details) continue;
    const name =
      typeof details.title === 'string'
        ? details.title
        : typeof candidate.title === 'string'
          ? candidate.title
          : null;
    const revenue = typeof details.revenue === 'number' ? details.revenue : 0;
    if (!name || revenue <= 0) continue;
    const date = releaseDate(details.release_date);
    const key = `${normalizeItemName(name).toLowerCase()}|${yearOf(date) ?? ''}`;
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    items.push({
      name,
      value: revenue,
      displayValue: formatUsd(revenue),
      imageUrl: posterUrl(details.poster_path) ?? posterUrl(candidate.poster_path),
      sourceLabel: 'TMDB worldwide gross revenue',
      sourceYear: yearOf(date),
    });
    if (items.length >= ctx.maxItems) break;
  }
  return datasetFor('movie-gross-revenue', items);
}

interface SteamSpyEntry {
  appId: number;
  name: string;
  ccu: number;
  positive: number;
  negative: number;
}

async function steamSpyEntries(ctx: ProviderContext): Promise<SteamSpyEntry[]> {
  const payload = asRecord(
    await readJson(ctx, `${STEAMSPY_HOST}/api.php?request=top100in2weeks`),
  );
  if (!payload) return [];
  const entries: SteamSpyEntry[] = [];
  for (const value of Object.values(payload)) {
    const row = asRecord(value);
    if (!row) continue;
    const appId = typeof row.appid === 'number' && Number.isSafeInteger(row.appid) && row.appid > 0
      ? row.appid
      : null;
    const name = typeof row.name === 'string' ? row.name : null;
    const ccu = typeof row.ccu === 'number' ? row.ccu : null;
    const positive = typeof row.positive === 'number' ? row.positive : 0;
    const negative = typeof row.negative === 'number' ? row.negative : 0;
    if (!name || appId === null || ccu === null) continue;
    entries.push({ appId, name, ccu, positive, negative });
  }
  return entries;
}

async function buildGameRating(ctx: ProviderContext): Promise<ProviderDataset> {
  const entries = (await steamSpyEntries(ctx))
    .filter((entry) => entry.positive + entry.negative >= 50)
    .map((entry) => {
      const total = entry.positive + entry.negative;
      const percentage = total === 0 ? 0 : (entry.positive / total) * 100;
      return { appId: entry.appId, name: entry.name, value: Math.round(percentage) };
    })
    .slice(0, ctx.maxItems);

  return datasetFor(
    'game-rating',
    entries.map((entry) => ({
      name: entry.name,
      value: entry.value,
      displayValue: `${entry.value}% positive`,
      imageUrl: steamHeaderUrl(entry.appId),
      sourceLabel: 'SteamSpy positive reviews',
      sourceYear: null,
    })),
  );
}

async function buildGamePlayerCount(ctx: ProviderContext): Promise<ProviderDataset> {
  const entries = (await steamSpyEntries(ctx))
    .filter((entry) => entry.ccu > 0)
    .sort((a, b) => b.ccu - a.ccu)
    .slice(0, ctx.maxItems);

  return datasetFor(
    'game-player-count',
    entries.map((entry) => ({
      name: entry.name,
      value: entry.ccu,
      displayValue: `${entry.ccu.toLocaleString('en-US')} previous-day peak`,
      imageUrl: steamHeaderUrl(entry.appId),
      sourceLabel: 'SteamSpy previous-day peak concurrent users',
      sourceYear: null,
    })),
  );
}

async function buildIgdb(ctx: ProviderContext): Promise<ProviderDataset> {
  if (!ctx.twitchClientId || !ctx.twitchClientSecret) throw new ProviderError('IGDB credentials are not configured.');
  const tokenParams = new URLSearchParams({ client_id: ctx.twitchClientId, client_secret: ctx.twitchClientSecret, grant_type: 'client_credentials' });
  const token = asRecord(await readJson(ctx, `https://id.twitch.tv/oauth2/token?${tokenParams}`, { method: 'POST' }));
  if (typeof token?.access_token !== 'string') throw new ProviderError('Provider returned an invalid response.');
  const payload = await readJson(ctx, 'https://api.igdb.com/v4/games', {
    method: 'POST', headers: { 'Client-ID': ctx.twitchClientId, Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'text/plain' },
    body: 'fields name,first_release_date,cover.url; where cover != null & first_release_date != null; sort total_rating_count desc; limit 200;',
  });
  const items: ProviderItem[] = [];
  for (const value of Array.isArray(payload) ? payload : []) {
    const row = asRecord(value);
    if (!row || typeof row.name !== 'string' || typeof row.first_release_date !== 'number' || !Number.isFinite(row.first_release_date)) continue;
    const dateObj = new Date(row.first_release_date * 1000);
    if (!Number.isFinite(dateObj.getTime())) continue;
    const date = dateObj.toISOString().slice(0, 10);
    const days = epochDays(date);
    if (days === null) continue;
    const cover = asRecord(row.cover);
    const image = typeof cover?.url === 'string' && /^\/\/images\.igdb\.com\//.test(cover.url) ? `https:${cover.url}`.replace(/\/t_[a-z_]+\//, '/t_cover_big/') : null;
    items.push({ name: row.name, value: days, displayValue: date, imageUrl: image, sourceLabel: 'IGDB first release date', sourceYear: yearOf(date) });
    if (items.length >= ctx.maxItems) break;
  }
  return datasetFor('game-release-date', items);
}

async function buildYoutube(ctx: ProviderContext): Promise<ProviderDataset> {
  if (!ctx.youtubeApiKey) throw new ProviderError('YOUTUBE_API_KEY is not configured.');
  const ids = youtubeCatalog.items.map((item) => item.channelId);
  const candidates: Array<ProviderItem & { order: number }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const params = new URLSearchParams({ part: 'snippet,statistics', id: batch.join(','), key: ctx.youtubeApiKey });
    const payload = asRecord(await readJson(ctx, `https://www.googleapis.com/youtube/v3/channels?${params}`));
    for (const value of Array.isArray(payload?.items) ? payload.items : []) {
      const row = asRecord(value), snippet = asRecord(row?.snippet), stats = asRecord(row?.statistics);
      if (typeof row?.id !== 'string' || !batch.includes(row.id) || seen.has(row.id) || typeof snippet?.title !== 'string' || stats?.hiddenSubscriberCount === true || typeof stats?.subscriberCount !== 'string' || !/^\d+$/.test(stats.subscriberCount)) continue;
      const count = Number(stats.subscriberCount);
      if (!Number.isSafeInteger(count) || count <= 0) continue;
      const thumbnails = asRecord(snippet.thumbnails), thumbnail = asRecord(thumbnails?.high) ?? asRecord(thumbnails?.medium) ?? asRecord(thumbnails?.default);
      const image = typeof thumbnail?.url === 'string' && /^https:\/\//.test(thumbnail.url) ? thumbnail.url : null;
      seen.add(row.id);
      candidates.push({ name: snippet.title, value: count, displayValue: `${count.toLocaleString('en-US')} subscribers`, imageUrl: image, sourceLabel: 'YouTube subscriber count', sourceYear: null, order: i + batch.indexOf(row.id) });
    }
  }
  // The local 263-ID list is search-discovered, not a global ranking. Select
  // the most-subscribed valid channels within that bounded roster, with the
  // roster order preserving deterministic ties.
  candidates.sort((a, b) => b.value - a.value || a.order - b.order);
  const items: ProviderItem[] = [];
  const seenNames = new Set<string>();
  for (const item of candidates) {
    const key = normalizeItemName(item.name).toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    const { order: _order, ...providerItem } = item;
    items.push(providerItem);
    if (items.length >= ctx.maxItems) break;
  }
  return datasetFor('youtube-subscribers', items);
}

function buildMusicSnapshot(categoryId: 'music-album-count' | 'music-album-release-date', ctx: ProviderContext): ProviderDataset {
  const snapshot = categoryId === 'music-album-count' ? albumCounts : albumDates;
  const items: ProviderItem[] = [];
  for (const row of snapshot.items) {
    const date = categoryId === 'music-album-release-date' ? releaseDate(row.displayValue) : null;
    const value = categoryId === 'music-album-release-date' ? (date ? epochDays(date) : null) : row.value;
    if (!row.name || value === null || !Number.isFinite(value)) continue;
    const attribution = categoryId === 'music-album-count'
      ? (row as typeof row & { attribution?: string | null }).attribution?.trim() || null
      : null;
    // Only emit Commons imagery whose reviewed record also has displayable
    // credit. The remaining metric rows stay playable with the card fallback.
    const imageUrl = categoryId === 'music-album-count' && !attribution
      ? null
      : row.imageUrl || null;
    items.push({ name: row.name, value, displayValue: row.displayValue, imageUrl, attribution, sourceLabel: `MusicBrainz snapshot ${snapshot.generatedAt.slice(0, 10)}`, sourceYear: yearOf(date) });
    if (items.length >= ctx.maxItems) break;
  }
  return { ...datasetFor(categoryId, items), collectedAt: snapshot.generatedAt };
}

/** Build one provider dataset. Throws ProviderError for unsupported/failed categories. */
export async function buildProviderDataset(
  categoryId: string,
  ctx: ProviderContext,
): Promise<ProviderDataset> {
  switch (categoryId) {
    case 'movie-rating':
      return buildMovieRating(ctx);
    case 'movie-release-date':
      return buildMovieReleaseDate(ctx);
    case 'movie-gross-revenue':
      return buildMovieRevenue(ctx);
    case 'game-rating':
      return buildGameRating(ctx);
    case 'game-player-count':
      return buildGamePlayerCount(ctx);
    case 'game-release-date': return buildIgdb(ctx);
    case 'youtube-subscribers': return buildYoutube(ctx);
    case 'music-album-count':
    case 'music-album-release-date': return buildMusicSnapshot(categoryId, ctx);
    case 'twitch-followers': {
      const result = await buildDecapiItems(ctx);
      const approved = approvedMetricIdentities('twitch-followers');
      const loginByName = new Map(approved.map((identity) => [identity.name, identity.identifier]));
      const logins = result.items.map((item) => loginByName.get(item.name)).filter((login): login is string => Boolean(login));
      const liveImages = await twitchAvatarUrls(ctx, logins);
      const imageByName = new Map(approved.map((identity) => [identity.name, identity.imageUrl]));
      const items = result.items.map((item) => ({
        ...item,
        imageUrl: liveImages.get(loginByName.get(item.name)?.toLowerCase() ?? '') ?? imageByName.get(item.name) ?? null,
      }));
      return { ...datasetFor(categoryId, items), collectedAt: result.collectedAt };
    }
    case 'music-monthly-listeners': {
      if (!ctx.metrikaApiToken && ctx.monthlyListenersSnapshotPath) {
        const snapshot = await buildMonthlyListenersSnapshotItems({
          snapshotPath: ctx.monthlyListenersSnapshotPath,
          now: ctx.now,
          maxItems: ctx.maxItems,
        });
        return { ...datasetFor(categoryId, snapshot.items), collectedAt: snapshot.collectedAt };
      }
      const result = await buildMetrikaItems({ fetch: ctx.fetch, timeoutMs: ctx.timeoutMs, maxItems: ctx.maxItems, metrikaApiToken: ctx.metrikaApiToken, now: ctx.now });
      return { ...datasetFor(categoryId, result.items), collectedAt: result.collectedAt };
    }
    default:
      throw new ProviderError('No provider adapter is implemented for this category.');
  }
}
