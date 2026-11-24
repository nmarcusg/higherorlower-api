# Deployment and Backend Handoff

This is the operational contract for the current backend. It covers the HTTP and
Socket.IO service, migrations, environment, restart behavior, cleanup, limits,
diagnostics and the multi-client runner.

## 1. Runtime shape

- One Node 22 + Express + Socket.IO process per deployment.
- One PostgreSQL database via Prisma.
- Solo sessions and live rooms are in-memory; membership, snapshots, terminal
  status and results are persisted.
- **Do not run multiple instances behind a load balancer.** The current design has
  no Redis Socket.IO adapter or cross-instance room coordination. Avoid overlapping
  serving processes during releases as well; drain active games and use a
  single-process replacement, accepting downtime if necessary.
- Images remain out of scope; no upload endpoint is provided.

## 2. Release sequence

```bash
npm ci
npx prisma migrate deploy      # controlled release step, forward-only
npm run build
npm start
```

- `npm run seed:fixtures` is for isolated local/staging databases only. It
  upserts fixed playset and item IDs and can overwrite matching rows; inspect
  the target and IDs first. Never run it against a production content database.
- After migrations, run `npm run catalog:init` against the intended database
  before the first provider refresh. It upserts catalog definitions only,
  preserves refresh status and playsets, and does not load fixtures.
- Use `DIRECT_URL` for migrations and `DATABASE_URL` for runtime. Both need TLS
  (`sslmode=require`) on Supabase.
- Never use `prisma migrate dev`, `db push`, or a destructive reset against a
  hosted database.
- Migrations are forward-only. If a release must be rolled back, roll back the
  Render deploy; do not reverse migrations on live data without a separate plan.

Repository migration inventory (compare with the target database migration
history before release; this list does not establish what is applied remotely):

1. `20261007180216_init`
2. `20261008155958_membership_active_result`
3. `20261011220638_creator_playset_owner_index`
4. `20261117060355_category_catalog`
5. `20261117061904_room_lifecycle`
6. `20261117063540_multiplayer_presets`

## 3. Render configuration

| Setting | Value |
| --- | --- |
| Branch | `main` |
| Build command | `npm ci && npm run build` |
| Start command | `npm start` (`node dist/server.js`) |
| Health check | `/api/v1/ready` (DB check) or `/api/v1/health` |
| Node | 22 |
| Instances | 1 |
| `TRUST_PROXY` | `1` only after confirming one trusted proxy hop; otherwise configure for the actual topology |
| `FRONTEND_ORIGINS` | exact deployed frontend origin(s), comma-separated |

Render supplies `RENDER_GIT_COMMIT`. The public
`GET /api/v1/version` reports that commit; verify it after every deploy:

```bash
npm run verify:deployed -- \
  --base <staging-url> \
  --cold-start-timeout-ms 120000 \
  --expect-commit <deployed-sha>
```

The first request may be a cold start. The verifier records first-request latency
and does not treat a successful cold start as a failure.

## 4. Environment matrix

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | — | Runtime pooler/session/direct URL with TLS. |
| `DIRECT_URL` | yes | — | Migration/session/direct URL. |
| `FRONTEND_ORIGINS` | production | — | Exact browser origins; no `*`. Used by Express CORS and Socket.IO CORS. |
| `GAME_TOKEN_TTL_DAYS` | no | `7` | Opaque guest credential lifetime. |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | no | `60000` / `300` | Global HTTP limit. |
| `RATE_LIMIT_SESSION_MAX` | no | `20` | Session/room create/join limit. |
| `RATE_LIMIT_ANSWER_MAX` / `RATE_LIMIT_READ_MAX` | no | `600` / `1200` | Per-actor answer/read budgets. |
| `LOG_LEVEL` | no | `info` | pino level. |
| `TRUST_PROXY` | production | `0` | Set `1` only after confirming one trusted proxy hop. |
| `SOCKET_MAX_CONNECTIONS_PER_IP` | no | `50` | Concurrent Socket.IO connections per IP. |
| `SOCKET_MAX_EVENTS_PER_SECOND` | no | `20` | Answer/resync commands per socket per second. |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` | creator routes | — | Public anon/publishable key only; never service role. |
| `TMDB_API_KEY` | catalog refresh | — | TMDB categories need it to become `SUPPORTED`. |
| `YOUTUBE_API_KEY` | YouTube refresh | — | YouTube Data API subscriber counts. |
| `METRIKA_API_TOKEN` | monthly-listener refresh | — | Metrika token for batched Spotify monthly-listener refreshes. |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | IGDB refresh | — | Twitch application credentials for IGDB game release dates. |
| `MONTHLY_LISTENERS_SNAPSHOT_PATH` | monthly-listener fallback | — | Local reviewed Spotify snapshot used when `METRIKA_API_TOKEN` is unset; see [instructions](monthly-listeners-snapshot.md). |
| `RAWG_API_KEY`, `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | no | — | Parsed legacy settings; current catalog adapters do not use them. |
| `BUILD_COMMIT` / `BUILD_TIME` | no | — | Safe build fallback values; `RENDER_GIT_COMMIT` is preferred. |

