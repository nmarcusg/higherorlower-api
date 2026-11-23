import '../bootstrap-env';
import { Prisma, PrismaClient } from '@prisma/client';
import { loadEnv } from '../env';
import { CATEGORY_DEFINITIONS } from './definitions';
import { popular200Selection } from './cli-options';
import { refreshCatalog } from './refresh';
import { seedCatalogDefinitions } from './service';
import { ingestCatalogImages } from './image-compression';

/**
 * Catalog command line.
 *
 *   npm run catalog:list
 *   npm run catalog:refresh -- --all [--dry-run] [--force]
 *   npm run catalog:refresh -- --category movie-rating --category game-rating
 *
 * `npm run import:providers` is kept as an alias for `catalog:refresh --all`.
 * Providers are called only by this command, never by scoring.
 */

function usage(): void {
  process.stderr.write(
    [
      'Usage:',
      '  catalog:list',
      '  catalog:init',
      '  catalog:refresh --all [--dry-run] [--force] [--max-items 100] [--timeout-ms 15000]',
      '  Optional --min-items N prevents publishing an underfilled provider result.',
      '  Default: 100 items; Twitch uses the 50-entry reviewed leaderboard seed.',
      '  catalog:refresh --popular-200 [--dry-run] [--force] [--timeout-ms 15000]',
      '  Bounded preset: TMDB popular movies, IGDB rating-count-ranked games, and YouTube channels ranked within the checked-in discovery roster (not a global top-200 claim).',
      '  Monthly listeners use bounded Metrika batches during catalog refresh.',
      '  catalog:refresh --category <id> [--category <id> ...] [--min-items N] [--dry-run] [--force]',
      '',
    ].join('\n'),
  );
}

