import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approvedMetricIdentities } from '../src/catalog/provider-identities';
import { buildMonthlyListenersSnapshotItems } from '../src/catalog/monthly-listeners-snapshot';

const now = Date.parse('2026-11-22T00:00:00.000Z');
const identities = approvedMetricIdentities('music-monthly-listeners').slice(0, 3);
const snapshot = () => ({ version: 1, category: 'music-monthly-listeners', metric: 'SpotifyMonthlyListeners', source: { name: 'Spotify', url: 'https://open.spotify.com/' }, observedAt: '2026-11-21T00:00:00.000Z', reviewedAt: '2026-11-21T01:00:00.000Z', reviewer: 'Operator', items: identities.map((row, i) => ({ spotifyArtistId: row.identifier, name: row.name, value: i + 1, sourceUrl: `https://open.spotify.com/artist/${row.identifier}` })) });
let dir = '';
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = ''; });
async function read(value: unknown, maxItems = 3) {
  dir = await mkdtemp(join(tmpdir(), 'monthly-test-')); const path = join(dir, 'snapshot.json');
  await writeFile(path, JSON.stringify(value));
  return buildMonthlyListenersSnapshotItems({ snapshotPath: path, now, maxItems });
}
describe('reviewed monthly listeners snapshot', () => {
  it('preserves the observation time and limits valid items', async () => {
    const result = await read(snapshot(), 2);
    expect(result.collectedAt).toBe('2026-11-21T00:00:00.000Z');
    expect(result.items.map(item => item.value)).toEqual([1, 2]);
  });
  it('fails closed when not configured', async () => {
    await expect(buildMonthlyListenersSnapshotItems({ maxItems: 2, now })).rejects.toThrow('not configured');
  });
  it.each([
    ['stale', (s: ReturnType<typeof snapshot>) => { s.observedAt = '2026-11-07T00:00:00.000Z'; }],
    ['future review', (s: ReturnType<typeof snapshot>) => { s.reviewedAt = '2026-11-23T00:00:00.000Z'; }],
    ['review before observation', (s: ReturnType<typeof snapshot>) => { s.reviewedAt = '2026-11-20T00:00:00.000Z'; }],
    ['wrong metric', (s: ReturnType<typeof snapshot>) => { s.metric = 'followers'; }],
    ['invalid source', (s: ReturnType<typeof snapshot>) => { s.source.url = 'https://example.com/'; }],
    ['unreviewed', (s: ReturnType<typeof snapshot>) => { s.reviewer = ' '; }],
    ['duplicate ID', (s: ReturnType<typeof snapshot>) => { s.items[1] = { ...s.items[0]! }; }],
    ['name mismatch', (s: ReturnType<typeof snapshot>) => { s.items[0]!.name = 'Wrong'; }],
    ['wrong profile', (s: ReturnType<typeof snapshot>) => { s.items[0]!.sourceUrl = 'https://example.com/'; }],
    ['negative count', (s: ReturnType<typeof snapshot>) => { s.items[0]!.value = -1; }],
    ['unsafe count', (s: ReturnType<typeof snapshot>) => { s.items[0]!.value = Number.MAX_SAFE_INTEGER + 1; }],
    ['all tied', (s: ReturnType<typeof snapshot>) => { s.items.forEach(row => { row.value = 1; }); }],
  ])('rejects %s', async (_name, mutate) => { const s = snapshot(); mutate(s); await expect(read(s)).rejects.toThrow(); });
  it('does not expose the configured path on read failure', async () => {
    await expect(buildMonthlyListenersSnapshotItems({ snapshotPath: '/private/secret-path', now, maxItems: 2 })).rejects.toThrow('Monthly listeners snapshot could not be read.');
  });
  it('rejects oversized input', async () => { await expect(read({ padding: 'x'.repeat(128 * 1024) })).rejects.toThrow('could not be read'); });
});
