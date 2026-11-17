import { categoryDefinition } from './definitions';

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
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface ProviderContext {
  fetch: FetchLike;
  timeoutMs: number;
  maxItems: number;
  tmdbApiKey?: string;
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

async function readJson(ctx: ProviderContext, url: string): Promise<unknown> {
  const cached = ctx.cache.get(url);
  if (cached) return cached;

  const pending = (async () => {
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await ctx.fetch(url, { signal: AbortSignal.timeout(ctx.timeoutMs) });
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

async function tmdbPopular(ctx: ProviderContext): Promise<Record<string, unknown>[]> {
  if (!ctx.tmdbApiKey) throw new ProviderError('TMDB_API_KEY is not configured.');
  const url = `${TMDB_HOST}/3/movie/popular?api_key=${encodeURIComponent(ctx.tmdbApiKey)}&language=en-US&page=1`;
  const payload = asRecord(await readJson(ctx, url));
  const results = Array.isArray(payload?.results) ? payload.results : [];
  return results
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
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
  for (const row of await tmdbPopular(ctx)) {
    const name = typeof row.title === 'string' ? row.title : null;
    const vote = typeof row.vote_average === 'number' ? row.vote_average : null;
    if (!name || vote === null || vote <= 0) continue;
    const date = releaseDate(row.release_date);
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
  for (const row of await tmdbPopular(ctx)) {
    const name = typeof row.title === 'string' ? row.title : null;
    const date = releaseDate(row.release_date);
    const days = date ? epochDays(date) : null;
    if (!name || !date || days === null) continue;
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
  const candidates = (await tmdbPopular(ctx)).slice(0, Math.max(ctx.maxItems, 20));
  for (const candidate of candidates) {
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
    const name = typeof row.name === 'string' ? row.name : null;
    const ccu = typeof row.ccu === 'number' ? row.ccu : null;
    const positive = typeof row.positive === 'number' ? row.positive : 0;
    const negative = typeof row.negative === 'number' ? row.negative : 0;
    if (!name || ccu === null) continue;
    entries.push({ name, ccu, positive, negative });
  }
  return entries;
}

async function buildGameRating(ctx: ProviderContext): Promise<ProviderDataset> {
  const entries = (await steamSpyEntries(ctx))
    .filter((entry) => entry.positive + entry.negative >= 50)
    .map((entry) => {
      const total = entry.positive + entry.negative;
      const percentage = total === 0 ? 0 : (entry.positive / total) * 100;
      return { name: entry.name, value: Math.round(percentage) };
    })
    .sort((a, b) => b.value - a.value)
    .slice(0, ctx.maxItems);

  return datasetFor(
    'game-rating',
    entries.map((entry) => ({
      name: entry.name,
      value: entry.value,
      displayValue: `${entry.value}% positive`,
      imageUrl: null,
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
      displayValue: `${entry.ccu.toLocaleString('en-US')} concurrent`,
      imageUrl: null,
      sourceLabel: 'SteamSpy concurrent users',
      sourceYear: null,
    })),
  );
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
    default:
      throw new ProviderError('No provider adapter is implemented for this category.');
  }
}
