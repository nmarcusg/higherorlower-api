import type { Prisma, PrismaClient, StaffRole } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';

export type FeatureFlagKey =
  | 'rooms.create.enabled'
  | 'solo.create.enabled'
  | 'creator.publish.enabled'
  | 'creator.upload.enabled';

export interface PlatformSettings {
  maintenanceBanner: string;
  features: {
    roomsCreateEnabled: boolean;
    soloCreateEnabled: boolean;
    creatorPublishEnabled: boolean;
    creatorUploadEnabled: boolean;
  };
  payments: {
    xenditEnabled: boolean;
    kofiEnabled: boolean;
    pricePhp: number;
    priceUsd: number;
    kofiUrl: string;
  };
  ads: {
    enabled: boolean;
    slots: {
      home_banner: boolean;
      lobby_sidebar: boolean;
      postgame_card: boolean;
    };
    adsTxt: string;
  };
}

export interface PublicSettingsView {
  maintenanceBanner: string;
  features: PlatformSettings['features'] & {
    mediaStorageConfigured: boolean;
  };
  payments: {
    xenditEnabled: boolean;
    kofiEnabled: boolean;
    pricePhp: number;
    priceUsd: number;
  };
  ads: {
    enabled: boolean;
    slots: PlatformSettings['ads']['slots'];
    adsTxt: string;
  };
}

