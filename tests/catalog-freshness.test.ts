import { describe, expect, it } from 'vitest';
import { categoryDefinition } from '../src/catalog/definitions';
import {
  isCategoryFresh,
  METRIC_MAX_AGE_MS,
  MONTHLY_METRIC_MAX_AGE_MS,
  freshnessDefinitionForPlayset,
} from '../src/catalog/freshness';

describe('Metric freshness policy', () => {
  const now = Date.UTC(2026, 10, 21);
  const twitch = categoryDefinition('twitch-followers')!;
  const monthlyListeners = categoryDefinition('music-monthly-listeners')!;

  it('accepts a collection through the 14-day boundary for twitch-followers, then fails closed', () => {
    expect(isCategoryFresh(twitch, new Date(now), now)).toBe(true);
    expect(isCategoryFresh(twitch, new Date(now - METRIC_MAX_AGE_MS), now)).toBe(true);
    expect(isCategoryFresh(twitch, new Date(now - METRIC_MAX_AGE_MS - 1), now)).toBe(false);
    expect(isCategoryFresh(twitch, null, now)).toBe(false);
    expect(isCategoryFresh(twitch, new Date(now + 1), now)).toBe(false);
    expect(isCategoryFresh(twitch, new Date(NaN), now)).toBe(false);
  });

  it('accepts a collection through the 35-day monthly boundary for music-monthly-listeners, then fails closed', () => {
    expect(isCategoryFresh(monthlyListeners, new Date(now), now)).toBe(true);
    expect(isCategoryFresh(monthlyListeners, new Date(now - MONTHLY_METRIC_MAX_AGE_MS), now)).toBe(true);
    expect(isCategoryFresh(monthlyListeners, new Date(now - MONTHLY_METRIC_MAX_AGE_MS - 1), now)).toBe(false);
    expect(isCategoryFresh(monthlyListeners, null, now)).toBe(false);
    expect(isCategoryFresh(monthlyListeners, new Date(now + 1), now)).toBe(false);
  });

  it('applies only to the both linked metric categories', () => {
    expect(freshnessDefinitionForPlayset('system-twitch-followers')?.id).toBe('twitch-followers');
    expect(freshnessDefinitionForPlayset(monthlyListeners.playsetId!)?.id).toBe('music-monthly-listeners');
    expect(freshnessDefinitionForPlayset('system-movies')).toBeUndefined();
    expect(isCategoryFresh(categoryDefinition('movie-rating')!, null, now)).toBe(true);
  });
});
