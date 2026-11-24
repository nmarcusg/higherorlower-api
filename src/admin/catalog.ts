import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { listCategories } from '../catalog/service';
import { CATEGORY_DEFINITIONS } from '../catalog/definitions';

export async function getAdminCatalogHealth(prisma: PrismaClient, env: Env) {
  const [page, categoryRows] = await Promise.all([
    listCategories(prisma, env),
    prisma.category.findMany({
      select: { id: true, lastRefreshError: true, lastRefreshedAt: true },
    }),
  ]);

  const rowById = new Map(categoryRows.map((r) => [r.id, r]));
  const defById = new Map(CATEGORY_DEFINITIONS.map((d) => [d.id, d]));

  const playsetIds = page.categories
    .map((c) => c.playsetId)
    .filter((id): id is string => Boolean(id));

  const storagePrefix = env.supabase.url
    ? `${env.supabase.url.replace(/\/+$/, '')}/storage/v1/object/public/`
    : null;

  const itemCounts = playsetIds.length
    ? await prisma.playsetItem.findMany({
        where: { playsetId: { in: playsetIds } },
        select: { playsetId: true, imageUrl: true },
      })
    : [];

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
        compressedImages: cov?.compressed ?? 0,
        compressedCoveragePct:
          cov && cov.total > 0 ? Math.round((cov.compressed / cov.total) * 100) : 0,
      };
    }),
  };
}
