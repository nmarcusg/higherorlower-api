import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaClient, PlaysetStatus, PlaysetVisibility } from '@prisma/client';
import { loadDotEnv } from '../src/load-env';
import { seedCatalogDefinitions } from '../src/catalog/service';
import { isValidItemValue } from '../src/playsets/imports';

/**
 * Idempotent seed of four clearly-labeled synthetic system playsets for offline
 * development and tests. Uses fixed slug ids and fixed item ids so repeated runs
 * converge on the same rows. Use only an isolated fixture database: matching
 * fixed IDs are overwritten, regardless of the existing content's provenance.
 */

interface FixtureItem {
  id: string;
  name: string;
  value: number;
  displayValue: string;
  imageUrl?: string | null;
  sourceLabel: string;
  sourceYear?: number | null;
}

interface FixturePlayset {
  id: string;
  title: string;
  description: string;
  metricName: string;
  metricUnit: string;
  visibility: PlaysetVisibility;
  status: PlaysetStatus;
  revision: number;
  items: FixtureItem[];
}

interface FixtureFile {
  synthetic: boolean;
  note: string;
  playsets: FixturePlayset[];
}

export function loadFixtures(): FixtureFile {
  const path = join(process.cwd(), 'prisma', 'fixtures', 'synthetic-playsets.json');
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as FixtureFile;
  if (parsed.synthetic !== true) {
    throw new Error('Refusing to seed: fixture file is not marked as synthetic.');
  }
  return parsed;
}

export async function seedSyntheticFixtures(
  prisma: PrismaClient,
): Promise<{ playsets: number; items: number; categories: number }> {
  const data = loadFixtures();
  let items = 0;

  for (const playset of data.playsets) {
    await prisma.playset.upsert({
      where: { id: playset.id },
      create: {
        id: playset.id,
        creatorId: null,
        title: playset.title,
        description: playset.description,
        metricName: playset.metricName,
        metricUnit: playset.metricUnit,
        visibility: playset.visibility,
        status: playset.status,
        revision: playset.revision,
      },
      update: {
        title: playset.title,
        description: playset.description,
        metricName: playset.metricName,
        metricUnit: playset.metricUnit,
        visibility: playset.visibility,
        status: playset.status,
      },
    });

    for (const [index, item] of playset.items.entries()) {
      if (!isValidItemValue(item.value)) {
        throw new Error(
          `Refusing to seed ${playset.id}: item ${item.id} has a non-finite value.`,
        );
      }
      const data2 = {
        playsetId: playset.id,
        name: item.name,
        value: item.value,
        displayValue: item.displayValue,
        imageUrl: item.imageUrl ?? null,
        sourceLabel: item.sourceLabel,
        sourceYear: item.sourceYear ?? null,
        sortOrder: index,
      };
      await prisma.playsetItem.upsert({
        where: { id: item.id },
        create: { id: item.id, ...data2 },
        update: data2,
      });
      items += 1;
    }
  }

  const categories = await seedCatalogDefinitions(prisma);
  return { playsets: data.playsets.length, items, categories };
}

async function main(): Promise<void> {
  loadDotEnv();
  const { PrismaClient } = await import('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const result = await seedSyntheticFixtures(prisma);
    process.stdout.write(
      `Seeded ${result.playsets} synthetic playsets (${result.items} items) and ${result.categories} catalog categories.\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

const isDirectRun =
  typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;

if (isDirectRun) {
  void main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : 'Unknown seed error.';
    process.stderr.write(`Seeding failed: ${message}\n`);
    process.exit(1);
  });
}
