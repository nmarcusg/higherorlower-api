import '../bootstrap-env';
import { PrismaClient } from '@prisma/client';
import { loadEnv } from '../env';
import { CATEGORY_DEFINITIONS } from './definitions';
import { refreshCatalog } from './refresh';
import { seedCatalogDefinitions } from './service';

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
      '  Default: 100 items, except Metrika categories default to 20 (2 requests each).',
      '  Explicit --max-items also applies to Metrika (1 request per 10 items per category).',
      '  catalog:refresh --category <id> [--category <id> ...] [--dry-run] [--force]',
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
  const all = hasFlag(argv, '--all');
  const categories = categoryArgs(argv);
  if (!all && categories.length === 0) {
    usage();
    return 2;
  }

  const env = loadEnv();
  const prisma = new PrismaClient();
  try {
    const outcomes = await refreshCatalog(prisma, env, {
      categories: all ? 'all' : categories,
      dryRun: hasFlag(argv, '--dry-run'),
      force: hasFlag(argv, '--force'),
      maxItems: optionValue(argv, '--max-items')
        ? Number(optionValue(argv, '--max-items'))
        : undefined,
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
