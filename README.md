# Higher or Lower — Backend API

A small, server-authoritative Node + TypeScript + Express backend for the solo
**Classic** and **Time Attack** Higher or Lower game modes, backed by Prisma and
PostgreSQL. This is a standalone repository: it does **not** contain or import the
Next.js frontend.

- Framework: Express 4, TypeScript, Zod validation, Helmet, CORS allowlist, rate limiting, pino logging.
- Data: PostgreSQL 16 via Prisma (four tables).
- Runtime: single-process, in-memory session runtime with a per-session command queue. No Redis.
- Socket.IO: intentionally **not** included in this HTTP-only pass.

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

Live provider data is a **separate, explicit** command:

```bash
npm run import:providers         # requires DATABASE_URL and TMDB_API_KEY
npm run import:providers -- --force
```

It uses fixed provider hosts (TMDB, SteamSpy, World Bank), preserves real metric
labels and provenance, and **refuses to overwrite an existing non-synthetic
playset without `--force`**. Provider calls never run inside answer processing.

## Environment variables

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | — | PostgreSQL connection string (host port `5433` locally). |
| `PORT` | no | `3000` | HTTP port. |
| `NODE_ENV` | no | `development` | `development` \| `test` \| `production`. |
| `FRONTEND_ORIGINS` | no | empty | Comma-separated CORS allowlist. Empty allows non-browser clients. |
| `GAME_TOKEN_TTL_DAYS` | no | `7` | Guest solo game token lifetime. |
| `RATE_LIMIT_WINDOW_MS` | no | `60000` | Rate-limit window. |
| `RATE_LIMIT_MAX` | no | `300` | Global requests per window per IP. |
| `RATE_LIMIT_SESSION_MAX` | no | `20` | `POST /sessions` per window per IP. |
| `RATE_LIMIT_ANSWER_MAX` | no | `600` | Answer submissions per window per IP. |
| `LOG_LEVEL` | no | `info` | pino level. |
| `APPWRITE_*` | no | — | Documented placeholders; **unused in this pass**. |
| `TMDB_API_KEY` | live import only | — | Required by `npm run import:providers`. |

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
| `seed:fixtures` | Idempotently upsert the four synthetic system playsets. |
| `import:providers` | Explicit, non-overwriting live provider import. |

## Database schema

One committed migration (`prisma/migrations`) creates exactly four tables:

- `playsets` — id, creatorId (null for system sets), title, description, metricName, metricUnit, visibility (`PUBLIC|UNLISTED|PRIVATE`), status (`DRAFT|PUBLISHED|ARCHIVED`), revision, timestamps.
- `playset_items` — id, playsetId FK, name, numeric `value`, `displayValue`, optional `imageUrl`, `sourceLabel`, optional `sourceYear`, `sortOrder`; index on `playsetId`.
- `game_sessions` — id, playsetId FK, mode, kind (`SOLO|ROOM`), status, rulesVersion, immutable `snapshot` JSON, hostActorId, hostTokenHash, credentialExpiresAt, optional unique roomCode, `settings` JSON, timestamps, finishedAt; indexes on `playsetId` and `status`.
- `game_results` — id, sessionId FK, actorId, optional userId, nickname, tokenHash, credentialExpiresAt, status, score, eliminated, finishedAt; **unique `(sessionId, actorId)`**; index on `sessionId`.

No profiles, answers, rounds, rankings or guest-account tables.

## HTTP API (`/api/v1`)

| Method | Path | Guard | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | Process health. |
| GET | `/ready` | none | Bounded `SELECT 1`; `503` when the DB is unavailable. No secrets. |
| GET | `/playsets` | none | Published, public playset metadata, paginated (max page size 50). |
| GET | `/playsets/:id` | none | Safe metadata + previews (no numeric answer values). |
| POST | `/sessions` | rate-limited | Guest solo create `{playsetId, mode}` → `{sessionId, gameToken, state}`. |
| GET | `/sessions/:id` | bearer token | Authoritative state. |
| POST | `/sessions/:id/answers` | bearer token | `{questionId, choice, requestId}`. |
| POST | `/sessions/:id/end` | bearer token | Idempotent stop. |
| GET | `/sessions/:id/results` | bearer token | Member-only finalized results (or `FINALIZING`). |

Errors are always safe: `{ code, message, requestId }` with `400/401/403/404/409/413/429/500`.
Request bodies are validated with `.strict()` Zod schemas that reject unknown
authority fields (for example `score`).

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

## Verification

```bash
npm ci && npm run typecheck && npm run test && npm run build
docker compose up -d db && npm run prisma:migrate && npm run seed:fixtures
curl -s localhost:$PORT/api/v1/health; curl -s localhost:$PORT/api/v1/ready
```

- `npm run test` runs pure engine/runtime tests with no database, and skips the
  API/DB integration suite automatically when `DATABASE_URL` is not set.
- The API/DB suite needs a running PostgreSQL (see the commands above).

### Known limitations / missing configuration

- `DATABASE_URL` is required to create migrations, seed and run the API/DB suite.
- `TMDB_API_KEY` is required for a live `npm run import:providers`; you cannot run it
  offline or in CI without network access.
- No hosted-environment verification is claimed here; checks were run against the
  local Docker PostgreSQL instance only.
