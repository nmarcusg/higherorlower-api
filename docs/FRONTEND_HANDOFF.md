# Backend integration handoff

## Release boundary — 22 November 2026

This revision removes Metrika from runtime refreshes. Verify the hosted revision with `/version`; the previous fully accepted baseline was `a5008a9`. Replacement data-source availability remains unverified. The all-11-real-content gate remains **incomplete**: seven categories have 100 real items each and are `SUPPORTED`, two SteamSpy categories are `DEGRADED` with 16 synthetic items each after invalid `tooManyConnections` responses, and monthly listeners and Twitch followers are `UNAVAILABLE`. Query `/version` to verify the deployed revision.

## Client configuration

API base: `https://higherorlower-api.onrender.com/api/v1`; Socket.IO base: `https://higherorlower-api.onrender.com`, default `/socket.io` path. Existing free hosting may cold-start. Show a connecting state and retry safe reads within a bounded startup window; never retry a state-changing answer with a new request ID.

Chosen browser origins: `https://higher-lower-deluxe.vercel.app`, `http://localhost:3000`, and `http://localhost:3001`. These exact origins are configured on Render. Browser HTTP room create/join and Socket.IO polling and WebSocket tests passed, with test cleanup; origin rejection was also checked over the wire. `TRUST_PROXY` remains 0: actual proxy topology and client IP behavior still need verification.

## Contract

- HTTP: [OpenAPI](openapi.yaml). Creator endpoints require the ordinary Supabase user JWT; guest solo/rooms use returned game credentials. Keep provider credentials, service-role keys and database URLs server-side.
- Multiplayer: [socket contract](SOCKET_CONTRACT.md). Lifecycle operations are HTTP; answers/resync use Socket.IO with `{sessionId, gameToken}`. Retain question/request IDs for retries, support cancellation/reconnect and terminal closure.
- Read availability and stable IDs from `GET /categories`; use the returned `playsetId`, not an inferred ID or frontend provider name. Previews omit answer values.
- Multiplayer rules versions are `pvp-speed-1.1.0`, `pvp-score-race-1.1.0`, `pvp-speed-streak-1.1.0`, and `pvp-speed-hp-1.1.0`. HP rules: start/max 100 HP; correct +10 capped at 100; wrong/timeout −25; zero eliminates.
- Shared-round modes withhold correctness until reveal; score race returns private correctness/points/score immediately. Single process only; restart cancels active matches, and terminal receipts last 30 seconds in memory.

Local refresh defaults to up to 100 items per category, except 60 for Twitch; actual counts depend on eligible results. TMDB uses bounded popular-movie pagination, and SteamSpy rating selection uses eligible titles from its activity pool rather than only the highest ratings. Multiplayer uses shuffled decks, avoiding immediate reuse while eligible alternatives remain.

## Categories

Hosted catalog status at verification:

| Stable ID | Data path | Hosted status |
|---|---|---|
| movie-rating | TMDB | SUPPORTED, 100 real items |
| movie-release-date | TMDB movies | SUPPORTED, 100 real items |
| movie-gross-revenue | TMDB worldwide movie revenue | SUPPORTED, 100 real items |
| game-rating | SteamSpy review positivity | DEGRADED, 16 synthetic items |
| game-player-count | SteamSpy previous-day peak concurrent users | DEGRADED, 16 synthetic items |
| game-release-date | IGDB via Twitch application credentials | SUPPORTED, 100 real items |
| youtube-subscribers | YouTube Data API public counts | SUPPORTED, 100 real items |
| music-album-count | Dated MusicBrainz snapshot, 14 October | SUPPORTED, 100 real items |
| music-album-release-date | Dated MusicBrainz snapshot, 15 October | SUPPORTED, 100 real items |
| music-monthly-listeners | Reviewed local Spotify snapshot (local replacement) | UNAVAILABLE; no reviewed snapshot |
| twitch-followers | DecAPI with approved Twitch roster (source change in local code only) | UNAVAILABLE; live verification pending |

Music snapshot dates are retained; importing them does not make the source newly collected. The monthly-listener replacement reads an operator-reviewed file from `MONTHLY_LISTENERS_SNAPSHOT_PATH`, defaults to 100 items and makes zero API calls. No reviewed file has been provided, and Spotify's public UI was unreachable. See [snapshot instructions](monthly-listeners-snapshot.md). The DecAPI Twitch replacement uses at most 60 sequential public requests, no token and no retries. Connectivity timed out on 22 November, so it remains unverified. Neither replacement requires a Metrika token in this runtime.

Both metrics have a 14-day freshness limit. DecAPI supplies no collection timestamp, so Twitch records request start minus 240 seconds for its two cache layers. Stale or missing data prevents new solo sessions, room creation and room starts; existing frozen games remain intact. Refresh stores items in the database and each game uses its session snapshot: gameplay makes zero external provider calls, including with five concurrent players.

## Acceptance remaining

Fresh real SteamSpy, monthly-listener and Twitch follower ingestion, verification that all 11 categories have real playable content, and proxy/IP verification remain. Hosted HTTP, creator, all-mode multiplayer, HP and browser transport checks passed for runtime `c59aa55`; see [deployed verification](DEPLOYED_VERIFICATION.md). See [deployment operations](DEPLOYMENT_HANDOFF.md) for commands and secrets configuration.

Community-hosted [DecAPI](https://github.com/Decicus/DecAPI), whose public followcount endpoint and per-minute rate-limit headers are documented. No monthly allowance is advertised in those docs, but this is not an unlimited-service guarantee. A connectivity check from the operator environment timed out on 22 November; the local replacement is not live-verified or deployed.
