import type { CategoryDomain, CategoryValueKind } from '@prisma/client';
import type { Env } from '../env';

/**
 * The 11 backend-owned category definitions.
 *
 * These are the source of truth for stable IDs and provider mappings. Provider
 * refresh status/freshness lives in the `categories` table and is deliberately
 * not duplicated here.
 */
export type CategoryAdapter = 'tmdb' | 'steamspy' | 'igdb' | 'youtube' | 'musicbrainz-snapshot' | 'reviewed-snapshot' | 'decapi' | 'metrika' | null;

export type CategoryProviderKey =
  | 'TMDB'
  | 'STEAMSPY'
  | 'RAWG'
  | 'IGDB'
  | 'MUSICBRAINZ'
  | 'DECAPI'
  | 'METRIKA'
  | 'YOUTUBE'
  | 'TWITCH'
  | 'SPOTIFY'
  | 'NONE';

export interface CategoryDefinition {
  id: string;
  title: string;
  description: string;
  domain: CategoryDomain;
  valueKind: CategoryValueKind;
  metricName: string;
  metricUnit: string;
  providerKey: CategoryProviderKey;
  providerMetric: string;
  providerUrl: string | null;
  provenanceLabel: string;
  playsetId: string | null;
  adapter: CategoryAdapter;
  sortOrder: number;
  /** Only for a category that has no supported public provider in this pass. */
  unsupportedReason?: string;
}

export const CATEGORY_DEFINITIONS: readonly CategoryDefinition[] = Object.freeze([
  {
    id: 'movie-rating',
    title: 'Movie Rating',
    description: 'Audience vote averages for currently popular films.',
    domain: 'MOVIE_SERIES',
    valueKind: 'RATING',
    metricName: 'TMDB vote average',
    metricUnit: '/10',
    providerKey: 'TMDB',
    providerMetric: 'vote_average',
    providerUrl: 'https://www.themoviedb.org/',
    provenanceLabel: 'TMDB popular titles',
    playsetId: 'system-movies',
    adapter: 'tmdb',
    sortOrder: 10,
  },
  {
    id: 'movie-release-date',
    title: 'Movie Release Date',
    description: 'Original release dates for currently popular films.',
    domain: 'MOVIE_SERIES',
    valueKind: 'CHRONOLOGY',
    metricName: 'Release date',
    metricUnit: 'date',
    providerKey: 'TMDB',
    providerMetric: 'release_date',
    providerUrl: 'https://www.themoviedb.org/',
    provenanceLabel: 'TMDB popular titles',
    playsetId: 'system-movies-release-date',
    adapter: 'tmdb',
    sortOrder: 20,
  },
  {
    id: 'movie-gross-revenue',
    title: 'Movie Gross Revenue',
    description: 'Worldwide box-office revenue for currently popular films.',
    domain: 'MOVIE_SERIES',
    valueKind: 'CURRENCY',
    metricName: 'Worldwide gross revenue',
    metricUnit: 'USD',
    providerKey: 'TMDB',
    providerMetric: 'revenue',
    providerUrl: 'https://www.themoviedb.org/',
    provenanceLabel: 'TMDB movie details',
    playsetId: 'system-movies-revenue',
    adapter: 'tmdb',
    sortOrder: 30,
  },
  {
    id: 'game-rating',
    title: 'Game Rating',
    description: 'Positive review percentages for the most-played Steam games.',
    domain: 'GAMING',
    valueKind: 'RATING',
    metricName: 'Positive review percentage',
    metricUnit: '%',
    providerKey: 'STEAMSPY',
    providerMetric: 'positive_reviews',
    providerUrl: 'https://steamspy.com/',
    provenanceLabel: 'SteamSpy positive reviews',
    playsetId: 'system-games-reviews',
    adapter: 'steamspy',
    sortOrder: 40,
  },
  {
    id: 'game-player-count',
    title: 'Game Player Count',
    description: 'Previous-day peak concurrent players for the most-played Steam games.',
    domain: 'GAMING',
    valueKind: 'COUNT',
    metricName: 'Previous-day peak concurrent players',
    metricUnit: 'players',
    providerKey: 'STEAMSPY',
    providerMetric: 'ccu',
    providerUrl: 'https://steamspy.com/',
    provenanceLabel: 'SteamSpy previous-day peak concurrent users',
    playsetId: 'system-games-players',
    adapter: 'steamspy',
    sortOrder: 50,
  },
  {
    id: 'game-release-date',
    title: 'Game Release Date',
    description: 'Original release dates for popular video games.',
    domain: 'GAMING',
    valueKind: 'CHRONOLOGY',
    metricName: 'Release date',
    metricUnit: 'date',
    providerKey: 'IGDB',
    providerMetric: 'first_release_date',
    providerUrl: 'https://api-docs.igdb.com/',
    provenanceLabel: 'IGDB game details',
    playsetId: 'system-games-release-date',
    adapter: 'igdb',
    sortOrder: 60,
  },
  {
    id: 'youtube-subscribers',
    title: 'YouTube Subscribers',
    description: 'Subscriber counts for popular YouTube channels.',
    domain: 'SOCIAL_MEDIA',
    valueKind: 'COUNT',
    metricName: 'Subscriber count',
    metricUnit: 'subscribers',
    providerKey: 'YOUTUBE',
    providerMetric: 'statistics.subscriberCount',
    providerUrl: 'https://developers.google.com/youtube/',
    provenanceLabel: 'YouTube Data API',
    playsetId: 'system-youtube-subscribers',
    adapter: 'youtube',
    sortOrder: 70,
  },
  {
    id: 'twitch-followers',
    title: 'Twitch Followers',
    description: 'Follower counts for popular Twitch channels.',
    domain: 'SOCIAL_MEDIA',
    valueKind: 'COUNT',
    metricName: 'Follower count',
    metricUnit: 'followers',
    providerKey: 'DECAPI',
    providerMetric: 'Twitch followers',
    providerUrl: 'https://docs.decapi.me/twitch',
    provenanceLabel: 'DecAPI Twitch followers',
    playsetId: 'system-twitch-followers',
    adapter: 'decapi',
    sortOrder: 80,
  },
  {
    id: 'music-album-count',
    title: 'Music Album Count',
    description: 'Number of albums released by popular artists.',
    domain: 'MUSIC',
    valueKind: 'COUNT',
    metricName: 'Album count',
    metricUnit: 'albums',
    providerKey: 'MUSICBRAINZ',
    providerMetric: 'primary-type Album release-group count',
    providerUrl: 'https://musicbrainz.org/doc/MusicBrainz_API',
    provenanceLabel: 'MusicBrainz snapshot (2026-10-14)',
    playsetId: 'system-music-albums',
    adapter: 'musicbrainz-snapshot',
    sortOrder: 90,
  },
  {
    id: 'music-monthly-listeners',
    title: 'Music Monthly Listeners',
    description: 'Monthly listener counts for popular artists.',
    domain: 'MUSIC',
    valueKind: 'COUNT',
    metricName: 'Monthly listeners',
    metricUnit: 'listeners',
    providerKey: 'METRIKA',
    providerMetric: 'Spotify monthly listeners',
    providerUrl: 'https://metrika.run/',
    provenanceLabel: 'Metrika Spotify monthly listeners',
    playsetId: 'system-music-monthly-listeners',
    adapter: 'metrika',
    sortOrder: 100,
  },
  {
    id: 'music-album-release-date',
    title: 'Music Album Release Date',
    description: 'Release dates for albums by popular artists.',
    domain: 'MUSIC',
    valueKind: 'CHRONOLOGY',
    metricName: 'Album release date',
    metricUnit: 'date',
    providerKey: 'MUSICBRAINZ',
    providerMetric: 'release-group first-release-date',
    providerUrl: 'https://musicbrainz.org/doc/MusicBrainz_API',
    provenanceLabel: 'MusicBrainz snapshot (2026-10-15)',
    playsetId: 'system-music-release-dates',
    adapter: 'musicbrainz-snapshot',
    sortOrder: 110,
  },
] as const);

