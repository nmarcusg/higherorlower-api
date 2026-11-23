#!/usr/bin/env node
/**
 * Fill missing Twitch avatar URLs for owner-approved roster logins.
 *
 * The reviewed roster is the source of truth for who may appear in the catalog;
 * the avatar snapshot is refreshed here from DecAPI (no Helix credentials needed,
 * same provider already used for follower counts). Only URLs that pass the
 * backend's own validation are written: https on static-cdn.jtvnw.net.
 *
 * Usage: node scripts/enrich-twitch-avatars.mjs [--dry-run] [--limit N]
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ROSTER = path.join(ROOT, 'src/catalog/data/twitch-owner-review-roster.json');
const AVATARS = path.join(ROOT, 'src/catalog/data/twitch-avatar-images.json');
const DECAPI = 'https://decapi.me/twitch/avatar';
const ALLOWED_HOST = 'static-cdn.jtvnw.net';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const limitIndex = args.indexOf('--limit');
const limit = limitIndex === -1 ? Infinity : Number(args[limitIndex + 1]);

function validAvatarUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === ALLOWED_HOST ? url.href : null;
  } catch {
    return null;
  }
}

async function fetchAvatar(login) {
  const res = await fetch(`${DECAPI}/${encodeURIComponent(login)}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'text/plain' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = (await res.text()).trim();
  // DecAPI answers with a plain URL, or an error sentence for unknown logins.
  return validAvatarUrl(text);
}

const roster = JSON.parse(await readFile(ROSTER, 'utf8'));
const snapshot = JSON.parse(await readFile(AVATARS, 'utf8'));
const approved = roster.items.filter((row) => row.status === 'ownerApproved');
const entries = { ...(snapshot.entries ?? {}) };
const missing = approved.filter((row) => entries[row.login]?.login !== row.login).slice(0, limit);

console.log(`approved=${approved.length} haveAvatar=${approved.length - missing.length} missing=${missing.length}${dryRun ? ' (dry run)' : ''}`);

let filled = 0;
const failures = [];
for (const row of missing) {
  try {
    const profileImageUrl = await fetchAvatar(row.login);
    if (!profileImageUrl) {
      failures.push(`${row.login}: no usable avatar`);
      continue;
    }
    entries[row.login] = { login: row.login, profileImageUrl };
    filled += 1;
  } catch (error) {
    failures.push(`${row.login}: ${error.message}`);
  }
}

console.log(`filled=${filled} failed=${failures.length}`);
for (const failure of failures.slice(0, 10)) console.log('  skip:', failure);

if (!dryRun && filled > 0) {
  const next = {
    ...snapshot,
    generatedAt: new Date().toISOString(),
    entries: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))),
  };
  await writeFile(AVATARS, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`wrote ${path.relative(ROOT, AVATARS)}`);
} else if (dryRun) {
  console.log('dry run: no file written');
}
