# Backend integration handoff

## Release boundary — 21 November 2026

The deployed baseline remains `05a9390`; this work is local and is not deployed. All 11 categories are required by the owner before final handoff. Nine passed live/snapshot adapter checks and transactional ingestion in an isolated local database. Monthly listeners and Twitch remain blocked: the supplied Metrika account returned HTTP 403 with exhausted quota, resetting 1 December 2026. No paid plan was selected and no stale metric snapshot was imported. Do not announce all 11 as playable until fresh ingestion and deployed acceptance pass.

## Client configuration

API base: `https://higherorlower-api.onrender.com/api/v1`; Socket.IO base: `https://higherorlower-api.onrender.com`, default `/socket.io` path. Existing free hosting may cold-start. Show a connecting state and retry safe reads within a bounded startup window; never retry a state-changing answer with a new request ID.

Chosen development browser origins: `http://localhost:3000` and `http://localhost:3001`, reflected in `.env.example`. These are not yet applied to Render. No verified deployed frontend origin was found; add its exact scheme/host/port once deployed, with no wildcard. Browser CORS/socket checks must pass before integration acceptance. Confirm proxy topology before setting `TRUST_PROXY`.

## Contract

- HTTP: [OpenAPI](openapi.yaml). Creator endpoints require the ordinary Supabase user JWT; guest solo/rooms use returned game credentials. Keep provider credentials, service-role keys and database URLs server-side.
- Multiplayer: [socket contract](SOCKET_CONTRACT.md). Lifecycle operations are HTTP; answers/resync use Socket.IO with `{sessionId, gameToken}`. Retain question/request IDs for retries, support cancellation/reconnect and terminal closure.
- Read availability and stable IDs from `GET /categories`; use the returned `playsetId`, not an inferred ID or frontend provider name. Previews omit answer values.
- HP rules `pvp-speed-hp-1.0.1`: start/max 100 HP; correct +10 capped at 100; wrong/timeout −25; zero eliminates. This local revision is not the currently deployed preset.
- Shared-round modes withhold correctness until reveal; score race returns private correctness/points/score immediately. Single process only; restart cancels active matches, and terminal receipts last 30 seconds in memory.

## Categories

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

Music snapshot dates are retained; importing them does not make the source newly collected. Artist imagery requiring attribution is omitted where the item contract cannot carry its credits. Metrika uses approved identities, batches of at most 10, and no automatic retries; default 20 items costs at most two requests per category per successful run. Dry runs also call providers. Current documented free quota is 100 requests/month across consumers: https://metrika.run/docs.

Metrika collection timestamps must be available, not future, and at most 14 days old. The oldest accepted observation is persisted in category freshness. Catalog availability and direct new solo/room creation/start fail closed after expiry; already frozen matches remain intact. No provider request runs during scoring or session reads.

## Acceptance remaining

Fresh Metrika ingestion for both categories, all 11 categories playable on the intended deployment, exact frontend origin configuration and browser HTTP/polling/WebSocket checks, proxy/IP verification, deployed HP regression and all-mode runner checks. The previous deployed acceptance does not cover these local changes. See [deployment operations](DEPLOYMENT_HANDOFF.md) for commands and secrets configuration.
