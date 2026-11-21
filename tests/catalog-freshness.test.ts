import { describe, expect, it } from 'vitest';
import { categoryDefinition } from '../src/catalog/definitions';
import { isCategoryFresh, METRIKA_MAX_AGE_MS, metrikaDefinitionForPlayset } from '../src/catalog/freshness';

describe('Metrika freshness policy', () => {
  const now = Date.UTC(2026, 10, 21);
  const metrika = categoryDefinition('twitch-followers')!;

  it('accepts a collection through the 14-day boundary, then fails closed', () => {
    expect(isCategoryFresh(metrika, new Date(now), now)).toBe(true);
    expect(isCategoryFresh(metrika, new Date(now - METRIKA_MAX_AGE_MS), now)).toBe(true);
    expect(isCategoryFresh(metrika, new Date(now - METRIKA_MAX_AGE_MS - 1), now)).toBe(false);
    expect(isCategoryFresh(metrika, null, now)).toBe(false);
    expect(isCategoryFresh(metrika, new Date(now + 1), now)).toBe(false);
    expect(isCategoryFresh(metrika, new Date(NaN), now)).toBe(false);
  });

  it('applies only to the linked Metrika categories', () => {
    expect(metrikaDefinitionForPlayset('system-twitch-followers')?.id).toBe('twitch-followers');
    expect(metrikaDefinitionForPlayset(categoryDefinition('music-monthly-listeners')!.playsetId!)?.id).toBe('music-monthly-listeners');
    expect(metrikaDefinitionForPlayset('system-movies')).toBeUndefined();
    expect(isCategoryFresh(categoryDefinition('movie-rating')!, null, now)).toBe(true);
  });
});
