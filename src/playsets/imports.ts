import { PrismaClient } from '@prisma/client';
import { loadDotEnv } from '../load-env';
import { loadEnv } from '../env';

/**
 * Explicit, manual provider import for the four starter playsets.
 *
 * - Fixed provider hosts only; never accepts creator-supplied URLs.
 * - Refuses to overwrite an existing non-synthetic playset without `--force`.
 * - Never runs inside answer processing.
 *
 * Usage: `npm run import:providers` (requires DATABASE_URL and TMDB_API_KEY),
 * optionally with `-- --force`.
 */

const TMDB_HOST = 'https://api.themoviedb.org';
const TMDB_IMAGE_HOST = 'https://image.tmdb.org';
const STEAMSPY_HOST = 'https://steamspy.com';
const WORLDBANK_HOST = 'https://api.worldbank.org';

const SYNTHETIC_LABEL_PATTERN = /synthetic/i;

type FetchLike = (
  url: string,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

function getFetch(): FetchLike {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate !== 'function') {
    throw new Error('Global fetch is not available. Node 18+ is required.');
  }
  return candidate as FetchLike;
}

export interface ImportedItem {
  name: string;
  value: number;
  displayValue: string;
  imageUrl: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

/**
 * A comparison value must be a finite number. NaN/Infinity (or any non-number)
 * would corrupt scoring, so they are rejected at the import/seed boundary.
 */
export function isValidItemValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export interface ImportedPlayset {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  items: ImportedItem[];
}

export type ImportAction = 'created' | 'updated' | 'skipped';

export interface ImportOutcome {
  id: string;
  action: ImportAction;
  itemCount: number;
  reason?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function formatPeople(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)} billion`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)} million`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(0)} thousand`;
  return `${value}`;
}

/** TMDB popular movies → vote average (0–10). Real provenance kept. */
export async function importMovies(apiKey: string, take = 20): Promise<ImportedPlayset> {
  const fetchFn = getFetch();
  const url = `${TMDB_HOST}/3/movie/popular?api_key=${encodeURIComponent(apiKey)}&language=en-US&page=1`;
  const response = await fetchFn(url);
  if (!response.ok) {
    throw new Error(`TMDB request failed with status ${response.status}.`);
  }
  const payload = asRecord(await response.json());
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const items: ImportedItem[] = [];
  for (const entry of results) {
    const row = asRecord(entry);
    if (!row) continue;
    const title = typeof row.title === 'string' ? row.title : typeof row.name === 'string' ? row.name : null;
    const voteAverage = typeof row.vote_average === 'number' ? row.vote_average : null;
    if (!title || voteAverage === null || voteAverage <= 0) continue;
    const posterPath = typeof row.poster_path === 'string' ? row.poster_path : null;
    const releaseDate = typeof row.release_date === 'string' ? row.release_date : null;
    items.push({
      name: title,
      value: voteAverage,
      displayValue: `${voteAverage.toFixed(1)} / 10`,
      imageUrl: posterPath ? `${TMDB_IMAGE_HOST}/t/p/w342${posterPath}` : null,
      sourceLabel: 'TMDB vote average',
      sourceYear: releaseDate ? Number(releaseDate.slice(0, 4)) || null : null,
    });
    if (items.length >= take) break;
  }
  return {
    id: 'system-movies',
    title: 'Movies',
    description: 'Audience vote averages from TMDB (0–10) for currently popular films.',
    metricName: 'TMDB vote average',
    metricUnit: '/10',
    items,
  };
}

interface SteamSpyEntry {
  name: string;
  ccu: number;
  positive: number;
  negative: number;
}

async function fetchSteamSpy(): Promise<SteamSpyEntry[]> {
  const fetchFn = getFetch();
  const response = await fetchFn(`${STEAMSPY_HOST}/api.php?request=top100in2weeks`);
  if (!response.ok) {
    throw new Error(`SteamSpy request failed with status ${response.status}.`);
  }
  const payload = asRecord(await response.json());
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

/** SteamSpy top games → concurrent users. */
export async function importGamePlayers(take = 20): Promise<ImportedPlayset> {
  const entries = (await fetchSteamSpy())
    .filter((entry) => entry.ccu > 0)
    .sort((a, b) => b.ccu - a.ccu)
    .slice(0, take);
  return {
    id: 'system-games-players',
    title: 'Video Games',
    description: 'Concurrent players from SteamSpy for the most-played games in the last two weeks.',
    metricName: 'SteamSpy concurrent players',
    metricUnit: 'players',
    items: entries.map((entry) => ({
      name: entry.name,
      value: entry.ccu,
      displayValue: `${entry.ccu.toLocaleString('en-US')} concurrent`,
      imageUrl: null,
      sourceLabel: 'SteamSpy concurrent users',
      sourceYear: null,
    })),
  };
}

/** SteamSpy top games → positive review percentage (min 50 reviews for stability). */
export async function importGameReviews(take = 20): Promise<ImportedPlayset> {
  const entries = (await fetchSteamSpy())
    .filter((entry) => entry.positive + entry.negative >= 50)
    .map((entry) => {
      const total = entry.positive + entry.negative;
      const percentage = total === 0 ? 0 : (entry.positive / total) * 100;
      return { name: entry.name, percentage: Math.round(percentage) };
    })
    .sort((a, b) => b.percentage - a.percentage)
    .slice(0, take);
  return {
    id: 'system-games-reviews',
    title: 'Game Reviews',
    description: 'Positive review percentages from SteamSpy for the most-played games.',
    metricName: 'SteamSpy positive reviews',
    metricUnit: '%',
    items: entries.map((entry) => ({
      name: entry.name,
      value: entry.percentage,
      displayValue: `${entry.percentage}% positive`,
      imageUrl: null,
      sourceLabel: 'SteamSpy positive reviews',
      sourceYear: null,
    })),
  };
}

/** World Bank population (SP.POP.TOTL) for all countries, latest requested year. */
export async function importCountries(take = 20, year = 2023): Promise<ImportedPlayset> {
  const fetchFn = getFetch();
  const url = `${WORLDBANK_HOST}/v2/country/all/indicator/SP.POP.TOTL?format=json&per_page=200&date=${year}`;
  const response = await fetchFn(url);
  if (!response.ok) {
    throw new Error(`World Bank request failed with status ${response.status}.`);
  }
  const payload = await response.json();
  const rows = Array.isArray(payload) && Array.isArray(payload[1]) ? payload[1] : [];
  const items: ImportedItem[] = [];
  for (const entry of rows) {
    const row = asRecord(entry);
    if (!row) continue;
    const country = asRecord(row.country);
    const name = country && typeof country.value === 'string' ? country.value : null;
    const value = typeof row.value === 'number' ? row.value : null;
    if (!name || value === null || value <= 0) continue;
    items.push({
      name,
      value,
      displayValue: formatPeople(value),
      imageUrl: null,
      sourceLabel: 'World Bank population (SP.POP.TOTL)',
      sourceYear: typeof row.date === 'string' ? Number(row.date) || year : year,
    });
    if (items.length >= take) break;
  }
  return {
    id: 'system-countries',
    title: 'Countries by Population',
    description: 'Total population by country from the World Bank.',
    metricName: 'Population',
    metricUnit: 'people',
    items,
  };
}

/** An existing playset is synthetic when it is empty or every item is labeled synthetic. */
export function isSyntheticPlayset(items: { sourceLabel: string }[]): boolean {
  if (items.length === 0) return true;
  return items.every((item) => SYNTHETIC_LABEL_PATTERN.test(item.sourceLabel));
}

export interface ProviderImportOptions {
  force: boolean;
  apiKey: string;
}

async function buildTargets(apiKey: string): Promise<ImportedPlayset[]> {
  return [
    await importMovies(apiKey),
    await importGamePlayers(),
    await importGameReviews(),
    await importCountries(),
  ];
}

export async function runProviderImport(
  prisma: PrismaClient,
  options: ProviderImportOptions,
): Promise<ImportOutcome[]> {
  const targets = await buildTargets(options.apiKey);
  const outcomes: ImportOutcome[] = [];

  for (const target of targets) {
    const existing = await prisma.playset.findUnique({
      where: { id: target.id },
      include: { items: { select: { sourceLabel: true } } },
    });

    if (existing && !options.force && !isSyntheticPlayset(existing.items)) {
      outcomes.push({
        id: target.id,
        action: 'skipped',
        itemCount: existing.items.length,
        reason: 'Existing non-synthetic playset is not overwritten without --force.',
      });
      continue;
    }

    if (target.items.length < 2) {
      outcomes.push({
        id: target.id,
        action: 'skipped',
        itemCount: 0,
        reason: 'Provider returned fewer than two usable items.',
      });
      continue;
    }

    if (!target.items.every((item) => isValidItemValue(item.value))) {
      outcomes.push({
        id: target.id,
        action: 'skipped',
        itemCount: target.items.length,
        reason: 'Provider returned an item without a finite numeric value.',
      });
      continue;
    }

    await prisma.$transaction([
      prisma.playset.upsert({
        where: { id: target.id },
        create: {
          id: target.id,
          creatorId: null,
          title: target.title,
          description: target.description,
          metricName: target.metricName,
          metricUnit: target.metricUnit,
          visibility: 'PUBLIC',
          status: 'PUBLISHED',
          revision: 1,
        },
        update: {
          title: target.title,
          description: target.description,
          metricName: target.metricName,
          metricUnit: target.metricUnit,
          status: 'PUBLISHED',
        },
      }),
      prisma.playsetItem.deleteMany({ where: { playsetId: target.id } }),
      prisma.playsetItem.createMany({
        data: target.items.map((item, index) => ({
          playsetId: target.id,
          name: item.name,
          value: item.value,
          displayValue: item.displayValue,
          imageUrl: item.imageUrl,
          sourceLabel: item.sourceLabel,
          sourceYear: item.sourceYear,
          sortOrder: index,
        })),
      }),
    ]);

    outcomes.push({
      id: target.id,
      action: existing ? 'updated' : 'created',
      itemCount: target.items.length,
    });
  }

  return outcomes;
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  loadDotEnv();
  const env = loadEnv();
  if (!env.tmdbApiKey) {
    throw new Error('TMDB_API_KEY is required for a live provider import.');
  }

  const prisma = new PrismaClient();
  try {
    const outcomes = await runProviderImport(prisma, { force, apiKey: env.tmdbApiKey });
    for (const outcome of outcomes) {
      const suffix = outcome.reason ? ` (${outcome.reason})` : '';
      process.stdout.write(`${outcome.action}: ${outcome.id} [${outcome.itemCount} items]${suffix}\n`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

const isDirectRun =
  typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;

if (isDirectRun) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : 'Unknown import error.';
    process.stderr.write(`Provider import failed: ${message}\n`);
    process.exit(1);
  });
}
