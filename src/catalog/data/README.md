# Imported frontend catalog inputs

Copied byte-for-byte from `tjbriza/HigherLower`, `origin/dev` commit `34f9c4efa5aa76c2d8643e902c2797da3c2787c0`, under `lib/api/data/`. These are public identity inputs and dated MusicBrainz snapshots; no Metrika metric snapshot was copied. Imported metrics retain their source dates. Provider credentials are not part of these files.

Artist images requiring credits are not exposed by adapters where the backend item contract cannot preserve attribution. Twitch avatars are optional approved CDN URLs.

| File | SHA-256 |
|---|---|
| `album-release-date.snapshot.json` | `3e9f9ddb86ade9de56b5ae053659672b189c92b2316730014f048f9ff20348d3` |
| `artist-album-counts.snapshot.json` | `f601ec4f891b7d1c539890def29796cbd786f170dd0a8efc579c4c792b75bfe6` |
| `music-spotify-identities.json` | `d09d2c5b59d8e5f1f745bdee64e96a9c703d77d69ee0847ef68758ce97b3ea77` |
| `twitch-avatar-images.json` | `735f2599d6fbba76c45b7022f721fa68b421f050cb0c397474593bddfacff13d` |
| `twitch-owner-review-roster.json` | `2e0ac7bba9251333368bd88ea4974cc2193921086ac25f1ca4f2525df9d4f6a1` |
| `youtube-channel-catalog.json` | `e1c9b746232b9f99256d7e8b474f72cb6b31966da752e0387f2e00cff0a5cfc3` |

The Twitch roster keeps its 196 owner-approved identities and four rejected
records. Its first 50 approved entries are a dated seed reviewed from
[TwitchMetrics' most-followed leaderboard](https://www.twitchmetrics.net/channels/follower)
on 2026-11-22. Each login was taken from the channel profile link behind that
leaderboard row. `seedRank` records that page's displayed order. This seed is a
historical review input, not an automatically refreshed or guaranteed-current
global top-50 list. DecAPI refreshes use these first 50 approved identities.
