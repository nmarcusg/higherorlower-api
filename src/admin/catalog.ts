import { Prisma, type PrismaClient, type StaffRole } from '@prisma/client';
import type { Env } from '../env';
import { listCategories } from '../catalog/service';
import { CATEGORY_DEFINITIONS } from '../catalog/definitions';
import {
  DEFAULT_CATALOG_IMAGES_BUCKET,
  ingestCatalogImages,
} from '../catalog/image-compression';
import { ApiError } from '../middleware/error-handler';
import { writeAudit } from './audit';

export async function getAdminCatalogHealth(prisma: PrismaClient, env: Env) {
  const [page, categoryRows] = await Promise.all([
    listCategories(prisma, env),
    prisma.category.findMany({
      select: { id: true, lastRefreshError: true, lastRefreshedAt: true, allowStaleOverride: true },
    }),
  ]);

  const rowById = new Map(categoryRows.map((r) => [r.id, r]));
  const defById = new Map(CATEGORY_DEFINITIONS.map((d) => [d.id, d]));

  const playsetIds = page.categories
    .map((c) => c.playsetId)
    .filter((id): id is string => Boolean(id));

  const [itemCounts, playsetStates] = playsetIds.length
    ? await Promise.all([
        prisma.playsetItem.findMany({
          where: { playsetId: { in: playsetIds } },
          select: { playsetId: true, imageUrl: true },
        }),
        prisma.playset.findMany({
          where: { id: { in: playsetIds } },
          select: { id: true, moderationState: true, moderationReason: true },
        }),
      ])
    : [[], []];

  const storagePrefix = env.supabase.url
    ? `${env.supabase.url.replace(/\/+$/, '')}/storage/v1/object/public/`
    : null;

  const stateByPlaysetId = new Map(playsetStates.map((p) => [p.id, p]));
  const coverageMap = new Map<string, { total: number; compressed: number }>();
  for (const item of itemCounts) {
    const cur = coverageMap.get(item.playsetId) ?? { total: 0, compressed: 0 };
    cur.total += 1;
    if (storagePrefix && item.imageUrl?.startsWith(storagePrefix)) {
      cur.compressed += 1;
    }
    coverageMap.set(item.playsetId, cur);
  }

  const now = Date.now();
  return {
    total: page.total,
    categories: page.categories.map((cat) => {
      const dbRow = rowById.get(cat.id);
      const def = defById.get(cat.id);
      const cov = cat.playsetId ? coverageMap.get(cat.playsetId) : undefined;
      const playsetState = cat.playsetId ? stateByPlaysetId.get(cat.playsetId) : undefined;
      const ageHours = dbRow?.lastRefreshedAt
        ? Number(((now - dbRow.lastRefreshedAt.getTime()) / 3_600_000).toFixed(1))
        : null;
      const refreshSchedule = !def || def.adapter === null
        ? 'UNSUPPORTED'
        : def.id === 'game-players'
          ? 'DAILY'
          : def.id === 'music-monthly-listeners' ||
              def.adapter === 'reviewed-snapshot' ||
              def.adapter === 'musicbrainz-snapshot'
            ? 'MONTHLY'
            : 'WEEKLY';
      return {
        ...cat,
        refreshSchedule,
        ageHours,
        lastRefreshError: dbRow?.lastRefreshError ?? null,
        allowStaleOverride: Boolean(dbRow?.allowStaleOverride ?? cat.allowStaleOverride),
        moderationState: playsetState?.moderationState ?? cat.moderationState ?? null,
        moderationReason: playsetState?.moderationReason ?? null,
        compressedImages: cov?.compressed ?? 0,
        compressedCoveragePct:
          cov && cov.total > 0 ? Math.round((cov.compressed / cov.total) * 100) : 0,
      };
    }),
  };
}

export async function setAdminCatalogAccess(
  prisma: PrismaClient,
  input: {
    categoryId: string;
    action: 'HIDE' | 'RESTORE';
    allowStaleOverride?: boolean;
    reason: string;
    actorUserId: string;
    actorRole: StaffRole;
  },
) {
  const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
  if (!category) throw ApiError.notFound('Catalog category not found.');

  const now = new Date();
  const nextModerationState = input.action === 'HIDE' ? 'HIDDEN' : 'APPROVED';
  const nextOverride =
    typeof input.allowStaleOverride === 'boolean'
      ? input.allowStaleOverride
      : category.allowStaleOverride;

  await prisma.$transaction(async (tx) => {
    await tx.category.update({
      where: { id: input.categoryId },
      data: { allowStaleOverride: nextOverride },
    });

    if (category.playsetId) {
      await tx.playset.updateMany({
        where: { id: category.playsetId },
        data: {
          moderationState: nextModerationState,
          moderationReason: input.reason,
          moderatedAt: now,
          moderatedBy: input.actorUserId,
        },
      });
    }

    await writeAudit(tx, {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'CATALOG_ACCESS_UPDATED',
      targetType: 'category',
      targetId: input.categoryId,
      reason: input.reason,
      metadata: {
        action: input.action,
        playsetId: category.playsetId,
        allowStaleOverride: nextOverride,
        moderationState: nextModerationState,
      },
    });
  });

  return {
    categoryId: category.id,
    playsetId: category.playsetId,
    action: input.action,
    moderationState: nextModerationState,
    allowStaleOverride: nextOverride,
  };
}

