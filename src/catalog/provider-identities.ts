import identities from './data/music-spotify-identities.json';
import roster from './data/twitch-owner-review-roster.json';
import avatars from './data/twitch-avatar-images.json';

type Category = 'music-monthly-listeners' | 'twitch-followers';
type Identity = { identifier: string; name: string; imageUrl: string | null };
export class ProviderIdentityError extends Error {}

/** Validated, owner-approved public identities only; historical metric snapshots are never read. */
export function approvedMetricIdentities(category: Category): Identity[] {
  let rows: Identity[];
  if (category === 'music-monthly-listeners') {
    const approved = identities.records.filter((row) => row.approved);
    if (identities.version !== 1 || approved.length !== 236 || approved.some((row) => !row.mbid || !row.name.trim() || !row.spotifyArtistId || !/^[A-Za-z0-9]{22}$/.test(row.spotifyArtistId)) || new Set(approved.map(row => row.mbid)).size !== approved.length) throw new ProviderIdentityError('Provider identity catalog is invalid.');
    // The backend item contract has no field for the Commons image attribution.
    rows = approved.map(row => ({ identifier: row.spotifyArtistId!, name: row.name, imageUrl: null }));
  } else {
    const approved = roster.items.filter(row => row.status === 'ownerApproved');
    if (roster.version !== 1 || approved.length !== 196 || approved.some(row => !/^[a-z0-9_]{1,25}$/.test(row.login) || row.id !== `twitch:${row.login}` || !row.displayLabel.trim())) throw new ProviderIdentityError('Provider identity catalog is invalid.');
    const entries: Record<string, { login: string; profileImageUrl: string }> = avatars.entries;
    rows = approved.map(row => {
      const avatar = entries[row.login];
      let imageUrl: string | null = null;
      if (avatar?.login === row.login) {
        try { const url = new URL(avatar.profileImageUrl); if (url.protocol === 'https:' && url.hostname === 'static-cdn.jtvnw.net') imageUrl = url.href; } catch { /* optional image */ }
      }
      return { identifier: row.login, name: row.displayLabel, imageUrl };
    });
  }
  if (new Set(rows.map(row => row.identifier)).size !== rows.length || new Set(rows.map(row => row.name.toLowerCase())).size !== rows.length) throw new ProviderIdentityError('Provider identity catalog is invalid.');
  return rows;
}
