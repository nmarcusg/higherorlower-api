import { z } from 'zod';

/**
 * Environment validation.
 *
 * Validation happens lazily via {@link loadEnv} so that pure modules (the game
 * engine) and their tests never need database credentials or a full environment.
 * Errors never echo raw values; only field names and a redacted message are
 * reported.
 */

/** Treat empty-string environment values (e.g. `SUPABASE_URL=`) as unset. */
const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  FRONTEND_ORIGINS: z.string().default(''),
  GAME_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  RATE_LIMIT_SESSION_MAX: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_ANSWER_MAX: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_READ_MAX: z.coerce.number().int().min(1).default(1200),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  // Supabase Auth (creator identity). Optional until creator routes are mounted;
  // the creator middleware fails closed (503) when these are unset. Only the
  // public anon/publishable key is used for token verification — never the
  // service role key.
  SUPABASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  SUPABASE_ANON_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // Offline catalog ingestion only (uploading losslessly compressed catalog
  // imagery to Supabase Storage). Never required at runtime.
  SUPABASE_SECRET_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  SUPABASE_SERVICE_ROLE_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  CATALOG_IMAGES_BUCKET: z.preprocess(emptyToUndefined, z.string().min(1).default('catalog-images')),
  PLAYSET_IMAGES_BUCKET: z.preprocess(emptyToUndefined, z.string().min(1).default('playset-images')),
  PRIVACY_SALT: z.preprocess(emptyToUndefined, z.string().min(1).default('higher-or-lower-privacy-salt-v1')),
  XENDIT_SECRET_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  XENDIT_WEBHOOK_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  KOFI_VERIFICATION_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  KOFI_PAGE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  PRO_PRICE_PHP: z.coerce.number().int().min(1).max(100_000).default(199),
  PRO_PRICE_USD: z.coerce.number().int().min(1).max(10_000).default(4),
  // Trusted proxy hops in front of the app (Render = 1). 0 disables trust proxy,
  // which is correct for local development.
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  // Socket.IO limits. Connection cap is per client IP; event cap is per socket
  // per second (answers/resync).
  SOCKET_MAX_CONNECTIONS_PER_IP: z.coerce.number().int().min(1).max(1_000).default(50),
  SOCKET_MAX_EVENTS_PER_SECOND: z.coerce.number().int().min(1).max(1_000).default(20),
  // Live provider import only; fixtures never need these.
  TMDB_API_KEY: z.string().optional(),
  RAWG_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  METRIKA_API_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  MONTHLY_LISTENERS_SNAPSHOT_PATH: z.preprocess(emptyToUndefined, z.string().optional()),
  YOUTUBE_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  TWITCH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  TWITCH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  SPOTIFY_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  SPOTIFY_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
});

export type Env = {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  frontendOrigins: string[];
  gameTokenTtlDays: number;
  rateLimit: {
    windowMs: number;
    max: number;
    sessionMax: number;
    answerMax: number;
    readMax: number;
  };
  logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  supabase: {
    url?: string;
    anonKey?: string;
    secretKey?: string;
  };
  catalogImagesBucket?: string;
  playsetImagesBucket?: string;
  privacySalt?: string;
  payments?: {
    xenditSecretKey?: string;
    xenditWebhookToken?: string;
    kofiVerificationToken?: string;
    kofiPageUrl?: string;
    proPricePhp: number;
    proPriceUsd: number;
  };
  trustProxy: number;
  tmdbApiKey?: string;
  monthlyListenersSnapshotPath?: string;
  providerKeys: {
    rawg?: string;
    metrikaApiToken?: string;
    youtube?: string;
    twitchClientId?: string;
    twitchClientSecret?: string;
    spotifyClientId?: string;
    spotifyClientSecret?: string;
  };
  roomLimits?: {
    maxSocketConnectionsPerIp: number;
    maxEventsPerSecond: number;
  };
};

function formatEnvError(error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const path = issue.path.join('.') || '(root)';
    // Strip anything after "received" so a malformed value can never be echoed.
    const message = issue.message.replace(/\breceived\b.*$/i, '').trim() || issue.code;
    return ` - ${path}: ${message}`;
  });
  return `Invalid environment configuration:\n${lines.join('\n')}`;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(formatEnvError(parsed.error));
  }
  const e = parsed.data;
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    frontendOrigins: e.FRONTEND_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    gameTokenTtlDays: e.GAME_TOKEN_TTL_DAYS,
    rateLimit: {
      windowMs: e.RATE_LIMIT_WINDOW_MS,
      max: e.RATE_LIMIT_MAX,
      sessionMax: e.RATE_LIMIT_SESSION_MAX,
      answerMax: e.RATE_LIMIT_ANSWER_MAX,
      readMax: e.RATE_LIMIT_READ_MAX,
    },
    logLevel: e.LOG_LEVEL,
    supabase: {
      url: e.SUPABASE_URL || undefined,
      anonKey: e.SUPABASE_ANON_KEY || undefined,
      secretKey: e.SUPABASE_SECRET_KEY || e.SUPABASE_SERVICE_ROLE_KEY || undefined,
    },
    catalogImagesBucket: e.CATALOG_IMAGES_BUCKET,
    playsetImagesBucket: e.PLAYSET_IMAGES_BUCKET,
    privacySalt: e.PRIVACY_SALT,
    payments: {
      xenditSecretKey: e.XENDIT_SECRET_KEY,
      xenditWebhookToken: e.XENDIT_WEBHOOK_TOKEN,
      kofiVerificationToken: e.KOFI_VERIFICATION_TOKEN,
      kofiPageUrl: e.KOFI_PAGE_URL,
      proPricePhp: e.PRO_PRICE_PHP,
      proPriceUsd: e.PRO_PRICE_USD,
    },
    trustProxy: e.TRUST_PROXY,
    tmdbApiKey: e.TMDB_API_KEY || undefined,
    monthlyListenersSnapshotPath: e.MONTHLY_LISTENERS_SNAPSHOT_PATH,
    providerKeys: {
      rawg: e.RAWG_API_KEY,
      metrikaApiToken: e.METRIKA_API_TOKEN,
      youtube: e.YOUTUBE_API_KEY,
      twitchClientId: e.TWITCH_CLIENT_ID,
      twitchClientSecret: e.TWITCH_CLIENT_SECRET,
      spotifyClientId: e.SPOTIFY_CLIENT_ID,
      spotifyClientSecret: e.SPOTIFY_CLIENT_SECRET,
    },
    roomLimits: {
      maxSocketConnectionsPerIp: e.SOCKET_MAX_CONNECTIONS_PER_IP,
      maxEventsPerSecond: e.SOCKET_MAX_EVENTS_PER_SECOND,
    },
  };
}
