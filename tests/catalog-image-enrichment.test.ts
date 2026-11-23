import { describe, expect, it } from 'vitest';
import { buildProviderDataset, type FetchLike } from '../src/catalog/adapters';
import { preserveTwitchImages } from '../src/catalog/refresh';

describe('catalog image enrichment', () => {
  it('preserves a vetted Twitch avatar when a forced refresh has no replacement image', () => {
    const result = preserveTwitchImages(
      [{ name: 'Streamer A', value: 123, imageUrl: null, sourceYear: null }],
      [
        { name: 'Streamer A', imageUrl: 'https://static-cdn.jtvnw.net/old.png', sourceYear: null },
        { name: 'Streamer B', imageUrl: 'https://evil.example/track.png', sourceYear: null },
      ],
    );
    expect(result[0]?.imageUrl).toBe('https://static-cdn.jtvnw.net/old.png');
  });

  it('adds validated Twitch Helix avatars to DecAPI follower records', async () => {
    const fetch = (async (input: string) => {
      if (input.includes('/followcount/')) return { ok: true, status: 200, text: async () => '12345', json: async () => ({}) };
      if (input.includes('oauth2/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'test-token' }) };
      if (input.includes('/helix/users?')) {
        const logins = new URL(input).searchParams.getAll('login');
        return { ok: true, status: 200, json: async () => ({ data: logins.map((login) => ({ login, profile_image_url: `https://static-cdn.jtvnw.net/${login}.png` })) }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }) as FetchLike;

    const result = await buildProviderDataset('twitch-followers', {
      fetch, timeoutMs: 500, maxItems: 2, twitchClientId: 'client-id', twitchClientSecret: 'client-secret', cache: new Map(),
    });

    expect(result.items).toHaveLength(2);
    expect(result.items.map((item) => item.imageUrl)).toEqual([
      'https://static-cdn.jtvnw.net/kaicenat.png',
      'https://static-cdn.jtvnw.net/ibai.png',
    ]);
  });
});