Never put service-role keys, provider secrets or database URLs in frontend
configuration or public responses.

## 5. CORS and Socket.IO

- Express allows only exact `FRONTEND_ORIGINS`; disallowed browser origins receive
  `403`.
- Socket.IO uses the same allowlist. Requests with no `Origin` (the Node runner,
  server-side clients) are allowed; browser origins are checked.
- Socket handshake requires `{ sessionId, gameToken }`. The token is hashed and
  matched to membership; clients cannot supply an `actorId`.
- Socket message cap: 16 KiB. Ping timeout 20s, ping interval 25s.
- Lifecycle mutations remain HTTP-authoritative; sockets do attach/resync/answer
  only. See [`SOCKET_CONTRACT.md`](SOCKET_CONTRACT.md).

## 6. Restart behavior

On boot the service calls the orphan-session cleanup:

- `RUNNING` and `FINALIZING` sessions are marked `CANCELLED`; active memberships
  become `ABANDONED`.
- Live in-memory rooms/solo engines are not recovered. Clients must read HTTP room
  state/results and, for an in-progress match, treat it as cancelled.
- Accepted-answer receipts and terminal retry rooms are process-local. A restart
  loses them; there is no durable replay or per-answer persistence.
- `LOBBY` rooms are not cancelled at boot; the 60-second sweep cancels lobbies
  older than 30 minutes, and join/state checks expire them lazily.

Graceful shutdown:

1. Stop the lobby sweep and live room timers.
2. Emit `room:ended` `CANCELLED` to live room sockets, then close Socket.IO.
3. Stop/cancel the solo runtime.
4. Close the HTTP server and disconnect Prisma.
5. Force-exit after 5 seconds if connections do not drain.

A restart is not a way to migrate live matches. Schedule deploys outside active
sessions.

## 7. Cleanup

Expired lobbies are cancelled automatically (60s sweep; 30-minute TTL). Terminal
records are retained until an operator cleans them:

```bash
npm run cleanup:records -- --days 30          # dry run (default)
npm run cleanup:records -- --days 30 --apply  # delete
```

The cleanup deletes only `FINISHED`/`CANCELLED` sessions with `finishedAt` older
than the window and their results. It never deletes playsets, catalog rows, active
sessions or lobby rows. Run it from an environment with `DATABASE_URL`; use a
disposable/staging database first to confirm counts.

### Automated GitHub Actions schedule

[`.github/workflows/catalog-maintenance.yml`](../.github/workflows/catalog-maintenance.yml)
runs daily at `02:15 Asia/Manila` (`18:15 UTC`) via `scripts/catalog-maintenance.mjs --from-env`
(plus `npm run catalog:compress-images` after refreshes and `cleanup-records.mjs --days 30 --apply`
on Mondays). Configure these repository Actions secrets:

- Required: `DATABASE_URL`, `DIRECT_URL`
- Optional lossless image compression: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`
- Optional provider refreshes (missing keys are logged and skipped): `TMDB_API_KEY`, `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `YOUTUBE_API_KEY`, `METRIKA_API_TOKEN`

## 8. Limits

