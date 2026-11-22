# Deployed (Render) verification

How to verify the **hosted** Higher or Lower API (Express on Render, Supabase
PostgreSQL/Auth). This is backend-only: the frontend is not integrated.

- Deployed API: `https://higherorlower-api.onrender.com` (public URL).
- Confirm the configured deploy branch and deployed SHA in the hosting dashboard;
  do not infer the live version from a historical merge.
- Full check against a designated staging target (see prerequisites below):

```bash
npm run verify:deployed -- --base <staging-url>

# Confirm the exact deployed commit after a deploy (recommended):
npm run verify:deployed -- \
  --base <staging-url> \
  --cold-start-timeout-ms 120000 \
  --expect-commit <full-or-short-sha>
```

## Verification prerequisites

Use a dedicated staging deployment and database with at least one published,
public, playable playset. The verifier selects the first public playset; an empty
catalog fails the check. Provision appropriate content separately. Synthetic
fixtures are only for isolated local or staging databases, never a production
content database. `npm run seed:fixtures` upserts fixed playset and item IDs and
can overwrite rows with matching IDs; inspect the target and existing IDs first.

The verifier creates sessions and results and attempts to delete its own records.
It loads `.env.cloud` (or `CLOUD_ENV_FILE`) for a database connection, preferring
`DIRECT_URL` over `DATABASE_URL`, to look up answer values and clean up. Ensure
that connection targets the same database as the API and has the needed access.
Keep the file and credentials private. Check the cleanup output: cleanup errors
are reported but do not cause a nonzero exit, so a passing count alone does not
prove cleanup succeeded. The multi-client runner also creates room records.

Creator routes are implemented. To exercise them separately, run
`npm run verify:creator -- --base <staging-url>` with `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, `CLOUD_TEST_EMAIL`, `CLOUD_TEST_PASSWORD`, and a database
URL in `.env.cloud` or `CLOUD_ENV_FILE`. Use a designated test account and the
same staging database. This creates a playset and attempts scoped database
cleanup; inspect the cleanup output.

## What `verify:deployed` checks

Explicit target (`--base` / `API_BASE_URL`) with guards: it refuses to run without
a base URL and refuses loopback unless `--allow-local`. Game tokens are never
printed, and it attempts to delete the sessions it creates at the end.

- `GET /health`, `GET /ready` (readiness = DB reachable) + first-request latency.
  The first request uses `--cold-start-timeout-ms` (default 120000) so a Render
  free-instance spin-up is reported, not treated as an immediate failure.
- `GET /version` returns safe build identity. When `--expect-commit` is supplied,
  the reported commit must match it; this is how a deploy is proven live.
- `GET /categories` returns the 11 backend-owned catalog categories.
- Guest room lifecycle: create, join by code, start with two players, reconnect the
  same participant, kick with immediate credential revocation, and host end.
- `GET /playsets` (requires published public playable content).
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
  -d '{"playsetId":"<public-playset-id>","mode":"CLASSIC"}'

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

- Service: one web process/instance (do not scale out — the game runtime is
  in-memory). Build: `npm ci && npm run build`. Start: `npm start`
  (`node dist/server.js`). Node 22+.
- Render injects `PORT`; the app listens on all interfaces.
- Environment variables (set in the Render dashboard, never in the repo):
  `DATABASE_URL` (Supabase transaction pooler, `?pgbouncer=true&sslmode=require`),
  `DIRECT_URL` (session pooler/direct; used by migrations), `FRONTEND_ORIGINS`
  (comma-separated allowlist), `TRUST_PROXY=1` (Render terminates TLS at one proxy
  hop), and, for creator routes, `SUPABASE_URL` + `SUPABASE_ANON_KEY`
  (publishable key only). Never place the service/secret key in the web service.
- Migrations: run `npm run prisma:deploy` (`prisma migrate deploy`) as a **manual
  release step** against `DIRECT_URL`. Never `migrate dev`, `db push`, or
  `generate`-time seeding. Never seed synthetic fixtures into a real deployment.
- Health check: point Render at `GET /api/v1/ready`.
- **Rollback:** roll the Render service back to the previous deploy, and (only if
  the release applied a migration you must undo) apply a new forward migration —
  do not reverse migrations destructively. Compare the six repository migrations
  listed in [the handoff](DEPLOYMENT_HANDOFF.md) with the target database’s
  migration history before the release; the repository alone cannot establish
  which migrations are already applied remotely.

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

## Release evidence still needed

Local or historical passes do not establish the current hosted state. Record the
target, tested SHA, migration status, commands, results, skips and cleanup outcome
for this release. After the intended commit is deployed, run the deployed verifier,
creator verifier and multi-client runner against the designated staging target;
confirm the exact SHA with `--expect-commit`. Verify production configuration and
content separately before release. A health response alone does not prove the
expected revision is serving traffic.


## Acceptance for the current local release

The last observed hosted baseline was `05a9390`; the local catalog, HP and
deck changes require a new deployment and are not covered by earlier results.
Use a designated staging target and database, and record the target, commit,
commands, results, skips and cleanup. The following commands create persistent
test records; inspect cleanup output as described above.

1. Apply the controlled release process in [deployment operations](DEPLOYMENT_HANDOFF.md), then run `verify:deployed` with `--expect-commit <release-sha>` and `verify:creator` with a designated test account. Check cleanup output separately.
2. Refresh the intended catalog with real provider data, including both Metrika categories once access and quota are confirmed. Check `GET /api/v1/categories` for all 11 playable categories and their freshness; the earlier nine-category local ingestion is not hosted proof.
3. Run the multi-client runner for each mode against staging:

```bash
npm run multiplayer:run -- --base <staging-url> --players 2 --mode PVP_SPEED
npm run multiplayer:run -- --base <staging-url> --players 2 --mode PVP_SPEED_STREAK
npm run multiplayer:run -- --base <staging-url> --players 2 --mode PVP_SPEED_HP
npm run multiplayer:run -- --base <staging-url> --players 2 --mode PVP_SCORE_RACE --timeout-ms 420000
```

4. Separately exercise HP damage, correct-answer healing and the 100 HP cap, and verify rules versions and deck behavior. A successful general runner alone does not prove those cases.
5. Set and verify the exact intended frontend origins (`https://higher-lower-deluxe.vercel.app`, `http://localhost:3000`, `http://localhost:3001`) and proxy topology. From the actual browser, check allowed and rejected HTTP origins and Socket.IO polling and WebSocket connections, including reconnect. Confirm client IP and rate-limit behavior through the deployed proxy.

Do not treat staging success as proof of production configuration or content;
repeat the relevant checks on the intended deployment with suitable test data.
