import { describe, expect, it } from 'vitest';
import { POPULAR_200_CATEGORY_IDS, popular200Selection } from '../src/catalog/cli-options';

describe('bounded popular-200 catalog preset', () => {
  it('selects only adapters with a bounded popular candidate pool', () => {
    expect(popular200Selection(['--popular-200', '--dry-run'])).toEqual({
      categories: POPULAR_200_CATEGORY_IDS,
      maxItems: 200,
    });
    expect(POPULAR_200_CATEGORY_IDS).toEqual([
      'movie-rating',
      'movie-release-date',
      'movie-gross-revenue',
      'game-release-date',
      'youtube-subscribers',
    ]);
    expect(POPULAR_200_CATEGORY_IDS).not.toContain('game-rating');
    expect(POPULAR_200_CATEGORY_IDS).not.toContain('game-player-count');
    expect(POPULAR_200_CATEGORY_IDS).not.toContain('twitch-followers');
    expect(POPULAR_200_CATEGORY_IDS).not.toContain('music-monthly-listeners');
  });

  it('rejects options that would widen or override the preset', () => {
    expect(popular200Selection(['--popular-200', '--all'])).toMatchObject({ error: expect.any(String) });
    expect(popular200Selection(['--popular-200', '--category', 'game-rating'])).toMatchObject({ error: expect.any(String) });
    expect(popular200Selection(['--popular-200', '--max-items=100'])).toMatchObject({ error: expect.any(String) });
    expect(popular200Selection(['--popular-200', '--max-items', '100'])).toMatchObject({ error: expect.any(String) });
    expect(popular200Selection(['--dry-run'])).toBeNull();
  });
});
