# Higher or Lower — Backend API

A small, server-authoritative Node + TypeScript + Express + Socket.IO backend for
solo **Classic**/**Time Attack** and guest-room multiplayer Higher or Lower,
backed by Prisma and PostgreSQL. This is a standalone repository: it does **not**
contain or import the Next.js frontend.

- Framework: Express 4, TypeScript, Zod validation, Helmet, CORS allowlist, rate limiting, pino logging.
- Data: Supabase PostgreSQL via Prisma (catalog + four gameplay tables). Local development uses Docker PostgreSQL 16.
- Accounts: Supabase Auth (creator identity). Images: Supabase Storage in a later pass.
- Hosting: Express on Render (one persistent instance; `PORT` from the environment).
- Runtime: single-process, in-memory session runtime with a per-session command queue. No Redis.
- Socket.IO: live room attach/answer/reveal on the same HTTP server; lifecycle stays HTTP-authoritative.

> ## Unresolved frontend authority (important)
>
> Until the separate frontend migration pass, the deployed Next.js client still
> **fetches full item pools and computes results locally**. Server authority and
> answer exposure are therefore **unresolved in the deployed UI**: this backend is
> ready and authoritative, but the existing frontend is **not yet** wired to it.
> The client is also allowed to keep its own local scoring until it is migrated.
> See [`docs/FRONTEND_REFERENCE.md`](docs/FRONTEND_REFERENCE.md).

## Requirements

- Node.js 22+
- npm
- Docker (for the local PostgreSQL dev database)

## Quick start

```bash
npm ci
cp .env.example .env
docker compose up -d db          # PostgreSQL 16 on host port 5433, database higherlower_dev

npm run prisma:migrate           # create/apply migrations (dev)
npm run seed:fixtures            # idempotent synthetic starter playsets
npm run dev                      # tsx watch src/server.ts
```

Then verify:

```bash
curl -s localhost:3000/api/v1/health
curl -s localhost:3000/api/v1/ready
curl -s "localhost:3000/api/v1/playsets?limit=5"
```

Production build:

```bash
npm run build
npm start                        # node dist/server.js
```

### Synthetic vs. real data

`npm run seed:fixtures` loads `prisma/fixtures/synthetic-playsets.json`, which is
clearly labeled `"synthetic": true` and whose items are marked
`Synthetic offline fixture (not real data)`. These are fabricated values for
repeatable development and tests; they must never be presented as real data.

Live provider data is a **separate, explicit** catalog refresh:

```bash
npm run catalog:list                              # show the 11 IDs/adapters
npm run catalog:init                              # upsert catalog definitions only
npm run catalog:refresh -- --all --dry-run        # fetch + validate only
npm run catalog:refresh -- --all                  # requires provider keys as needed
npm run catalog:refresh -- --category movie-rating
npm run catalog:refresh -- --category movie-rating --force
```

`npm run import:providers` remains as an alias for `catalog:refresh --all`.
Run `catalog:init` after migrations before the first real refresh. It preserves
refresh status and existing playsets and does not load synthetic fixtures.
Refresh uses fixed provider hosts and local MusicBrainz snapshots, validates
finite numeric values, deduplicates by case-insensitive name + source year,
preserves truthful source dates, and **refuses to overwrite an existing
non-synthetic playset without `--force`**. A failed refresh records `FAILED` on
the category but leaves cached content untouched. Provider calls never run inside
session creation, scoring, or catalog reads.

## Environment variables

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | — | Runtime PostgreSQL connection (Supabase transaction pooler, or local `5433`). |
| `DIRECT_URL` | yes | — | Migration connection (Supabase session pooler/direct, or equal to `DATABASE_URL` locally). |
| `PORT` | no | `3000` | HTTP port (Render injects `PORT`). |
| `NODE_ENV` | no | `development` | `development` \| `test` \| `production`. |
| `FRONTEND_ORIGINS` | no | empty | Comma-separated CORS allowlist. Empty allows non-browser clients. |
| `GAME_TOKEN_TTL_DAYS` | no | `7` | Guest solo game token lifetime. |
| `RATE_LIMIT_WINDOW_MS` | no | `60000` | Rate-limit window. |
| `RATE_LIMIT_MAX` | no | `300` | Global requests per window per IP. |
| `RATE_LIMIT_SESSION_MAX` | no | `20` | `POST /sessions` per window per IP. |
| `RATE_LIMIT_ANSWER_MAX` | no | `600` | Answer submissions per window per IP. |
| `LOG_LEVEL` | no | `info` | pino level. |
| `TRUST_PROXY` | no | `0` | Trusted proxy hops (`1` only after confirming one trusted proxy hop). |
| `SOCKET_MAX_CONNECTIONS_PER_IP` | no | `50` | Concurrent Socket.IO connections per IP. |
| `SOCKET_MAX_EVENTS_PER_SECOND` | no | `20` | Answer/resync commands per socket per second. |
| `BUILD_COMMIT` | no | — | Fallback deployed SHA for `GET /version` when `RENDER_GIT_COMMIT` is absent. |
| `BUILD_TIME` | no | — | Optional ISO-8601 build timestamp exposed by `GET /version`. |
| `SUPABASE_URL` | creator routes | — | Supabase project URL (public). |
| `SUPABASE_ANON_KEY` | creator routes | — | Supabase public anon/publishable key. Never the service role key. |
| `TMDB_API_KEY` | live import only | — | Required by `npm run import:providers` and for TMDB categories to report `SUPPORTED`. |
| `YOUTUBE_API_KEY` | YouTube refresh | — | YouTube Data API subscriber counts. |
| `METRIKA_API_TOKEN` | monthly-listener refresh | — | Metrika token for bounded Spotify batches; required timestamps are provider-supplied. |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | IGDB refresh | — | Twitch application credentials for IGDB game release dates. |
| `MONTHLY_LISTENERS_SNAPSHOT_PATH` | monthly-listener fallback | — | Reviewed local Spotify snapshot used only when `METRIKA_API_TOKEN` is unset; see [instructions](docs/monthly-listeners-snapshot.md). |
| `RAWG_API_KEY`, `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | no | — | Parsed legacy settings; current catalog adapters do not use them. |

Environment is validated with Zod at startup; errors are redacted and never echo
secret values. Credentials are never written to git or logs.

## Scripts

| Script | Purpose |
| --- | --- |
| `dev` | Watch-mode dev server (`tsx watch src/server.ts`). |
| `build` | Compile to `dist/` (`tsc -p tsconfig.build.json`). |
| `typecheck` | `tsc --noEmit` over sources, Prisma scripts and tests. |
| `start` | Run the compiled server (`node dist/server.js`). |
| `test` / `test:watch` | Vitest. |
| `prisma:migrate` | `prisma migrate dev` (development). |
| `prisma:deploy` | `prisma migrate deploy` (release step). |
| `prisma:generate` | Regenerate the Prisma client. |
| `seed:fixtures` | Idempotently upsert the four synthetic system playsets and 11 catalog rows. |
| `catalog:list` | Print the 11 category IDs, providers and linked playsets. |
| `catalog:init` | Idempotently upsert catalog definitions without playsets or fixtures. |
| `catalog:refresh` | Explicit per-category or `--all` provider refresh with dry-run/force. |
| `import:providers` | Backward-compatible alias for `catalog:refresh --all`. |
| `verify:deployed` | Cold-start-aware deployed HTTP verification, including build identity. |
| `verify:creator` | Optional deployed creator CRUD smoke check using a designated Supabase test account. |
| `multiplayer:run` | Node multi-client HTTP/Socket.IO runner (no frontend required). |
| `cleanup:records` | Scoped terminal-session cleanup; dry-run by default, `--apply` to delete. |

## Database schema

Committed migrations (`prisma/migrations`) create the catalog plus four gameplay tables:

- `categories` — 11 stable catalog IDs, domain/value kind, metric name/unit, provider key/metric/URL, provenance, optional logical `playsetId` (**no foreign key**), refresh status/freshness, sort order. Availability is computed, not stored.
- `playsets` — id, `creatorId` (nullable scalar, null for system sets; **no foreign key** — owner values are Supabase user ids stored as text), title, description, metricName, metricUnit, visibility (`PUBLIC|UNLISTED|PRIVATE`), status (`DRAFT|PUBLISHED|ARCHIVED`), revision, timestamps; indexes on `(visibility, status)` and `(creatorId)` (the owner index backs `GET /me/playsets`).
- `playset_items` — id, playsetId FK, name, numeric `value`, `displayValue`, optional `imageUrl`, `sourceLabel`, optional `sourceYear`, `sortOrder`; index on `playsetId`.
- `game_sessions` — id, playsetId FK, mode (`CLASSIC|TIME_ATTACK|PVP_SPEED|PVP_SCORE_RACE|PVP_SPEED_STREAK|PVP_SPEED_HP`), kind (`SOLO|ROOM`), status (`LOBBY|RUNNING|FINALIZING|FINISHED|CANCELLED`), rulesVersion, immutable `snapshot` JSON, hostActorId, hostTokenHash, credentialExpiresAt, optional unique roomCode, `settings` JSON, timestamps, startedAt, finishedAt; indexes on `playsetId` and `status`.
- `game_results` — id, sessionId FK, actorId, optional userId, nickname, tokenHash, credentialExpiresAt, status, score, eliminated, maxStreak, finalHp, eliminationReason, finishedAt; **unique `(sessionId, actorId)`**; indexes on `sessionId` and `tokenHash`.

No profiles, answers, rounds, rankings or guest-account tables.

## HTTP API (`/api/v1`)

| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | Process health. |
| GET | `/ready` | none | Bounded `SELECT 1`; `503` when the DB is unavailable. No secrets. |
| GET | `/version` | none | Safe build identity: service, version, commit, build time, Node version, environment. No auth, `Cache-Control: no-store`. |
| GET | `/categories` | none | All 11 backend-owned categories with provider, provenance, freshness and computed availability. |
| GET | `/categories/:id` | none | Category metadata plus up to 5 safe preview items (no numeric values). |
| POST | `/rooms` | none | Guest creates a lobby from an eligible published set; returns a one-time room game token. |
| POST | `/rooms/join` | none | Join a lobby by 6-character code + nickname. |
| GET | `/rooms/:id` | room game token | Safe room state; same token reconnects as the same participant. |
| GET | `/rooms/:id/results` | room game token | Safe room results/standings. |
| POST | `/rooms/:id/start` | host game token | Host starts a lobby with ≥2 active players. |
| POST | `/rooms/:id/leave` | room game token | Leave; pregame host departure transfers ownership when another player remains; active host leave cancels. |
| POST | `/rooms/:id/kick` | host game token | Remove a participant and revoke that credential. |
| POST | `/rooms/:id/end` | host game token | End/cancel the room; idempotent, retains rows and host retained-read access. |
| GET | `/playsets` | none | Published, public playset metadata, paginated (max page size 50). |
| GET | `/playsets/:id` | none | Safe metadata + previews (no numeric answer values). |
| POST | `/sessions` | rate-limited | Guest solo create `{playsetId, mode}` → `{sessionId, gameToken, state}`. |
| GET | `/sessions/:id` | bearer token | Authoritative state. |
| POST | `/sessions/:id/answers` | bearer token | `{questionId, choice, requestId}`. |
| POST | `/sessions/:id/end` | bearer token | Idempotent stop. |
| GET | `/sessions/:id/results` | bearer token | Member-only finalized results (or `FINALIZING`). |
| GET | `/me/playsets` | creator bearer | List the caller's own sets (any status/visibility), paginated. |
| POST | `/me/playsets` | creator bearer | Create a `PRIVATE` draft; `items` optional (defaults to an empty draft). |
| GET | `/me/playsets/:id` | creator bearer | Owner detail **including numeric values**. |
| PUT | `/me/playsets/:id` | creator bearer | Full replacement; reverts the set to `DRAFT`. Requires `items` + `expectedRevision`. |
| POST | `/me/playsets/:id/publish` | creator bearer | Publish `PUBLIC`/`UNLISTED` (5–200 items, ≥2 distinct values). |
| POST | `/me/playsets/:id/unpublish` | creator bearer | Return a published set to `DRAFT`. |
| POST | `/me/playsets/:id/archive` | creator bearer | Archive (idempotent; **no rows are deleted**). |

Errors are always safe: `{ code, message, requestId }` with `400/401/403/404/409/413/429/500`.
Request bodies are validated with `.strict()` Zod schemas that reject unknown
authority fields (for example `score`).

### Request-body byte caps (distinct from field/item limits)

Two independent byte caps apply to raw request bodies, per route family — these
are **not** the same as the per-field string lengths or the 200-item limit in the
creator schemas:

- **Creator routes** (`/me/playsets*`): **128 KiB** (`128 * 1024 = 131072` bytes),
  so a full 200-item payload fits. Exceeding it returns `413`
  (`PAYLOAD_TOO_LARGE`).
- **All other routes**: **32 KiB** (`32 * 1024 = 32768` bytes). Exceeding it
  returns `413` (`PAYLOAD_TOO_LARGE`).

Owner-scoped creator routes also apply a per-creator rate limiter keyed by the
verified `creatorId` (plus an IPv6-safe IP component).

### Build identity

`GET /api/v1/version` is unauthenticated and returns only non-secret values:

```json
{
  "service": "higher-or-lower-api",
  "version": "0.1.0",
  "commit": "9f04eb27411a3080fb873d0d4e3a6aef21f27550",
  "commitShort": "9f04eb2",
  "builtAt": null,
  "node": "v22.11.0",
  "environment": "production"
}
```

- `RENDER_GIT_COMMIT` is preferred; `BUILD_COMMIT` is the fallback when the host
  does not provide it. An empty `BUILD_COMMIT` is treated as unset.
- `BUILD_TIME` is optional and is normalized to ISO-8601; an invalid value
  becomes `null` rather than the current time.
- An absent or malformed commit reports `"unknown"` / `null`, never a fabricated
  SHA.
- The endpoint never reads or serializes database URLs, Supabase/provider keys,
  tokens, or an environment dump.

## Category catalog

See [frontend integration handoff](docs/FRONTEND_HANDOFF.md) for the current release boundary and client contract.

`GET /api/v1/categories` is the backend-owned menu of 11 stable category IDs:
movie rating/date/gross, game rating/player count/date, YouTube subscribers,
Twitch followers, and music album count/monthly listeners/release date.
Definitions live in `src/catalog/definitions.ts`; refresh freshness/status lives
in the `categories` table. All 11 IDs have an adapter wired in source; this does
not establish that all 11 have playable real data in a particular environment.
They use TMDB, SteamSpy, IGDB, YouTube, local MusicBrainz, Metrika for Spotify monthly listeners (with an explicitly configured reviewed-snapshot fallback), and DecAPI.

Refresh defaults to up to 100 items per category. Metrika monthly-listener refreshes batch at most 10 approved Spotify identities per request and require a provider collection timestamp; a configured `MONTHLY_LISTENERS_SNAPSHOT_PATH` is used only when `METRIKA_API_TOKEN` is unset. Twitch uses 50 items per refresh. DecAPI uses the first 50 owner-approved
identities, a dated seed from TwitchMetrics' November 2026 most-followed
leaderboard; see [the roster notes](src/catalog/data/README.md). TMDB
popular-movie pagination is bounded and backfills invalid or duplicate results.
SteamSpy game ratings use eligible titles with at least 50 reviews from its
activity pool, rather than selecting only the highest ratings. The hosted catalog currently has seven real 100-item categories, two degraded
SteamSpy categories with synthetic content, one unavailable category
(monthly listeners), and 50 real Twitch follower items after the scoped live refresh on 2026-11-22. All 11 real-data categories remain a release gate; see the
[frontend handoff](docs/FRONTEND_HANDOFF.md).

- `SUPPORTED` — playable real content, adapter and provider credentials present,
  and the last refresh did not fail.
- `DEGRADED` — playable, but only synthetic content, cached content without
  provider credentials, or content whose last refresh failed.
- `UNAVAILABLE` — no usable published content or a failed freshness gate.

MusicBrainz album counts and release dates come from dated snapshots collected
on 2026-10-14 and 2026-10-15 respectively, not live queries. Monthly-listener and Twitch follower metrics
must be at most 14 days old, measured from the oldest accepted source collection
time. DecAPI supplies no collection timestamp, so Twitch uses request start minus
240 seconds to account for its two documented/source cache layers. Stale or missing data prevents new solo sessions, room creation,
and room starts; existing session snapshots remain frozen. Catalog reads never
call a provider, and public previews never include numeric values.

Metrika is called only during catalog refresh, uses sequential batches of at most 10 approved Spotify identities with 650 ms between requests, and requires fresh provider `collected_at` timestamps. Failures preserve the existing playset and last successful refresh time. When `METRIKA_API_TOKEN` is unset, an explicitly configured `MONTHLY_LISTENERS_SNAPSHOT_PATH` remains available as a reviewed local fallback; snapshot provenance and observation dates are retained. See the [snapshot instructions](docs/monthly-listeners-snapshot.md). DecAPI is a public follower-count source with at most 50 sequential requests per refresh and no token. A live hosted Twitch refresh completed on 2026-11-22: the category has 50 items, all labeled with the real DecAPI source, and all 50 pass basic playability checks. Refresh it at least every 12 days to keep ahead of the 14-day freshness limit; a manual recurring reminder and scoped CLI refresh add no hosting or provider charges. See [Twitch refresh maintenance](docs/twitch-maintenance.md). Verify `/version` matches this checkout before hosted acceptance; the previous fully accepted baseline was `a5008a9`.

Catalog refresh stores items in the database, and each game uses its frozen session snapshot. Gameplay makes zero external provider calls, including with five concurrent players.

## Guest rooms

`POST /api/v1/rooms` lets a guest host any eligible published playset (PUBLIC or
direct-link UNLISTED) without an account. Creation validates eligibility and
returns a one-time opaque game token. `start` revalidates publication/visibility
and atomically freezes the current content revision; creator edits after a
successful start do not alter the active snapshot.

- Room codes use a 6-character unambiguous alphabet and are unique.
- Lobby capacity is 2–35; the host counts as a player.
- `start` requires the host and at least two active players. Join/start/leave/kick
  commands lock the session row, so concurrent joins cannot exceed capacity and
  concurrent starts cannot both win.
- Unstarted lobbies expire after 30 minutes; a periodic sweep and lazy checks
  cancel them without deleting rows.
- The same game token reconnects as the same `actorId`; it never creates a second
  membership.
- Leaving or being kicked revokes that participant's credential and runtime
  socket authority immediately. A pregame host departure transfers ownership to
  the earliest-joined connected player when another player remains; a sole-player
  lobby dissolves. Active host leave cancels the match and revokes that host.
  Host **end** cancels without revoking the host.
- Room state never includes the snapshot, token hashes or numeric comparison
  values.
- Live rounds use Socket.IO (`/socket.io`) with handshake auth
  `{ sessionId, gameToken }`. Lifecycle remains HTTP-authoritative. See
  [`docs/SOCKET_CONTRACT.md`](docs/SOCKET_CONTRACT.md).
- `PVP_SPEED` v1: 5–30 shared rounds (default 5), answer time 3, 5, 10 or 15 seconds (default 15), 3s reveal/countdown. A correct answer
  scores `100 + floor(900 * remainingMs / roundDurationMs)`; wrong/no answer
  scores 0. Acceptance is private; correctness, the right value, per-round deltas
  and standings are withheld until the synchronized reveal.
- `PVP_SCORE_RACE`: 1–15 minute race (default 5), private independent questions, +1 per
  correct, 0 for wrong, equal feedback delay; public scores only.
- `PVP_SPEED_STREAK` (`pvp-speed-streak-1.1.0`): `PVP_SPEED` timing with
  ×1.25/×1.5 multipliers at streaks 3/5; wrong/timeout resets. The original ×2
  tier at streak 8 was unreachable in a five-round match and was removed.
- `PVP_SPEED_HP`: `PVP_SPEED` timing with 100 starting/max HP, 25 damage on wrong/timeout, and 10 HP healed per correct answer (capped at 100);
  0 HP eliminates; no attacks or powerups are implemented.
- Each preset has a separate mode ID and rules version; Classic/Time Attack are
  unchanged.
- Results are saved atomically: one transaction finalizes the session and every
  active participant row (score, max streak, final HP, elimination reason) before
  `room:ended` is emitted.
- Accepted-answer receipts remain in memory for **30 seconds after terminal**
  (reveal, HP elimination, finalization or cancellation). Reusing the same
  `questionId`/`requestId` returns the original ack without changing state;
  new IDs remain rejected. Terminal sockets stay attached for the window and may
  reconnect. After receipt expiry the engine is released; lightweight finished-room
  presence remains for 30 minutes. Receipts are process-local and lost on restart.

## Providers

- **Database:** Supabase PostgreSQL through the existing Prisma layer. Prisma 6
  supports two connection strings: `url` (runtime) and `directUrl` (migrations).
- **Persistent hosting (Render):** use a **direct connection**
  (`db.<ref>.supabase.co:5432`) when the platform has IPv6 egress; otherwise use
  Supabase's **session pooler** (`...pooler.supabase.com:5432`), which is
  IPv4-reachable. Both work for runtime and migrations — the recommended default
  for a long-lived Express server.
- **Transaction pooling** (`:6543` with `?pgbouncer=true`) suits
  **serverless/short-lived, high-concurrency** clients and is **not mandatory**
  here; it cannot serve the prepared statements Prisma migrations need, so
  `DIRECT_URL` must remain the session/direct connection. Set `connection_limit=1`
  only when the client is serverless.
- Supabase requires TLS: append `sslmode=require`.
- **Local development** is unchanged: Docker PostgreSQL (`5433`) with `DIRECT_URL`
  equal to `DATABASE_URL`. Existing migrations are unaffected.
- **Creator accounts:** Supabase Auth (verification described below).
- **Catalog providers:** TMDB, SteamSpy, IGDB, YouTube, dated MusicBrainz
  snapshots, reviewed Spotify snapshots, and DecAPI are wired as described above. Configuration and fresh,
  usable content determine availability. World Bank/countries is not a category.
- **Images:** Supabase Storage is the target for playset images in a later pass; not
  implemented here.
- Appwrite and Neon are no longer target providers. No Appwrite code or dependency
  exists in this repository (only documentation previously referenced it).

## Creator authentication (Supabase Auth)

Creator identity verification lives in `src/middleware/creator-auth.ts`. The frontend
signs the creator in with Supabase Auth and sends the resulting **access token** as
`Authorization: Bearer <jwt>`. The middleware:

- Verifies it server-side with `supabase.auth.getUser(jwt)`, which asks the
  Supabase Auth server to validate the access token and return the authoritative
  user. Identity is never derived from a locally decoded token.
- **Token lifetime / revocation:** access tokens are stateless JWTs accepted until
  they expire. Signing out or revoking a session prevents new tokens and
  invalidates the refresh token, but an **already-issued access token can remain
  valid until expiry**. This middleware makes no immediate-revocation guarantee;
  if instant revocation is later required it is a separate gap (shorter
  access-token TTL, a revocation denylist, or an explicit session check).
  *Local observation:* the opt-in integration test saw the same token rejected
  immediately after `signOut()` (see [`docs/SUPABASE_TESTING.md`](docs/SUPABASE_TESTING.md));
  hosted behaviour may differ, so the guarantee stays conservative.
- Uses only the **public** anon/publishable key — no service role key.
- Derives `creatorId` solely from the verified `user.id`; it never trusts a decoded
  token or a client-supplied `creatorId`.
- Fails closed: `401` for missing/invalid/expired credentials, `429` when Supabase
  rate-limits us, `503` (`IDENTITY_PROVIDER_UNAVAILABLE`) for auth-service outages,
  and `503` (`CREATOR_AUTH_UNAVAILABLE`) when unconfigured.
- Never logs the token.

Creator credentials stay separate from guest game tokens even though both use the
`Authorization` header: a game token is 64-character opaque hex, a Supabase token is
a compact JWS, and each middleware accepts only its own shape. Guest solo (and future
lobby create/join) remain **account-free**.

The middleware is mounted on the owner-scoped creator routes at
`/api/v1/me/playsets` (see `src/playsets/creator-routes.ts`). Those routes apply,
in order: `requireCreator` → a dedicated **128 KiB** JSON parser → a per-creator
rate limiter keyed by the verified `creatorId`. Numeric item values are authoring
input and are returned **only** on owner endpoints; the public playset payloads
remain value-free.

## Security model

- `POST /sessions` issues a 256-bit cryptographically random opaque token, returned
  **once**. Only `sha256(token)` is stored (`hostTokenHash` and the result `tokenHash`).
- Clients send `Authorization: Bearer <token>` for state, answers, end and results.
- Wrong-session credentials return `403`; missing/invalid/expired credentials return `401`.
- The hidden right-hand value, `correctChoice`, future deck, seed and snapshot are
  never serialized to a client response.

## Gameplay rules (server-authoritative)

| Rule | Classic | Time Attack |
| --- | --- | --- |
| Start | Score 0; shuffled chained pairs. | Score 0; 60 s. |
| Correct | +1 credited at acceptance; reveal then advance. | +1 and +3 s, remaining capped at 999 s, credited at acceptance; reveal then advance. |
| Wrong | Reveal, then terminal. | −5 s clamped at 0; continue if time remains. |
| Reveal | 1500 ms. | 800 ms correct; 400 ms wrong. Countdown continues. |
| End | First wrong answer or explicit stop. | Expiry or explicit stop. |
| Deck / replay | Right becomes left; recycle spent items; replay is a fresh session. | Same chained deck; fresh-session replay. |

Deadlines are the source of truth: `remainingMs = max(0, expiresAt - now)` is
recomputed at processing time; no per-tick counter decrements. Answers at or after
`expiresAt` are rejected; a valid answer accepted strictly before expiry counts even
if expiry happens during reveal. Duplicate answers are idempotent per `requestId`.

## Deployment (Render)

Operational details for migrations, env vars, CORS/socket config, restart
behavior, cleanup, limits, diagnostics and the handoff runner live in
[`docs/DEPLOYMENT_HANDOFF.md`](docs/DEPLOYMENT_HANDOFF.md).

- Express runs as one persistent Render web service; the runtime is single-process
  and in-memory (no Redis, no scale-out).
- Binding/port: the server listens on `env.port` via `app.listen(env.port)` in
  `src/server.ts` (Render injects `PORT`); Node binds all interfaces. Do not
  hard-code the port or bind to `localhost`.
- Proxy: Render terminates TLS at its proxy and forwards `X-Forwarded-For`. Set
  `TRUST_PROXY=1` **only after confirming a single trusted proxy hop** (an
  edge/CDN in front changes the hop count). Never use `true` — trusting any
  client-supplied header can defeat per-IP rate limiting. `TRUST_PROXY=0` (the
  default) is the safe local value.
- Readiness: point the platform health check at `GET /api/v1/ready` (bounded DB
  `SELECT 1`; `503` when the database is unavailable). `GET /api/v1/health` is a
  liveness probe.
- Migrations (**Render Free has no pre-deploy command**): run `npm run
  prisma:deploy` (`prisma migrate deploy`, present in `package.json`) as a
  **controlled external step** from CI or a trusted machine with `DIRECT_URL` set,
  or add an explicit startup command such as
  `prisma migrate deploy && node dist/server.js`. Use only `migrate deploy`
  against the hosted database — never `prisma migrate dev`, `prisma db push`, and
  never `seed:fixtures`.
- CORS: set `FRONTEND_ORIGINS` to the deployed frontend origin(s).
- Secrets: `DATABASE_URL`, `DIRECT_URL` and, for creator routes,
  `SUPABASE_URL`/`SUPABASE_ANON_KEY` are backend-only environment variables. The anon
  key is public; database URLs and any service keys must never reach the browser or
  logs.

## Verification

```bash
npm ci && npm run typecheck && npm run test && npm run build
docker compose up -d db && npm run prisma:migrate && npm run seed:fixtures
curl -s localhost:$PORT/api/v1/health; curl -s localhost:$PORT/api/v1/ready
```

- `npm run test` runs pure engine/runtime tests with no database, and skips the
  API/DB integration suite automatically when `DATABASE_URL` is not explicitly
  set. Vitest pins an absent URL to an empty value so Prisma cannot silently
  activate these suites by loading `.env` during imports.
- The API/DB suites require an explicitly supplied disposable PostgreSQL
  connection with committed migrations applied. They seed and delete test data;
  never point them at a shared development or hosted database. Merely having a
  database URL in `.env` does not opt in.
- `npm run test:supabase` runs the **real local Supabase** integration suite
  (Docker + the pinned CLI required). It is opt-in and separate from `npm test`.
  See [`docs/SUPABASE_TESTING.md`](docs/SUPABASE_TESTING.md).
- Hosted project checks load `.env.cloud`: `npm run cloud:check` (read-only),
  `npm run test:cloud`, `npm run cloud:auth` (Auth-only). See
  [`docs/SUPABASE_CLOUD_VERIFICATION.md`](docs/SUPABASE_CLOUD_VERIFICATION.md).
- `npm run verify:deployed -- --base <url>` exercises the **deployed** API
  end-to-end (Classic/Time Attack flows, hidden answers, retries, CORS, limits,
  build identity). Use `--cold-start-timeout-ms` for Render free-instance
  spin-up and `--expect-commit <sha>` to prove which commit is live.
  See [`docs/DEPLOYED_VERIFICATION.md`](docs/DEPLOYED_VERIFICATION.md). Entry
  points honour `ENV_FILE` (e.g. `ENV_FILE=<target-env-file> npm run catalog:init`)
  so a separately approved target can be selected without changing `.env`.
  Synthetic fixture seeding is reserved for isolated local/staging databases.
- `npm run verify:creator -- --base <url>` optionally proves the hosted creator
  CRUD flow with the designated Supabase test account in `.env.cloud`. It is
  skipped explicitly when those credentials are absent; it is never replaced by
  a production test-login route.
- `npm run multiplayer:run -- --base <url> [--players 2..8] [--mode PVP_SPEED|PVP_SCORE_RACE|PVP_SPEED_STREAK|PVP_SPEED_HP]`
  demonstrates multiplayer with real HTTP + Socket.IO clients and no frontend.
  Add `--smoke` to stop after the first reveal/answer.

### Known limitations / missing configuration

- `DATABASE_URL` is required to create migrations, seed and run the API/DB suite.
- TMDB, IGDB and YouTube refreshes require their respective credentials;
  SteamSpy, DecAPI and local snapshots do not. Offline/CI tests use
  injected fake fetches, never real provider calls.
- No hosted-environment verification is claimed here; checks were run against the
  local Docker PostgreSQL instance only.
- `DIRECT_URL` is required by `prisma migrate`/`prisma validate`; for local
  development set it equal to `DATABASE_URL`.
- `SUPABASE_URL` and `SUPABASE_ANON_KEY` are required only once creator routes are
  mounted; until then the creator middleware fails closed.
- Tracked dependency advisories in [`docs/dependency-advisories.md`](docs/dependency-advisories.md)
  are release blockers.
- **Immediate revocation is not provided:** Supabase access tokens are accepted
  until expiry (see Creator authentication); closing that gap is out of scope.
- **Render Free has no pre-deploy command**; run migrations as an external
  controlled step or an explicit startup command (see Deployment).
- `playsets.creatorId` is a nullable scalar with **no foreign key** (owner values
  are Supabase user ids stored as text); owner lookups are backed by the
  `playsets_creatorId_idx` index.

## Read-only match viewers and connection policy

Join with `POST /api/v1/rooms/spectate` (`code`, `nickname`). There are 10 spectator
slots separate from 35 player slots. Viewers receive only standings, mode stats,
connection status and phase deadlines; never questions or answers. They cannot
answer or control the room.

A player's first and second confirmed connection losses during RUNNING produce
warnings and allow the player to reconnect and continue. The third forfeits that
match and returns the player to a read-only view on reconnect. Timers/normal penalties continue; no global
pause or automatic timeout forgiveness is added. Rematches reset player counters.
Multi-player pregame host succession is immediate; postmatch host absence still
has a 30-second grace. Permanent spectators are never host candidates.