export interface CatalogImageSyncStatus {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  totalPending: number;
  processed: number;
  enriched: number;
  compressed: number;
  updated: number;
  failed: number;
  lastError: string | null;
}

const syncState: CatalogImageSyncStatus = {
  running: false,
  startedAt: null,
  finishedAt: null,
  totalPending: 0,
  processed: 0,
  enriched: 0,
  compressed: 0,
  updated: 0,
  failed: 0,
  lastError: null,
};

const WIKI_UA = 'HigherOrLowerCatalogBot/1.0 (https://higher-lower-mult.vercel.app)';

async function fetchWikipediaArtistImage(name: string): Promise<string | null> {
  const candidates = [
    `${name} (band)`,
    `${name} (musician)`,
    `${name} (singer)`,
    `${name} (rapper)`,
    `${name} (group)`,
    name,
  ];
  for (const title of candidates) {
    try {
      const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
        title.replace(/ /g, '_'),
      )}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': WIKI_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        type?: string;
        thumbnail?: { source?: string };
        originalimage?: { source?: string };
      };
      if (data.type === 'disambiguation') continue;
      const img = data.thumbnail?.source || data.originalimage?.source;
      if (img && /^https?:\/\//i.test(img)) return img;
    } catch {
      // try next candidate
    }
  }

  try {
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
      `${name} musician OR band OR singer`,
    )}&srlimit=3&format=json`;
    const sRes = await fetch(searchUrl, {
      headers: { 'User-Agent': WIKI_UA },
      signal: AbortSignal.timeout(10_000),
    });
    if (sRes.ok) {
      const sData = (await sRes.json()) as { query?: { search?: Array<{ title: string }> } };
      for (const hit of sData.query?.search ?? []) {
        const res = await fetch(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(
            hit.title.replace(/ /g, '_'),
          )}`,
          {
            headers: { 'User-Agent': WIKI_UA, Accept: 'application/json' },
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!res.ok) continue;
        const data = (await res.json()) as {
          thumbnail?: { source?: string };
          originalimage?: { source?: string };
        };
        const img = data.thumbnail?.source || data.originalimage?.source;
        if (img && /^https?:\/\//i.test(img)) return img;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function getAdminCatalogImageSyncStatus(): CatalogImageSyncStatus {
  return { ...syncState };
}

