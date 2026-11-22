# Backend integration handoff

## Release boundary — 22 November 2026

The deployed baseline remains `05a9390`; this work is local and is not deployed. All 11 categories are required by the owner before final handoff. Nine passed live/snapshot adapter checks and transactional ingestion in an isolated local database. Monthly listeners and Twitch remain unverified: the supplied Metrika account previously returned HTTP 403 with exhausted quota and a reported reset of 1 December 2026. Remaining quota is unknown and access must be rechecked. No paid plan was selected and no stale metric snapshot was imported. Do not announce all 11 as playable until fresh ingestion and deployed acceptance pass.

## Client configuration

API base: `https://higherorlower-api.onrender.com/api/v1`; Socket.IO base: `https://higherorlower-api.onrender.com`, default `/socket.io` path. Existing free hosting may cold-start. Show a connecting state and retry safe reads within a bounded startup window; never retry a state-changing answer with a new request ID.

Chosen browser origins: `https://higher-lower-deluxe.vercel.app`, `http://localhost:3000`, and `http://localhost:3001`. The production origin was observed in a browser; these settings still need to be verified on Render. Use exact origins with no wildcard. Browser CORS/socket checks must pass before integration acceptance. Confirm proxy topology before setting `TRUST_PROXY`.

## Contract

- HTTP: [OpenAPI](openapi.yaml). Creator endpoints require the ordinary Supabase user JWT; guest solo/rooms use returned game credentials. Keep provider credentials, service-role keys and database URLs server-side.
- Multiplayer: [socket contract](SOCKET_CONTRACT.md). Lifecycle operations are HTTP; answers/resync use Socket.IO with `{sessionId, gameToken}`. Retain question/request IDs for retries, support cancellation/reconnect and terminal closure.
- Read availability and stable IDs from `GET /categories`; use the returned `playsetId`, not an inferred ID or frontend provider name. Previews omit answer values.
- Multiplayer rules versions are `pvp-speed-1.1.0`, `pvp-score-race-1.1.0`, `pvp-speed-streak-1.1.0`, and `pvp-speed-hp-1.1.0`. HP rules: start/max 100 HP; correct +10 capped at 100; wrong/timeout −25; zero eliminates. This local revision is not the currently deployed preset.
- Shared-round modes withhold correctness until reveal; score race returns private correctness/points/score immediately. Single process only; restart cancels active matches, and terminal receipts last 30 seconds in memory.

Local refresh now defaults to up to 100 items for non-Metrika categories; actual counts depend on eligible results and a refresh is required to update stored content. TMDB uses bounded popular-movie pagination, and SteamSpy rating selection uses eligible titles from its activity pool rather than only the highest ratings. Multiplayer uses shuffled decks, avoiding immediate reuse while eligible alternatives remain.

## Categories

The counts below are from the earlier 20-item local ingestion checks, not evidence that the new default pools have been imported.

| Stable ID | Data path | Local ingestion verification |
|---|---|---|
| movie-rating | TMDB | 19 items |
| movie-release-date | TMDB movies | 20 items |
| movie-gross-revenue | TMDB worldwide movie revenue | 15 items |
| game-rating | SteamSpy review positivity | 20 items |
| game-player-count | SteamSpy previous-day peak concurrent users | 20 items |
| game-release-date | IGDB via Twitch application credentials | 20 items |
| youtube-subscribers | YouTube Data API public counts | 20 items |
| music-album-count | Dated MusicBrainz snapshot, 14 October | 20 items |
| music-album-release-date | Dated MusicBrainz snapshot, 15 October | 20 items |
| music-monthly-listeners | Metrika Spotify monthly-listener metric | blocked by account quota |
| twitch-followers | Metrika with approved Twitch roster | blocked by account quota |

Music snapshot dates are retained; importing them does not make the source newly collected. Artist imagery requiring attribution is omitted where the item contract cannot carry its credits. Metrika uses approved identities, batches of at most 10, and no automatic retries; default 20 items costs at most two requests per category per successful run. Dry runs also call providers. The documented free quota is 100 requests/month across consumers; remaining quota is unknown: https://metrika.run/docs.

The [official Twitch Get Channel Followers API](https://dev.twitch.tv/docs/api/reference/#get-channel-followers) is a possible alternative for Twitch follower totals without Metrika’s monthly quota. It requires a Twitch user access token, user OAuth authorization and token renewal, and remains subject to Twitch rate limits. The available application client ID and secret alone are insufficient; this alternative is not implemented. Spotify’s official artist endpoint does not provide the monthly-listener metric, so it does not resolve that category. No category metric has been changed.

Metrika collection timestamps must be available, not future, and at most 14 days old. The oldest accepted observation is persisted in category freshness. Catalog availability and direct new solo/room creation/start fail closed after expiry; already frozen matches remain intact. No provider request runs during scoring or session reads.

## Acceptance remaining

Fresh Metrika ingestion for both categories, all 11 categories playable on the intended deployment, exact frontend origin configuration and browser HTTP/polling/WebSocket checks, proxy/IP verification, deployed HP regression and all-mode runner checks. The previous deployed acceptance does not cover these local changes. See [deployment operations](DEPLOYMENT_HANDOFF.md) for commands and secrets configuration.
