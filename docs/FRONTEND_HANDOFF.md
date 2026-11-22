# Backend integration handoff

## Release boundary — 23 November 2026

The deployed API identifies itself at `GET /api/v1/version`. The previous accepted runtime before this handoff revision was `2dcef1d`. Query `GET /api/v1/categories` for current category availability and freshness; availability can change as provider data ages. Game data is stored in the database and sessions use frozen content. Ten of 11 categories were playable at the last confirmed catalog check; Spotify Monthly Listeners remained unavailable at that time.

## Client configuration

API base: `https://higherorlower-api.onrender.com/api/v1`; Socket.IO base: `https://higherorlower-api.onrender.com`, default `/socket.io` path. Existing free hosting may cold-start. Show a connecting state and retry safe reads within a bounded startup window; never retry a state-changing answer with a new request ID.

Chosen browser origins: `https://higher-lower-deluxe.vercel.app`, `http://localhost:3000`, and `http://localhost:3001`. These exact origins are configured on Render. Browser HTTP room create/join and Socket.IO polling and WebSocket tests passed, with test cleanup; origin rejection was also checked over the wire.

## Contract

- HTTP: [OpenAPI](openapi.yaml). Creator endpoints require the ordinary Supabase user JWT; guest solo/rooms use returned game credentials. Keep provider credentials, service-role keys and database URLs server-side.
- Multiplayer: [socket contract](SOCKET_CONTRACT.md). Lifecycle operations are HTTP; answers/resync use Socket.IO with `{sessionId, gameToken}`. Retain question/request IDs for retries, support cancellation/reconnect and terminal closure.
- Read availability and stable IDs from `GET /categories`; use the returned `playsetId`, not an inferred ID or frontend provider name. Previews omit answer values.
- Multiplayer rules versions are `pvp-speed-1.1.0`, `pvp-score-race-1.1.0`, `pvp-speed-streak-1.1.0`, and `pvp-speed-hp-1.1.0`. HP rules: start/max 100 HP; correct +10 capped at 100; wrong/timeout −25; zero eliminates.
- Shared-round modes withhold correctness until reveal; score race returns private correctness/points/score immediately. Single process only; restart cancels active matches, and terminal receipts last 30 seconds in memory.
- When creating a Score Race room, the host can send integer `matchDurationMinutes` from 1 to 15 (default 5). For Speed, Streak and HP rooms, the host can send integer `roundCount` from 5 to 30 (default 5) and `answerTimeSeconds` of 3, 5, 10 or 15 (default 15). The mode-specific fields are mutually exclusive. Read effective settings from room state; rematches inherit them.

Local refresh defaults to up to 100 items per category, except 50 for Twitch; the popular-200 preset and weekly maintenance request up to 200 for five supported categories. Actual counts depend on eligible results. YouTube ranks subscriber counts within the reviewed candidate roster, not across all YouTube channels. The Twitch roster's first 50 identities are a dated, manually reviewed seed from TwitchMetrics' November 2026 most-followed leaderboard, not a claim of a live or continuously current global top 50. TMDB uses bounded popular-movie pagination, and SteamSpy rating selection uses eligible titles from its activity pool rather than only the highest ratings. Multiplayer uses shuffled decks, avoiding immediate reuse while eligible alternatives remain.

## Categories

Hosted catalog status at verification:

| Stable ID | Data path | Hosted status |
|---|---|---|
| movie-rating | TMDB | SUPPORTED, 200 real items |
| movie-release-date | TMDB movies | SUPPORTED, 200 real items |
| movie-gross-revenue | TMDB worldwide movie revenue | SUPPORTED, 200 real items |
| game-rating | SteamSpy review positivity | SUPPORTED, 100 real items |
| game-player-count | SteamSpy previous-day peak concurrent users | SUPPORTED, 100 real items |
| game-release-date | IGDB via Twitch application credentials | SUPPORTED, 200 real items |
| youtube-subscribers | YouTube Data API public counts | SUPPORTED, 200 real items |
| music-album-count | Dated MusicBrainz snapshot, 14 October | SUPPORTED, 100 real items |
| music-album-release-date | Dated MusicBrainz snapshot, 15 October | SUPPORTED, 100 real items |
| music-monthly-listeners | Metrika Spotify monthly listeners (local source restoration; reviewed snapshot fallback) | Hosted runtime unavailable; local API results not live-verified |
| twitch-followers | DecAPI with dated top-followed Twitch roster | SUPPORTED, 50 real items |

Metrika monthly-listener imports batch at most 10 approved identities per request, wait 650 ms between requests, require fresh provider collection timestamps, and preserve existing data on failure. A reviewed file at `MONTHLY_LISTENERS_SNAPSHOT_PATH` is used only when `METRIKA_API_TOKEN` is unset; its source label and dates remain intact. See [snapshot instructions](monthly-listeners-snapshot.md). The DecAPI Twitch refresh uses at most 50 sequential public requests, matching a dated reviewed seed from TwitchMetrics' November 2026 most-followed leaderboard. It uses no token. Check the live category endpoint for current status.

Both metrics have a 14-day freshness limit. DecAPI supplies no collection timestamp, so Twitch records request start minus 240 seconds for its two cache layers. Stale or missing data prevents new solo sessions, room creation and room starts; existing frozen games remain intact. Refresh stores items in the database and each game uses its session snapshot: gameplay makes zero external provider calls, including with five concurrent players.

## Acceptance remaining

Spotify ingestion must be verified against live data before declaring all 11 categories playable. Continuous large-room connectivity remains under investigation: 30-player and 35-player tests both saw socket drops; clients recovered the finished room after reconnecting. Hosted settings creation and validation were checked on `2dcef1d`. See [deployed verification](DEPLOYED_VERIFICATION.md) and [deployment operations](DEPLOYMENT_HANDOFF.md) for commands and configuration.

Community-hosted [DecAPI](https://github.com/Decicus/DecAPI), whose public followcount endpoint and per-minute rate-limit headers are documented. No monthly allowance is advertised in those docs, but this is not an unlimited-service guarantee. Check the live category endpoint for current availability and freshness.
