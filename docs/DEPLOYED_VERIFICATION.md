# Deployed (Render) verification

How to verify the **hosted** Higher or Lower API (Express on Render, Supabase
PostgreSQL/Auth). This is backend-only: the frontend is not integrated.

- Deployed API: `https://higherorlower-api.onrender.com` (public URL).
- Render deploys from `main` (the backend was merged via PR #2 → `5fea0fb`).
- Fastest full check:

```bash
npm run verify:deployed -- --base https://higherorlower-api.onrender.com

# Confirm the exact deployed commit after a deploy (recommended):
npm run verify:deployed -- \
  --base https://higherorlower-api.onrender.com \
  --cold-start-timeout-ms 120000 \
  --expect-commit <full-or-short-sha>
```

## One-time staging setup

The hosted project starts with no content. Seed the clearly-labelled synthetic
staging playsets (idempotent; never overwrites real content) by pointing the
existing seed at the cloud env file:

```bash
ENV_FILE=.env.cloud npm run seed:fixtures
```

`ENV_FILE` selects which env file entry points load (default `.env`). This keeps
`.env` (local Docker) untouched. Verify with:

```bash
curl -s https://higherorlower-api.onrender.com/api/v1/playsets?limit=10
```

## What `verify:deployed` checks

Explicit target (`--base` / `API_BASE_URL`) with guards: it refuses to run without
a base URL and refuses loopback unless `--allow-local`. Game tokens are never
printed, and every session it creates is deleted at the end.

- `GET /health`, `GET /ready` (readiness = DB reachable) + first-request latency.
  The first request uses `--cold-start-timeout-ms` (default 120000) so a Render
  free-instance spin-up is reported, not treated as an immediate failure.
- `GET /version` returns safe build identity. When `--expect-commit` is supplied,
  the reported commit must match it; this is how a deploy is proven live.
- `GET /categories` returns the 11 backend-owned catalog categories.
- Guest room lifecycle: create, join by code, start with two players, reconnect the
  same participant, kick with immediate credential revocation, and host end.
- `GET /playsets` (expects staging content).
- **Classic:** hidden-answer omission in the payload; correct answer (+1); reveal
  timing ≈ 1500 ms; duplicate `requestId` retry is cached (no double score);
  reveal progression; stale `questionId` → `409 STALE_QUESTION`; wrong answer is
  terminal (`eliminated`, `status FINISHED`); terminal phase; results finalize.
- **Time Attack:** hidden-answer omission; correct answer adds **+3000 ms**
  measured at acceptance time; driving −5 s penalties reaches expiry and finishes
  the run.
- **End:** `POST /end` is terminal and its results finalize.
- **Credentials:** missing token → `401`; foreign token → `403`.
- **Edge:** a disallowed `Origin` → `403` (CORS allowlist), and rate-limit headers
  are present (`ratelimit-limit`), without exhausting the limiter.

Output ends with `N passed, M failed, K skipped` and exits non-zero on failure.

## Manual curl examples

```bash
API=https://higherorlower-api.onrender.com

# Liveness / readiness / build identity
curl -s $API/api/v1/health          # {"status":"ok"}
curl -s $API/api/v1/ready           # {"status":"ready"}
curl -s $API/api/v1/version         # safe build identity (no secrets)

# Catalog (no numeric values exposed)
curl -s "$API/api/v1/playsets?limit=10"

# Guest solo session (returns a one-time game token — keep it private)
curl -s -X POST $API/api/v1/sessions \
  -H 'content-type: application/json' \
  -d '{"playsetId":"system-movies","mode":"CLASSIC"}'

# State (replace <id>/<token>)
curl -s $API/api/v1/sessions/<id> -H "authorization: Bearer <token>"

# Answer (questionId/choice from the state; requestId makes retries idempotent)
curl -s -X POST $API/api/v1/sessions/<id>/answers \
  -H "authorization: Bearer <token>" -H 'content-type: application/json' \
  -d '{"questionId":"q1","choice":"HIGHER","requestId":"r1"}'

# End + results
curl -s -X POST $API/api/v1/sessions/<id>/end -H "authorization: Bearer <token>"
curl -s $API/api/v1/sessions/<id>/results -H "authorization: Bearer <token>"
```

### Postman

Import `docs/openapi.yaml` (Postman → Import → File). Set a collection variable
`baseUrl = https://higherorlower-api.onrender.com`. For session requests, set the
`Authorization: Bearer <gameToken>` header manually (the token is returned once by
`POST /sessions`). Do not save tokens into shared collections.

## Deployment (Render) and rollback

- Service: one persistent web instance (do not scale out — the game runtime is
  in-memory). Build: `npm ci && npm run build`. Start: `npm start`
  (`node dist/server.js`). Node 22+.
- Render injects `PORT`; the app listens on all interfaces.
- Environment variables (set in the Render dashboard, never in the repo):
  `DATABASE_URL` (Supabase transaction pooler, `?pgbouncer=true&sslmode=require`),
  `DIRECT_URL` (session pooler/direct; used by migrations), `FRONTEND_ORIGINS`
  (comma-separated allowlist), `TRUST_PROXY=1` (Render terminates TLS at one proxy
  hop), and — once creator routes exist — `SUPABASE_URL` + `SUPABASE_ANON_KEY`
  (publishable key only). Never place the service/secret key in the web service.
- Migrations: run `npm run prisma:deploy` (`prisma migrate deploy`) as a **manual
  release step** against `DIRECT_URL`. Never `migrate dev`, `db push`, or
  `generate`-time seeding. Never seed synthetic fixtures into a real deployment.
- Health check: point Render at `GET /api/v1/ready`.
- **Rollback:** roll the Render service back to the previous deploy, and (only if
  the release applied a migration you must undo) apply a new forward migration —
  do not reverse migrations destructively. No migrations accompanied the current
  release.

## Cold start and restarts

- Render free instances spin down when idle; the **first request after spin-down
  is a cold start** (seconds). `verify:deployed` reports that first-request time.
- After a deploy, wait until `GET /api/v1/version` reports the expected commit
  before treating health as proof. A healthy response can still come from the
  previous instance during a rolling deploy.
- The game runtime is **in-memory**: on any process restart (deploy, spin-down,
  crash) **active sessions are canceled**, not recovered — their `game_sessions`
  rows are marked `CANCELLED` on boot and a client would see that rather than a
  resumed game. Finalized results remain in PostgreSQL.

## Which layer verified what

| Layer | Command | Status |
| --- | --- | --- |
| Deployed HTTP API (Render) | `npm run verify:deployed -- --base …` | 30 checks; local production build passes 30/30, re-run against Render |
| Multi-client HTTP/Socket.IO | `npm run multiplayer:run -- --base …` | local smoke run passes; run full/PVP modes against Render |
| Creator identity (local harness → hosted Supabase Auth) | `npm run cloud:auth` | pass (auto-created disposable user) |
| Hosted DB (tables, migrations, RLS, grants, persistence) | `npm run test:cloud` | pass |
| Local DB/API integration (Docker PostgreSQL) | `npm test` | pass |
| Pure engine/unit (no DB) | `DATABASE_URL= npm test` | pass |

The public API now exposes `GET /api/v1/version`; use
`--expect-commit <sha>` to prove the deployed commit. A health response alone is
not proof during a rolling deploy. Render verification remains pending in the
implementation sandbox because the target is unreachable there.