| Limit | Value |
| --- | --- |
| General HTTP body | 32 KiB |
| Creator HTTP body | 128 KiB |
| Room players | 2–35 |
| Lobby TTL | 30 minutes |
| PVP_SPEED / STREAK / HP | 5–30 rounds (default 5), 3/5/10/15s answers (default 15s), 3s reveal, 3s countdown |
| PVP_SCORE_RACE | 1–15 minutes (default 5), 3s countdown, 500ms feedback |
| Answers | One per player per question/round |
| Socket connections / events | 50 per IP / 20 per socket per second (configurable) |
| Socket message | 16 KiB |
| Guest token TTL | 7 days (configurable) |
| Terminal receipt retry window | 30 seconds, in-memory |
| Finished postmatch room | 30 minutes; absent host grace 30 seconds |
| Creator playable content | 5–200 items, ≥2 distinct values |
| Room code | 6 chars from an unambiguous alphabet; unique |

Rules-version corrections: `PVP_SPEED_STREAK` is `pvp-speed-streak-1.1.0`
(×1.25 at streak 3, ×1.5 at 5; the unreachable ×2/streak-8 tier was removed).
`PVP_SPEED_HP` is `pvp-speed-hp-1.1.0`: starting/max HP 100, 25 damage
on wrong/timeout, and 10 HP healed per correct answer, capped at 100. All 11
catalog IDs have adapters wired in source; availability still depends on usable
published content, configuration and freshness. Runtime `c59aa55` was deployed and verified; see [deployed verification](DEPLOYED_VERIFICATION.md).

Capacity, expiry, concurrency and kick/leave rules are enforced by the room
service and row locks; see the room tests. Room start revalidates published
PUBLIC/UNLISTED content and freezes the current revision with the RUNNING
transition; a `409 ROOM_CONTENT_UNAVAILABLE` leaves the room in LOBBY. Accepted
answer receipts are retained in process memory for 30 seconds after terminal; a
restart loses these receipts. Finished postmatch presence persists in the runtime
for 30 minutes independently of receipts. A sole lobby participant disconnecting
closes the lobby. During active matches the host retains ownership and timers and
penalties continue. In finished rooms, an absent host has 30 seconds to return;
then the earliest joined connected finalized participant becomes host (actor ID
breaks ties), or the room waits if nobody is connected. A former host who returns
is a normal participant. Leaving a finished room revokes that participant's
credential without changing saved scores and excludes them from a later rematch.
The host can create a new lobby via `POST /rooms/{id}/rematch`: it has a new
session ID, the same room code, and eligible participants' existing tokens; old
results remain unchanged. A client should keep session ID and token in sensitive
local storage, never log tokens, offer rejoin, and reconnect using server state.
Use `settings.nextSessionId` and `settings.previousSessionId` from authenticated
room GETs to recover a missed rematch event. A closed single-player lobby cannot
be restored. Cancelled rooms expose a safe `CANCELLED` projection without live
questions or unresolved values.

## 9. Diagnostics

- `GET /api/v1/health` — process liveness.
- `GET /api/v1/ready` — bounded `SELECT 1`; `503` when DB is unavailable.
- `GET /api/v1/version` — safe build identity; no auth, no secrets.
- `GET /api/v1/categories` — availability/freshness (no provider calls).
- Room/session status and result status are persisted and exposed to credential
  holders.
- Structured logs include method, path, status, duration, request id and
  answer-processing latency. Logs redact authorization/token/password fields.
- Room finalization failures are logged as `ROOM_FINALIZE_FAILED` and retried; a
  result is not reported saved before its transaction commits.
- No Prometheus/metrics endpoint is included; use Render logs and the health/ready
  endpoints.

## 10. Contracts

- HTTP: [`openapi.yaml`](openapi.yaml).
- Socket.IO: [`SOCKET_CONTRACT.md`](SOCKET_CONTRACT.md).
- Postman: `postman/HigherLower-Creator`, `HigherLower-Catalog`,
  `HigherLower-Rooms`.
- Deployed verification: [`DEPLOYED_VERIFICATION.md`](DEPLOYED_VERIFICATION.md).

## 11. Multi-client runner

No frontend or database access is required:

