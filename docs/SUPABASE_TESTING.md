# Local Supabase integration tests

These tests exercise the **real** Docker-based Supabase local stack (Auth +
PostgreSQL) against this backend. They are separate from the fast unit/API tests:
no mocked Auth responses, no hosted project, and no Supabase Cloud.

## What they cover

- `supabase.auth.getUser(jwt)` verification against the live local GoTrue server.
- `creatorId` is derived from the verified `user.id` and cannot be overridden by
  request body/query fields.
- Missing / malformed / tampered tokens are rejected (`401`).
- Guest game tokens and Supabase access tokens are mutually exclusive.
- An expired access token is rejected (`401`) — via a short `jwt_expiry` local
  config plus a real wait (deterministic, no mocked clock).
- Logout behaviour is **recorded, not assumed**: the same previously issued access
  token is re-used after `signOut()` and the observed HTTP status is logged.
  **Recorded result (local stack, GoTrue v2.197.0): HTTP `401` — the token was
  rejected immediately after sign-out.** This is evidence from the local stack
  only; the backend documentation deliberately makes no immediate-revocation
  guarantee because hosted behaviour may differ.
- Auth-provider unavailability returns `503` (pointing the client at a dead local
  port; no unrelated service is stopped).
- Prisma connectivity and session/`ACTIVE` membership persistence against the
  local Supabase PostgreSQL.

The protected creator route used by the tests is mounted **only in the test
harness** (`tests/supabase-integration.test.ts`) — there are no creator routes in
the production app.

## Prerequisites

- Docker daemon running (the dev `higherlower_dev_db` container is left alone).
- Node.js 22+.
- The pinned Supabase CLI (`supabase@2.120.0`) — installed by `npm ci`/`npm install`.
  The npm package delegates to a platform binary package
  (`@supabase/cli-<platform>-<arch>`); if a flaky/offline registry skipped it and
  `npx supabase --version` fails, install it explicitly, e.g.
  `npm i -D @supabase/cli-linux-x64@2.120.0` (adjust to your platform).
- First run downloads the Supabase Postgres/Kong/GoTrue images (network required).

## Ports (isolated from normal development)

| Service | Port | Notes |
| --- | --- | --- |
| Supabase API (Kong/GoTrue) | `54341` | distinct from the default `54321` |
| Supabase PostgreSQL | `54342` | distinct from the dev DB `5433` and default `54322` |
| Supabase shadow DB | `54340` | migrations only |
| Dev PostgreSQL (`docker-compose.yml`) | `5433` | unchanged |

Studio, Inbucket, Storage, Realtime, Analytics and the Edge runtime are disabled
in `supabase/config.toml` — only Auth + PostgreSQL start.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run supabase:check` | Verify Docker + pinned CLI + config, then exit. |
| `npm run test:supabase` | **Main command.** Check targets → start the stack → apply committed migrations to the isolated DB → run the integration tests → stop the stack (unless it was already running). |
| `npm run test:supabase -- --keep` | Same, but leave the stack running. |
| `npm run supabase:start` | Start the local stack only. |
| `npm run supabase:stop` | Stop the local stack only. |
| `npm run supabase:reset` | Drop and recreate **only** the isolated test database. Refuses non-local targets and never runs `prisma migrate reset`. |
| `npm run test:supabase:only` | Run just the integration file (requires an already-running, migrated stack). |

## What `test:supabase` does

1. **Guards**: rejects any `SUPABASE_URL`/DB URL that is not loopback or looks
   hosted (`*.supabase.co|in|com`).
2. Starts the local stack (idempotent) and reads URLs/keys from
   `supabase status -o env` — nothing is written to disk; keys are passed to the
   test process via environment and never printed.
3. Creates the isolated database `higherlower_supabase_test` inside the local
   Supabase PostgreSQL and runs `prisma migrate deploy` against it (deploy only).
4. Runs `tests/supabase-integration.test.ts` with `SUPABASE_TEST=1`.
5. Stops the stack it started (unless `--keep`).

Supabase's managed `auth`/`storage` schemas are never modified: the game tables
live in a **separate database** created for the tests.

## Expected output (abridged)

```
[supabase-test] docker=29.x.x
[supabase-test] supabase CLI=2.120.0
[supabase-test] config=supabase/config.toml (project higherlower-supabase-test)
[supabase-test] creating isolated test database "higherlower_supabase_test"...
[supabase-test] applying committed Prisma migrations to the isolated test database...
[supabase-test] running local-Supabase integration tests...
 ✓ tests/supabase-integration.test.ts (8 tests)
[supabase-test] logout with same access token -> HTTP 200 (still accepted until expiry)
```

## Environment variables

Normally you do **not** set these yourself — `scripts/supabase-test.mjs` derives
them from the local stack and passes them to the test process:

- `SUPABASE_TEST=1` (enables the suite)
- `SUPABASE_TEST_URL`, `SUPABASE_TEST_ANON_KEY`, `SUPABASE_TEST_SERVICE_ROLE_KEY`
- `DATABASE_URL` / `DIRECT_URL` (pointed at `higherlower_supabase_test`)

The service-role key is used only for **test cleanup** (deleting the disposable
user); identity verification uses the public anon key. These are local stack
values and are never written to `.env` or git.

## Cleanup and scoping

- The test creates one disposable user (unique email) and a few sessions, and
  deletes exactly those rows and that user in `afterAll`.
- `higherlower_supabase_test` is the only database created/dropped by these
  commands; `npm run supabase:reset` operates on it only.
- `higherlower_dev_db`, `searxng`, and any other containers are untouched.

## Troubleshooting

- **`No matching Supabase CLI binary package found`** — the platform binary was
  not installed; see Prerequisites and install `@supabase/cli-<platform>`.
- **Image pull failures / timeouts** — the first `supabase start` needs network
  access to pull images; retry when the network is available.
- **Port already in use** — change `[api] port` / `[db] port` / `shadow_port` in
  `supabase/config.toml` (they are already non-default).
- **Stack left running** — `npm run supabase:stop`.
- **Expiry test slow** — it waits just past `[auth] jwt_expiry` (8s). Reduce that
  value and `JWT_EXPIRY_SECONDS` in the test together if needed.
- **Expiry test impossible on a given machine** — do not present a mocked case as
  live evidence; record it as a skipped check instead.

## Relationship to the mocked tests

`tests/creator-auth.test.ts` (fast, mocked verifier) and the DB-backed
`tests/api.test.ts` remain the default `npm test` coverage. The Supabase suite is
additive and opt-in, so `npm test` stays fast and needs no Docker.