export const SETTING_KEYS = [
  'maintenance.banner',
  'rooms.create.enabled',
  'solo.create.enabled',
  'creator.publish.enabled',
  'creator.upload.enabled',
  'payments.xendit.enabled',
  'payments.kofi.enabled',
  'payments.price_php',
  'payments.price_usd',
  'payments.kofi_url',
  'ads.enabled',
  'ads.slots.home_banner',
  'ads.slots.lobby_sidebar',
  'ads.slots.postgame_card',
  'ads.txt',
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

const CACHE_TTL_MS = 5_000;
let settingsCache: { expiresAt: number; raw: Map<string, unknown> } | null = null;

export function invalidateSettingsCache(): void {
  settingsCache = null;
}

function defaultRawMap(env: Env): Map<string, unknown> {
  return new Map<string, unknown>([
    ['maintenance.banner', ''],
    ['rooms.create.enabled', true],
    ['solo.create.enabled', true],
    ['creator.publish.enabled', true],
    ['creator.upload.enabled', true],
    ['payments.xendit.enabled', false],
    ['payments.kofi.enabled', false],
    ['payments.price_php', env.payments?.proPricePhp ?? 199],
    ['payments.price_usd', env.payments?.proPriceUsd ?? 4],
    ['payments.kofi_url', env.payments?.kofiPageUrl ?? ''],
    ['ads.enabled', false],
    ['ads.slots.home_banner', false],
    ['ads.slots.lobby_sidebar', false],
    ['ads.slots.postgame_card', false],
    ['ads.txt', ''],
  ]);
}

function boolVal(map: Map<string, unknown>, key: SettingKey): boolean {
  const v = map.get(key);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v === 'true';
  return false;
}

function strVal(map: Map<string, unknown>, key: SettingKey): string {
  const v = map.get(key);
  return typeof v === 'string' ? v : '';
}

function intVal(map: Map<string, unknown>, key: SettingKey, fallback: number): number {
  const v = map.get(key);
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

async function readRawSettings(prisma: PrismaClient, env: Env): Promise<Map<string, unknown>> {
  const now = Date.now();
  if (settingsCache && settingsCache.expiresAt > now) {
    return settingsCache.raw;
  }

  const merged = defaultRawMap(env);
  try {
    const delegate = (prisma as unknown as { appSetting?: PrismaClient['appSetting'] }).appSetting;
    if (delegate) {
      const rows = await delegate.findMany();
      for (const row of rows) {
        merged.set(row.key, row.value);
      }
    }
  } catch {
    // Tests with partial Prisma mocks or pre-migration DB fall back cleanly to defaults.
  }

  settingsCache = { expiresAt: now + CACHE_TTL_MS, raw: merged };
  return merged;
}

/** Read typed platform settings (cached 5s in-process). */
export async function getSettings(prisma: PrismaClient, env: Env): Promise<PlatformSettings> {
  const map = await readRawSettings(prisma, env);
  return {
    maintenanceBanner: strVal(map, 'maintenance.banner'),
    features: {
      roomsCreateEnabled: boolVal(map, 'rooms.create.enabled'),
      soloCreateEnabled: boolVal(map, 'solo.create.enabled'),
      creatorPublishEnabled: boolVal(map, 'creator.publish.enabled'),
      creatorUploadEnabled: boolVal(map, 'creator.upload.enabled'),
    },
    payments: {
      xenditEnabled: boolVal(map, 'payments.xendit.enabled'),
      kofiEnabled: boolVal(map, 'payments.kofi.enabled'),
      pricePhp: intVal(map, 'payments.price_php', env.payments?.proPricePhp ?? 199),
      priceUsd: intVal(map, 'payments.price_usd', env.payments?.proPriceUsd ?? 4),
      kofiUrl: strVal(map, 'payments.kofi_url') || env.payments?.kofiPageUrl || '',
    },
    ads: {
      enabled: boolVal(map, 'ads.enabled'),
      slots: {
        home_banner: boolVal(map, 'ads.slots.home_banner'),
        lobby_sidebar: boolVal(map, 'ads.slots.lobby_sidebar'),
        postgame_card: boolVal(map, 'ads.slots.postgame_card'),
      },
      adsTxt: strVal(map, 'ads.txt'),
    },
  };
}

/** Safe subset exposed publicly to Next.js & visitors (never exposes internal secrets). */
export async function getPublicSettings(
  prisma: PrismaClient,
  env: Env,
): Promise<PublicSettingsView> {
  const full = await getSettings(prisma, env);
  return {
    maintenanceBanner: full.maintenanceBanner,
    features: {
      ...full.features,
      mediaStorageConfigured: Boolean(env.supabase.url && env.supabase.secretKey),
    },
    payments: {
      xenditEnabled: full.payments.xenditEnabled,
      kofiEnabled: full.payments.kofiEnabled,
      pricePhp: full.payments.pricePhp,
      priceUsd: full.payments.priceUsd,
    },
    ads: full.ads,
  };
}

/** Throw `503 FEATURE_DISABLED` when an admin kill-switch disables a surface. */
export async function assertFeatureEnabled(
  prisma: PrismaClient,
  env: Env,
  flag: FeatureFlagKey,
  message: string,
): Promise<void> {
  const map = await readRawSettings(prisma, env);
  if (!boolVal(map, flag)) {
    throw new ApiError(503, 'FEATURE_DISABLED', message);
  }
}

export async function updateSettings(
  prisma: PrismaClient,
  env: Env,
  updates: Partial<Record<SettingKey, unknown>>,
  actor: { actorUserId: string; actorRole: StaffRole; reason?: string },
): Promise<PlatformSettings> {
  const entries = Object.entries(updates).filter((entry): entry is [SettingKey, unknown] =>
    (SETTING_KEYS as readonly string[]).includes(entry[0]) && entry[1] !== undefined,
  );
  if (entries.length === 0) {
    throw ApiError.badRequest('Provide at least one valid setting to update.');
  }

  await prisma.$transaction(async (tx) => {
    for (const [key, value] of entries) {
      await tx.appSetting.upsert({
        where: { key },
        create: {
          key,
          value: value as Prisma.InputJsonValue,
          updatedBy: actor.actorUserId,
        },
        update: {
          value: value as Prisma.InputJsonValue,
          updatedBy: actor.actorUserId,
        },
      });
    }
    await writeAudit(tx, {
      actorUserId: actor.actorUserId,
      actorRole: actor.actorRole,
      action: 'SETTINGS_UPDATED',
      targetType: 'app_settings',
      targetId: entries.map(([k]) => k).join(','),
      reason: actor.reason ?? 'Updated platform settings',
      metadata: {
        keys: entries.map(([k]) => k),
      },
    });
  });

  invalidateSettingsCache();
  return getSettings(prisma, env);
}