```bash
# Default PVP_SPEED, 2 clients
npm run multiplayer:run -- --base http://localhost:3000

# Three clients, score race
npm run multiplayer:run -- --base http://localhost:3000 --players 3 --mode PVP_SCORE_RACE

# Against the designated staging deployment
npm run multiplayer:run -- --base <staging-url> --players 2

# Fast transport smoke (ends after the first reveal/answer)
npm run multiplayer:run -- --base http://localhost:3000 --mode PVP_SCORE_RACE --smoke
```

The runner creates a room, joins guests, attaches real Socket.IO clients, starts,
answers, prints reveals/standings, reads saved results and ends the room. It never
prints tokens and never calls a provider.

## 12. Known limitations

- Verify the target revision with `/version`; the previous fully accepted baseline was `a5008a9`. The all-11-real-content gate is incomplete: seven categories are supported with 100 real items each, both SteamSpy categories are degraded with 16 synthetic items each, Twitch followers now has 50 real items, and monthly listeners remains unavailable.
- The local source restores bounded Metrika monthly-listener refreshes: sequential batches of at most 10 approved Spotify identities, 650 ms between requests, provider timestamps required, and existing data preserved on failure. This restoration is not deployed or live-verified. A reviewed file at `MONTHLY_LISTENERS_SNAPSHOT_PATH` remains an explicit fallback when `METRIKA_API_TOKEN` is unset. Follow the [snapshot instructions](monthly-listeners-snapshot.md).
- The DecAPI Twitch replacement makes at most 50 sequential public requests per refresh from a dated, reviewed TwitchMetrics top-followed seed, with no token. Its source time conservatively subtracts 240 seconds for caches. A scoped hosted refresh on 2026-11-22 succeeded with 50 real playable items. Use a 12-day manual reminder and the scoped command in [Twitch refresh maintenance](twitch-maintenance.md); no paid scheduler or CI allowance is required.
- Both metrics expire after 14 days. Stale or missing data blocks new solo sessions, room creation and room starts. Refresh stores items in the database; each game uses a frozen session snapshot and makes zero external provider calls during gameplay, including for five concurrent players. MusicBrainz snapshots remain dated 2026-10-14 and 2026-10-15.
- The production and two localhost origins are configured. `TRUST_PROXY` remains 0; verify actual proxy topology and client IP behavior before changing it.
- Single process only; no Redis adapter / multi-instance support. Live match restart recovery is not implemented (cancelled on boot).
- Images/uploads are out of scope.
- The remaining Prisma `deepmerge-ts` high advisory is accepted and documented in
  [`dependency-advisories.md`](dependency-advisories.md).

## 13. Handoff acceptance

- [x] Controlled migration sequence documented.
- [x] Environment matrix documented.
- [x] CORS/socket configuration documented.
- [x] Restart behavior documented and implemented.
- [x] Cleanup command with dry-run/apply.
- [x] Rate/body/room/socket limits documented and enforced.
- [x] Diagnostics and safe logs documented.
- [x] HTTP and Socket.IO contracts.
- [x] Node multi-client runner implemented and smoke-tested locally.
- [x] Render runtime `c59aa55` and all four runners verified; see deployed verification.
- [ ] All 11 categories populated with real, fresh content and verified.
- [ ] Proxy topology and client IP behavior verified.


### Spectator/disconnect extension

Apply migration `20261122090000_spectators_disconnect_forfeit` before deploying
this version; it adds PLAYER/SPECTATOR role and disconnectCount with safe defaults
for existing memberships. Run `prisma generate` for local clients. No paid
resources or provider requests are introduced. Spectator admission uses
`POST /api/v1/rooms/spectate`, with a cap of 10 per room; defaults support 50 total
connections/IP and 10 permanent spectators/IP. No spectator payload contains
questions or answers. See SOCKET_CONTRACT.md for watcher clocks and warning events.

The first and second RUNNING-player disconnects allow the player to reconnect;
the third forfeits the match. There is no reconnect timeout; normal match
deadlines/penalties continue. Lobby host transfer
is immediate among connected players; finished-host transfer keeps its 30-second
grace. Forfeited players remain read-only until the postmatch/rematch flow.