const BY_ID = new Map(CATEGORY_DEFINITIONS.map((definition) => [definition.id, definition]));

export function categoryDefinition(id: string): CategoryDefinition | undefined {
  return BY_ID.get(id);
}

/** Whether the provider can be called with this environment, independently of adapter support. */
export function isProviderConfigured(definition: CategoryDefinition, env: Env): boolean {
  if (definition.adapter === 'reviewed-snapshot') return Boolean(env.monthlyListenersSnapshotPath);
  if (definition.adapter === 'metrika') return Boolean(env.providerKeys.metrikaApiToken || env.monthlyListenersSnapshotPath);
  switch (definition.providerKey) {
    case 'TMDB':
      return Boolean(env.tmdbApiKey);
    case 'STEAMSPY':
    case 'MUSICBRAINZ':
    case 'DECAPI':
      return true;
    case 'METRIKA':
      return Boolean(env.providerKeys.metrikaApiToken);
    case 'IGDB':
      return Boolean(env.providerKeys.twitchClientId && env.providerKeys.twitchClientSecret);
    case 'RAWG':
      return Boolean(env.providerKeys.rawg);
    case 'YOUTUBE':
      return Boolean(env.providerKeys.youtube);
    case 'TWITCH':
      return Boolean(env.providerKeys.twitchClientId && env.providerKeys.twitchClientSecret);
    case 'SPOTIFY':
      return Boolean(env.providerKeys.spotifyClientId && env.providerKeys.spotifyClientSecret);
    default:
      return false;
  }
}
