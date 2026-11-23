#!/usr/bin/env tsx
/**
 * Backfill avatar URLs onto the existing Twitch follower playset.
 *
 * The reviewed roster/avatar snapshot is the source of truth; this script only
 * fills `imageUrl` on rows that match an approved identity by display name. It
 * never touches names or values, so a curated leaderboard is not re-rolled.
 *
 * Usage: npx tsx scripts/backfill-twitch-images.mts [--dry-run]
 */
import { PrismaClient } from '@prisma/client';
import { approvedMetricIdentities } from '../src/catalog/provider-identities';

const PLAYSET_ID = 'system-twitch-followers';
const dryRun = process.argv.includes('--dry-run');

async function main() {
  const prisma = new PrismaClient();
  try {
    const identities = approvedMetricIdentities('twitch-followers');
    const imageByName = new Map(
      identities
        .filter((identity) => identity.imageUrl)
        .map((identity) => [identity.name.toLowerCase(), identity.imageUrl as string]),
    );

    const items = await prisma.playsetItem.findMany({
      where: { playsetId: PLAYSET_ID },
      select: { id: true, name: true, imageUrl: true },
    });

    let updated = 0;
    const unmatched: string[] = [];
    for (const item of items) {
      const imageUrl = imageByName.get(item.name.toLowerCase());
      if (!imageUrl) {
        unmatched.push(item.name);
        continue;
      }
      if (item.imageUrl === imageUrl) continue;
      if (!dryRun) await prisma.playsetItem.update({ where: { id: item.id }, data: { imageUrl } });
      updated += 1;
    }

    console.log(`items=${items.length} updated=${updated} withoutIdentityImage=${unmatched.length}${dryRun ? ' (dry run)' : ''}`);
    if (unmatched.length) console.log('no image for:', unmatched.join(', '));
  } finally {
    await prisma.$disconnect();
  }
}

await main();