async function init(): Promise<number> {
  const prisma = new PrismaClient();
  try {
    const count = await seedCatalogDefinitions(prisma);
    process.stdout.write(`Initialized ${count} catalog definitions.\n`);
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

function optionValue(argv: string[], name: string): string | undefined {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function hasOption(argv: string[], name: string): boolean {
  return argv.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

function categoryArgs(argv: string[]): string[] {
  const categories: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--category') {
      const next = argv[index + 1];
      if (next) categories.push(next);
      index += 1;
    } else if (arg.startsWith('--category=')) {
      categories.push(arg.slice('--category='.length));
    }
  }
  return categories;
}

async function refresh(argv: string[]): Promise<number> {
  const popular200 = popular200Selection(argv);
  if (popular200 && 'error' in popular200) {
    process.stderr.write(`${popular200.error}\n`);
    usage();
    return 2;
  }
  const all = hasFlag(argv, '--all');
  const categories = categoryArgs(argv);
  if (!popular200 && !all && categories.length === 0) {
    usage();
    return 2;
  }

  const env = loadEnv();
  const prisma = new PrismaClient();
  try {
    const outcomes = await refreshCatalog(prisma, env, {
      categories: popular200
        ? [...popular200.categories]
        : all ? 'all' : categories,
      dryRun: hasFlag(argv, '--dry-run'),
      force: hasFlag(argv, '--force'),
      maxItems: popular200 ? popular200.maxItems : optionValue(argv, '--max-items')
        ? Number(optionValue(argv, '--max-items'))
        : undefined,
      minItems: hasOption(argv, '--min-items') ? Number(optionValue(argv, '--min-items')) : undefined,
      timeoutMs: optionValue(argv, '--timeout-ms')
        ? Number(optionValue(argv, '--timeout-ms'))
        : undefined,
    });

    for (const outcome of outcomes) {
      const duplicates = outcome.duplicatesRemoved > 0
        ? `, ${outcome.duplicatesRemoved} duplicate(s) removed`
        : '';
      const suffix = outcome.reason ? ` (${outcome.reason})` : '';
      process.stdout.write(
        `${outcome.action}: ${outcome.categoryId} [${outcome.itemCount} items${duplicates}]${suffix}\n`,
      );
    }
    return outcomes.some((outcome) => outcome.action === 'failed') ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

function list(): number {
  for (const definition of CATEGORY_DEFINITIONS) {
    const adapter = definition.adapter ?? 'none';
    const playset = definition.playsetId ?? 'none';
    process.stdout.write(
      `${definition.id}\t${definition.providerKey}\tadapter=${adapter}\tplayset=${playset}\n`,
    );
  }
  return 0;
}

async function compressImages(argv: string[]): Promise<number> {
  const env = loadEnv();
  if (!env.supabase.url || !env.supabase.secretKey) {
    process.stderr.write('SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) are required to upload compressed catalog images.\n');
    return 2;
  }
  const timeoutMs = optionValue(argv, '--timeout-ms') ? Number(optionValue(argv, '--timeout-ms')) : 15_000;
  const prisma = new PrismaClient();
  try {
    const bucket = env.catalogImagesBucket ?? 'catalog-images';
    const managedPrefix = `${env.supabase.url.replace(/\/+$/, '')}/storage/v1/object/public/${bucket}/`;
    const allItems = await prisma.playsetItem.findMany({
      where: { imageUrl: { not: null } },
      select: { id: true, imageUrl: true },
    });
    const pending = allItems.filter((item) => item.imageUrl && !item.imageUrl.startsWith(managedPrefix));
    process.stdout.write(`Found ${allItems.length} items with images (${pending.length} pending compression).\n`);

    let totalCompressed = 0;
    let totalSavedBytes = 0;
    let totalFailed = 0;
    let totalUpdated = 0;

    const CHUNK_SIZE = 100;
    for (let offset = 0; offset < pending.length; offset += CHUNK_SIZE) {
      const chunk = pending.slice(offset, offset + CHUNK_SIZE);
      const result = await ingestCatalogImages(chunk, {
        supabaseUrl: env.supabase.url,
        supabaseSecretKey: env.supabase.secretKey,
        bucket,
        timeoutMs,
      });
      const updates: Array<{ id: string; imageUrl: string }> = [];
      for (let i = 0; i < chunk.length; i += 1) {
        const nextUrl = result.items[i].imageUrl;
        if (nextUrl && nextUrl !== chunk[i].imageUrl) {
          updates.push({ id: chunk[i].id, imageUrl: nextUrl });
        }
      }
      if (updates.length > 0) {
        const values = updates.map((entry) => Prisma.sql`(${entry.id}::text, ${entry.imageUrl}::text)`);
        await prisma.$executeRaw`
          UPDATE "playset_items" AS item
          SET "imageUrl" = v.image_url
          FROM (VALUES ${Prisma.join(values)}) AS v(id, image_url)
          WHERE item."id" = v.id
        `;
      }
      totalCompressed += result.compressedCount;
      totalSavedBytes += result.savedBytes;
      totalFailed += result.failedCount;
      totalUpdated += updates.length;
      process.stdout.write(
        `Progress ${Math.min(offset + CHUNK_SIZE, pending.length)}/${pending.length}: updated ${updates.length} (saved ${Math.round(result.savedBytes / 1024)} KiB, ${result.failedCount} failed)\n`,
      );
    }

    const savedKb = Math.round(totalSavedBytes / 1024);
    process.stdout.write(
      `Compressed ${totalCompressed} unique image(s), updated ${totalUpdated} item(s), saved ${savedKb} KiB (${totalFailed} failed).\n`,
    );
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'list') {
    process.exitCode = list();
    return;
  }
  if (command === 'init') {
    process.exitCode = await init();
    return;
  }
  if (command === 'refresh') {
    process.exitCode = await refresh(rest);
    return;
  }
  if (command === 'compress-images') {
    process.exitCode = await compressImages(rest);
    return;
  }
  usage();
  process.exitCode = 2;
}

const isDirectRun =
  typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;

if (isDirectRun) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : 'Unknown catalog command error.';
    process.stderr.write(`Catalog command failed: ${message}\n`);
    process.exit(1);
  });
}
