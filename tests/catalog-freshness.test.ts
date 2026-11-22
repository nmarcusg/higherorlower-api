import { describe, expect, it } from 'vitest';
import { categoryDefinition } from '../src/catalog/definitions';
import { isCategoryFresh, METRIC_MAX_AGE_MS, freshnessDefinitionForPlayset } from '../src/catalog/freshness';

describe('Metric freshness policy', () => {
  const now = Date.UTC(2026, 10, 21);
  const provider = categoryDefinition('twitch-followers')!;

  it('accepts a collection through the 14-day boundary, then fails closed', () => {
    expect(isCategoryFresh(provider, new Date(now), now)).toBe(true);
    expect(isCategoryFresh(provider, new Date(now - METRIC_MAX_AGE_MS), now)).toBe(true);
    expect(isCategoryFresh(provider, new Date(now - METRIC_MAX_AGE_MS - 1), now)).toBe(false);
    expect(isCategoryFresh(provider, null, now)).toBe(false);
    expect(isCategoryFresh(provider, new Date(now + 1), now)).toBe(false);
    expect(isCategoryFresh(provider, new Date(NaN), now)).toBe(false);
  });

  it('applies only to the both linked metric categories', () => {
    expect(freshnessDefinitionForPlayset('system-twitch-followers')?.id).toBe('twitch-followers');
    expect(freshnessDefinitionForPlayset(categoryDefinition('music-monthly-listeners')!.playsetId!)?.id).toBe('music-monthly-listeners');
    expect(freshnessDefinitionForPlayset('system-movies')).toBeUndefined();
    expect(isCategoryFresh(categoryDefinition('movie-rating')!, null, now)).toBe(true);
  });
});
