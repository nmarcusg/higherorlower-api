# Backend integration handoff

## Release boundary — 22 November 2026

Runtime commit `c59aa55` was deployed and verified on 22 November 2026. The owner requires all 11 categories to have real data before final handoff; that gate is **incomplete**. Seven categories have 100 real items each and are `SUPPORTED`. Both SteamSpy categories remain `DEGRADED` with 16 synthetic items each after the provider returned invalid non-JSON `tooManyConnections` responses. Both previously Metrika-backed categories are `UNAVAILABLE`: the account returned HTTP 403 for exhausted quota with a reported 1 December reset. The latest check reported exhausted quota. No paid plan was selected or stale Metrika snapshot imported. Query `/version` for the latest deployed documentation revision.

## Client configuration

API base: `https://higherorlower-api.onrender.com/api/v1`; Socket.IO base: `https://higherorlower-api.onrender.com`, default `/socket.io` path. Existing free hosting may cold-start. Show a connecting state and retry safe reads within a bounded startup window; never retry a state-changing answer with a new request ID.

Chosen browser origins: `https://higher-lower-deluxe.vercel.app`, `http://localhost:3000`, and `http://localhost:3001`. These exact origins are configured on Render. Browser HTTP room create/join and Socket.IO polling and WebSocket tests passed, with test cleanup; origin rejection was also checked over the wire. `TRUST_PROXY` remains 0: actual proxy topology and client IP behavior still need verification.

## Contract

- HTTP: [OpenAPI](openapi.yaml). Creator endpoints require the ordinary Supabase user JWT; guest solo/rooms use returned game credentials. Keep provider credentials, service-role keys and database URLs server-side.
- Multiplayer: [socket contract](SOCKET_CONTRACT.md). Lifecycle operations are HTTP; answers/resync use Socket.IO with `{sessionId, gameToken}`. Retain question/request IDs for retries, support cancellation/reconnect and terminal closure.
- Read availability and stable IDs from `GET /categories`; use the returned `playsetId`, not an inferred ID or frontend provider name. Previews omit answer values.
- Multiplayer rules versions are `pvp-speed-1.1.0`, `pvp-score-race-1.1.0`, `pvp-speed-streak-1.1.0`, and `pvp-speed-hp-1.1.0`. HP rules: start/max 100 HP; correct +10 capped at 100; wrong/timeout −25; zero eliminates.
- Shared-round modes withhold correctness until reveal; score race returns private correctness/points/score immediately. Single process only; restart cancels active matches, and terminal receipts last 30 seconds in memory.

Refresh defaults to up to 100 items for non-Metrika categories; actual counts depend on eligible results. TMDB uses bounded popular-movie pagination, and SteamSpy rating selection uses eligible titles from its activity pool rather than only the highest ratings. Multiplayer uses shuffled decks, avoiding immediate reuse while eligible alternatives remain.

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
| music-monthly-listeners | Metrika Spotify monthly-listener metric | UNAVAILABLE, quota |
| twitch-followers | DecAPI with approved Twitch roster (source change in local code only) | UNAVAILABLE; live verification pending |

Music snapshot dates are retained; importing them does not make the source newly collected. Artist imagery requiring attribution is omitted where the item contract cannot carry its credits. Metrika monthly listeners use approved identities, batches of at most 10, and no automatic retries; default 20 items costs at most two requests per successful run. DecAPI Twitch refresh uses at most 60 sequential requests, no token, and no retries. Direct connectivity timed out on 22 November; its fixture-tested replacement is not live-verified or deployed. Dry runs also call providers. The documented free quota is 100 requests/month across consumers; the latest check reported exhausted quota: https://metrika.run/docs.

The [official Twitch Get Channel Followers API](https://dev.twitch.tv/docs/api/reference/#get-channel-followers) is a possible alternative for Twitch follower totals without Metrika’s monthly quota. It requires a Twitch user access token, user OAuth authorization and token renewal, and remains subject to Twitch rate limits. The available application client ID and secret alone are insufficient; this alternative is not implemented. Spotify’s official artist endpoint does not provide the monthly-listener metric, so it does not resolve that category. No category metric has been changed.

Monthly-listener and Twitch follower collection timestamps must be available, not future, and at most 14 days old. DecAPI supplies no collection timestamp, so Twitch records request start minus 240 seconds for its two cache layers. The oldest accepted observation is persisted in category freshness. Catalog availability and direct new solo/room creation/start fail closed after expiry; already frozen matches remain intact. No provider request runs during scoring or session reads.

## Acceptance remaining

Fresh real SteamSpy, monthly-listener and Twitch follower ingestion, verification that all 11 categories have real playable content, and proxy/IP verification remain. Hosted HTTP, creator, all-mode multiplayer, HP and browser transport checks passed for runtime `c59aa55`; see [deployed verification](DEPLOYED_VERIFICATION.md). See [deployment operations](DEPLOYMENT_HANDOFF.md) for commands and secrets configuration.

Another Twitch candidate is community-hosted [DecAPI](https://github.com/Decicus/DecAPI), whose public followcount endpoint and per-minute rate-limit headers are documented. No monthly allowance is advertised in those docs, but this is not an unlimited-service guarantee. A connectivity check from the operator environment timed out on 22 November; it is not an implemented or live-verified replacement in this release.