export function startAdminCatalogImageSync(
  prisma: PrismaClient,
  env: Env,
  actor: { actorUserId: string; actorRole: StaffRole },
): CatalogImageSyncStatus {
  if (!env.supabase.url || !env.supabase.secretKey) {
    throw new ApiError(
      503,
      'MEDIA_STORAGE_UNAVAILABLE',
      'Supabase Storage (SUPABASE_URL + SUPABASE_SECRET_KEY) is not configured on this server.',
    );
  }
  if (syncState.running) {
    return { ...syncState };
  }

  syncState.running = true;
  syncState.startedAt = new Date().toISOString();
  syncState.finishedAt = null;
  syncState.totalPending = 0;
  syncState.processed = 0;
  syncState.enriched = 0;
  syncState.compressed = 0;
  syncState.updated = 0;
  syncState.failed = 0;
  syncState.lastError = null;

  const supabaseUrl = env.supabase.url;
  const supabaseSecretKey = env.supabase.secretKey;
  const bucket = env.catalogImagesBucket || DEFAULT_CATALOG_IMAGES_BUCKET;
  const managedPrefix = `${supabaseUrl.replace(/\/+$/, '')}/storage/v1/object/public/${bucket}/`;

  void (async () => {
    try {
      const systemPlaysetIds = CATEGORY_DEFINITIONS.map((d) => d.playsetId).filter(
        (id): id is string => Boolean(id),
      );
      const allItems = await prisma.playsetItem.findMany({
        where: { playsetId: { in: systemPlaysetIds } },
        select: { id: true, playsetId: true, name: true, imageUrl: true },
      });

      // Build cross-playset lookup of already-known artist/item images (preferring Storage URLs).
      const knownByName = new Map<string, string>();
      for (const item of allItems) {
        if (!item.imageUrl) continue;
        const key = item.name.trim().toLowerCase();
        const prev = knownByName.get(key);
        if (!prev || (!prev.startsWith(managedPrefix) && item.imageUrl.startsWith(managedPrefix))) {
          knownByName.set(key, item.imageUrl);
        }
      }

      const pending = allItems.filter(
        (item) => !item.imageUrl || !item.imageUrl.startsWith(managedPrefix),
      );
      syncState.totalPending = pending.length;

      // Phase 1: Enrich items with missing (null) imageUrl.
      for (const item of pending) {
        if (item.imageUrl) continue;
        const key = item.name.trim().toLowerCase();
        let resolved = knownByName.get(key) ?? null;
        if (!resolved) {
          resolved = await fetchWikipediaArtistImage(item.name);
        }
        if (resolved) {
          item.imageUrl = resolved;
          syncState.enriched += 1;
          if (resolved.startsWith(managedPrefix)) {
            await prisma.playsetItem.update({
              where: { id: item.id },
              data: { imageUrl: resolved },
            });
            syncState.updated += 1;
            syncState.processed += 1;
          }
        }
      }

      // Phase 2: Compress & mirror all non-managed URLs in polite chunks.
      const toCompress = pending.filter(
        (item) => item.imageUrl && !item.imageUrl.startsWith(managedPrefix),
      );
      const CHUNK_SIZE = 20;
      for (let offset = 0; offset < toCompress.length; offset += CHUNK_SIZE) {
        const chunk = toCompress.slice(offset, offset + CHUNK_SIZE);
        const result = await ingestCatalogImages(chunk, {
          supabaseUrl,
          supabaseSecretKey,
          bucket,
          concurrency: 2,
          timeoutMs: 20_000,
        });

        const updates: Array<{ id: string; imageUrl: string }> = [];
        const failedItems: typeof chunk = [];
        for (let i = 0; i < chunk.length; i += 1) {
          const nextUrl = result.items[i].imageUrl;
          if (nextUrl && nextUrl.startsWith(managedPrefix)) {
            updates.push({ id: chunk[i].id, imageUrl: nextUrl });
          } else {
            failedItems.push(chunk[i]);
          }
        }

        // Fallback: if an external Wikimedia/CDN URL failed (e.g. 404/corrupt), try Wikipedia summary thumbnail.
        if (failedItems.length > 0) {
          const fallbackCandidates: Array<{ id: string; imageUrl: string | null }> = [];
          for (const fItem of failedItems) {
            const altUrl = await fetchWikipediaArtistImage(fItem.name);
            if (altUrl && altUrl !== fItem.imageUrl) {
              fallbackCandidates.push({ id: fItem.id, imageUrl: altUrl });
            }
          }
          if (fallbackCandidates.length > 0) {
            const retryRes = await ingestCatalogImages(fallbackCandidates, {
              supabaseUrl,
              supabaseSecretKey,
              bucket,
              concurrency: 2,
              timeoutMs: 20_000,
            });
            for (let i = 0; i < fallbackCandidates.length; i += 1) {
              const nextUrl = retryRes.items[i].imageUrl;
              if (nextUrl && nextUrl.startsWith(managedPrefix)) {
                updates.push({ id: fallbackCandidates[i].id, imageUrl: nextUrl });
              }
            }
          }
        }

        if (updates.length > 0) {
          const values = updates.map(
            (entry) => Prisma.sql`(${entry.id}::text, ${entry.imageUrl}::text)`,
          );
          await prisma.$executeRaw`
            UPDATE "playset_items" AS item
            SET "imageUrl" = v.image_url
            FROM (VALUES ${Prisma.join(values)}) AS v(id, image_url)
            WHERE item."id" = v.id
          `;
        }

        const chunkFailed = chunk.length - updates.length;
        syncState.compressed += updates.length;
        syncState.updated += updates.length;
        syncState.failed += Math.max(0, chunkFailed);
        syncState.processed += chunk.length;
      }

      await writeAudit(prisma, {
        actorUserId: actor.actorUserId,
        actorRole: actor.actorRole,
        action: 'CATALOG_IMAGES_SYNCED',
        targetType: 'catalog',
        targetId: 'official',
        reason: 'Mirrored and compressed official catalog images to Supabase Storage',
        metadata: {
          totalPending: syncState.totalPending,
          enriched: syncState.enriched,
          updated: syncState.updated,
          failed: syncState.failed,
        },
      });
    } catch (err) {
      syncState.lastError = err instanceof Error ? err.message : 'Catalog image sync failed.';
    } finally {
      syncState.running = false;
      syncState.finishedAt = new Date().toISOString();
    }
  })();

  return { ...syncState };
}
