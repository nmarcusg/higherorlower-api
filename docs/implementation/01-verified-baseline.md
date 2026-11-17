# Pass 1 — Verified Backend Baseline

**Implementation contract for review. Do not implement until this document is
approved.**

Pass 1 is deliberately additive and evidentiary. It must not change gameplay,
creator validation rules, or the database schema. Its purpose is to prove what is
already deployed, publish the two local creator commits, add safe build identity,
and leave a repeatable verification trail.

## 1. Problem / desired behavior

The repository is healthy locally, but the baseline is not yet trustworthy as a
delivery checkpoint:

- Local `main` is two commits ahead of `origin/main`; those commits contain the
  owner-scoped creator CRUD work.
- Render deploys `main`, so the deployed service cannot yet contain that work.
- The deployed commit cannot be identified from the public API.
- Dependency advisories are documented but must be re-checked and explicitly
  resolved or accepted.
- The last Render verification predates the creator commits and does not account
  for a free-instance cold start.

Desired end state:

- `origin/main` contains the creator CRUD commits, and Render reports the same
  commit.
- A safe, unauthenticated build-version endpoint identifies the running service
  without exposing secrets.
- Creator CRUD is proven locally and, when test credentials are available,
  against the deployed API.
- Deployed verification passes after allowing for cold start.
- All existing solo tests remain green.
- A written dependency decision exists.

## 2. Verified current state

Facts established by repository inspection on 17 November 2026:

| Item | Current state |
| --- | --- |
| Local branch | `main` at `9f04eb2` |
| Remote `origin/main` | `5893c56` |
| Local vs remote | local is **ahead 2, behind 0** |
| Creator commits ahead | `a0f8f2b` (`feat(creator): owner-scoped creator playset CRUD`), `9f04eb2` (`fix(creator): allow empty create drafts and align review findings`) |
| Divergent branch | `origin/backend-implementation` at `88d0449`; do not merge wholesale |
| Working tree | only untracked planning docs; no source edits |
| Typecheck | `npm run typecheck` passes |
| Pure tests | 43/43 pass (`engine`, `runtime`, `rate-limit`) with `DATABASE_URL=` unset |
| Database tests | not run in this planning session |
| Build-version endpoint | does not exist |
| Creator CRUD | implemented in `src/playsets/creator-routes.ts`, `src/playsets/service.ts`, `src/playsets/schemas.ts`; covered by `tests/creator-playsets.test.ts` and `tests/creator-auth.test.ts` |
| OpenAPI / Postman | creator routes are already documented in `docs/openapi.yaml` and `postman/HigherLower-Creator.postman_collection.json` |
| Socket.IO / rooms / catalog | not implemented; belong to later passes |
| Deployment docs | `docs/DEPLOYED_VERIFICATION.md` says 21/21 checks passed at an older commit and the deployed commit was inferred, not confirmed |

Existing solo behavior is the regression baseline and is defined in
`docs/higher_lower_platform_implementation_plan.md` section 2. Do not alter it.

## 3. Relevant files and symbols

Read these before changing anything:

- `package.json` — scripts and version.
- `src/app.ts` — route mounting, CORS, rate limiting, health/ready.
- `src/server.ts` — startup, orphan cancellation, shutdown.
- `src/env.ts` — environment schema and `Env` type.
- `src/playsets/creator-routes.ts` — owner-scoped creator router.
- `src/playsets/service.ts` — ownership/revision/publish/archive behavior.
- `src/playsets/schemas.ts` — creator validation limits.
- `src/middleware/creator-auth.ts` — Supabase identity verification.
- `tests/creator-playsets.test.ts`, `tests/creator-auth.test.ts` — existing
  creator coverage.
- `tests/api.test.ts`, `tests/engine.test.ts`, `tests/runtime.test.ts`,
  `tests/rate-limit.test.ts` — solo/regression coverage.
- `scripts/verify-deployed.mjs` — deployed HTTP verifier.
- `scripts/cloud-verify.mjs` and `docs/SUPABASE_CLOUD_VERIFICATION.md` — hosted
  Supabase/Auth verification.
- `docs/openapi.yaml`, `docs/DEPLOYED_VERIFICATION.md`, `README.md`,
  `docs/dependency-advisories.md`, `.env.example`.

## 4. Required changes

### 4.1 Reconcile local and remote commits

Do not rewrite history and do not merge the divergent
`backend-implementation` branch.

1. Confirm the remote is an ancestor of local `main`:
   ```bash
   git fetch origin
   git merge-base --is-ancestor origin/main main
   ```
   Exit status `0` is required. If it is not `0`, stop and report the divergence;
   do not force-push or rebase shared history.
2. Publish the two creator commits by fast-forward:
   ```bash
   git push origin main
   ```
   If the remote rejects because of branch protection, open a pull request or
   cherry-pick the two commits onto a protected branch. Do not force-push.
3. Confirm equality:
   ```bash
   test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
   ```
4. Record the exact SHA as `BASELINE_SHA`. It is the expected value for Render
   and for `verify:deployed --expect-commit`.
5. Leave the untracked planning docs out of the code commit unless the user asks
   for them to be committed. They are not required for the deployed service.

Acceptance: `origin/main` contains both creator commits and the working tree has
no unintended source changes.

### 4.2 Add safe build-version information

Add a new pure module `src/build-info.ts`:

```ts
export interface BuildInfo {
  service: 'higher-or-lower-api';
  version: string;
  commit: string;          // full lowercase hex SHA, or "unknown"
  commitShort: string | null;
  builtAt: string | null;  // ISO-8601 only when BUILD_TIME is valid
  node: string;            // process.version, e.g. "v22.11.0"
  environment: string;     // "development" | "test" | "production"
}

export function buildInfo(
  nodeEnv: string,
  source: NodeJS.ProcessEnv = process.env,
): BuildInfo;
```

Rules:

- `version` is read once from the repository `package.json`. Use
  `readFileSync(join(process.cwd(), 'package.json'), 'utf8')` and cache the
  result. If reading/parsing fails, return `"unknown"`; do not throw and do not
  log the file contents.
- `commit` uses `SOURCE.BUILD_COMMIT` first, then
  `SOURCE.RENDER_GIT_COMMIT`. Accept only `/^[0-9a-f]{7,40}$/i`; lowercase it.
  Anything else becomes `"unknown"`. Render provides `RENDER_GIT_COMMIT`; set
  `BUILD_COMMIT` only as a fallback if the dashboard confirms it is absent.
- `commitShort` is the first 7 characters of a valid commit, otherwise `null`.
- `builtAt` uses `SOURCE.BUILD_TIME`. Accept only a parseable date; normalize it
  with `new Date(value).toISOString()`. Never substitute the current time.
- `node` is `process.version`.
- `environment` is the validated `env.nodeEnv` passed by the caller.
- The object must never contain `DATABASE_URL`, `DIRECT_URL`, Supabase keys,
  provider keys, request headers, tokens, hostnames, or an environment dump.

Mount an unauthenticated route in `src/app.ts` after `/health` and `/ready`:

```http
GET /api/v1/version
Cache-Control: no-store
```

Example response:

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

Do not require a game token or creator token. The global rate limiter remains
the only guard. Do not add a version field to every response or a build header;
the endpoint is sufficient and avoids accidental leakage.

Update `.env.example`:

```dotenv
# --- Build identity (safe to expose) -----------------------------------------
# Preferred: Render supplies RENDER_GIT_COMMIT automatically. If this service is
# hosted where that variable is absent, set BUILD_COMMIT to the deployed SHA.
# BUILD_TIME is optional and must be ISO-8601 if set.
BUILD_COMMIT=
BUILD_TIME=
```

Update `README.md` with a short "Build identity" subsection and add `/version`
to the HTTP table. Update `docs/openapi.yaml` with the path and a `BuildInfo`
schema. Do not bump `package.json` for this pass; the commit SHA is the
authoritative build identifier.

### 4.3 Make deployed verification cold-start aware

Update `scripts/verify-deployed.mjs` without weakening its safety rules:

- Keep the explicit `--base` / `API_BASE_URL` requirement and the loopback
  refusal unless `--allow-local` is passed.
- Add `--cold-start-timeout-ms <ms>` with a default of `120000`.
- Use that timeout for the **first** `/api/v1/health` request only. Subsequent
  requests keep the existing 30-second default.
- Record and print `firstRequestMs` so the operator can see the cold-start cost.
- Add a `Build version endpoint` check:
  - `GET /api/v1/version` returns HTTP 200.
  - `service === "higher-or-lower-api"`.
  - `version` and `node` are non-empty strings.
  - `commit` is `"unknown"` or 7–40 lowercase hex characters.
  - The response contains none of the forbidden substrings `DATABASE_URL`,
    `SUPABASE`, `TMDB`, `token`, `secret`, `password`.
- Add `--expect-commit <sha>`. When supplied, fail unless `commit` equals the
  supplied lowercase SHA. When omitted, print the observed commit but do not
  fail on a valid commit.
- Print a final line with `N passed, M failed, K skipped` exactly as today.
- Do not print any game or creator token. Do not weaken the existing session
  cleanup.

Update `docs/DEPLOYED_VERIFICATION.md` with the new flags, the expected
`/version` JSON, and the cold-start explanation.

### 4.4 Verify creator CRUD end to end

Local verification is mandatory:

```bash
docker compose up -d db
npm run prisma:migrate
npm run seed:fixtures
npm test
```

The creator suites must pass against PostgreSQL. They already cover ownership,
revision conflicts, draft/publish/unpublish/archive, payload caps, image-retention
behavior, and frozen snapshots. Do not rewrite them unless a real failure is
found. If a failure is found, fix only the failing behavior and add a focused
regression assertion.

Hosted verification is optional but strongly preferred. Add a separate script
`scripts/verify-creator-deployed.mjs` and `package.json` script
`"verify:creator": "node scripts/verify-creator-deployed.mjs"`.

Behavior:

- Load `.env.cloud` first (same pattern as `verify-deployed.mjs`).
- Require `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `CLOUD_TEST_EMAIL`,
  `CLOUD_TEST_PASSWORD`, and a database URL for cleanup. If credentials are
  absent, exit with a clear "not configured" message and do not claim a pass.
- Sign in with `@supabase/supabase-js` `auth.signInWithPassword`; never print the
  access token.
- Against the explicit deployed base URL, perform:
  1. `POST /api/v1/me/playsets` with 5 valid items → `201`, `PRIVATE`, `DRAFT`.
  2. `GET /api/v1/me/playsets/:id` → owner view includes numeric values.
  3. `PUT /api/v1/me/playsets/:id` with `expectedRevision` and 5 items → `200`,
     increments revision, returns to `DRAFT`.
  4. `POST /api/v1/me/playsets/:id/publish` → `PUBLISHED`.
  5. `GET /api/v1/playsets/:id` → public detail has no numeric `value` fields.
  6. `POST /api/v1/me/playsets/:id/unpublish` → `DRAFT`.
  7. `POST /api/v1/me/playsets/:id/archive` → `ARCHIVED`.
  8. `GET /api/v1/me/playsets/:id` without a token → `401`.
- Clean up only the created playset via Prisma (cascade deletes its items). The
  API's archive is not a delete; do not pretend it is. If cleanup fails, print
  the created id and a warning.
- Do not add a production login route, a test-login route, or a service-role key
  to the Render service.

If hosted creator credentials are unavailable, record the hosted creator CRUD
check as **SKIP** with the reason. Local database tests plus hosted Auth
verification are the minimum evidence; do not mark a skipped check as passed.

### 4.5 Review dependency findings

Re-run, from a clean install:

```bash
npm ci
npm audit
npm audit --omit=dev
```

Expected current findings (verify, do not assume):

- 9 total: 3 moderate, 4 high, 2 critical.
- Production-reachable: 3 high through
  `deepmerge-ts → @prisma/config → prisma`, reachable via the Prisma CLI/config
  loader, not the request runtime.
- `vitest`/`vite`/`tinypool`/`esbuild`/`@vitest/mocker` are dev-only.

Decision rules:

1. If a **stable** Prisma major at or above the non-vulnerable range is available
   and supports Node 22, upgrade `prisma` and `@prisma/client` together to the
   same major. Regenerate the client, then run typecheck, all tests, and build.
2. If the only fix is a prerelease or a major with incompatible behavior, do not
   ship it. Record an explicit accepted risk with rationale, review date, and the
   compensating fact that the vulnerable path is CLI/config, not the request
   runtime.
3. If a stable `vitest`/`vite` major removes the dev-only advisories and the test
   suite passes, upgrade the test toolchain. Otherwise document them as dev-only.
4. Do not run `npm audit fix --force` as the decision. Do not add lockfile
   `overrides` without re-running the full suite.
5. Update `docs/dependency-advisories.md` with the exact commands, observed
   output, chosen action, and residual risk.

Acceptance: every production-reachable high advisory is either fixed or
explicitly accepted with a written rationale. An unreviewed audit is not a pass.

### 4.6 Preserve the solo regression baseline

Do not modify:

- `src/games/engine.ts` constants or state transitions.
- `src/games/runtime.ts` queue/finalization/idle behavior.
- `src/games/service.ts` solo session creation or result semantics.
- Creator validation limits or ownership/revision semantics, unless a test proves
  a defect. Any such fix must be reported separately.

## 5. Things that must NOT change

- Classic and Time Attack rules, reveal timings, scoring, deadlines, hidden
  answers, and replay behavior.
- Game token format (`64` lowercase hex), hashing, expiry, and error envelope.
- Creator authentication boundary: only verified Supabase `user.id` becomes
  `creatorId`; guests remain account-free for solo.
- Creator publish limits: title 3–100, description ≤500, 5–200 items, at least
  two distinct normalized values, PUBLIC/UNLISTED only.
- Existing rate limits, CORS behavior, body caps, request IDs, and safe errors.
- The four existing application tables. Pass 1 adds no migration and no table.
- The Render service must remain one persistent instance; do not introduce
  scale-out, Redis, or Socket.IO in this pass.
- Do not merge `origin/backend-implementation` into `main`.
- Do not seed synthetic fixtures into a real-content production database.
- Do not expose any environment variable beyond the five safe build fields.

## 6. Edge cases

- **Remote rejects the push:** use a PR or cherry-pick; never force-push `main`
  or rewrite shared history.
- **Local and remote have diverged:** stop and report the divergence. Pass 1
  assumes the remote is an ancestor; it currently is.
- **Render cold start exceeds the timeout:** record the measured time and report
  a skip/failure. Do not silently pass or claim readiness.
- **`RENDER_GIT_COMMIT` absent or malformed:** return `commit: "unknown"`. If
  `--expect-commit` was supplied, fail with a clear message. Set `BUILD_COMMIT`
  in Render only after confirming the variable is absent.
- **`BUILD_TIME` malformed:** return `builtAt: null`; never use the current time.
- **`package.json` unreadable:** return `version: "unknown"`; the endpoint stays
  HTTP 200. Do not log the file path or contents.
- **Deploy lag:** poll `/version` for up to 5 minutes for the expected SHA. A
  health response alone is not proof that the new commit is live.
- **Hosted creator credentials absent:** mark the creator-hosted check SKIP, not
  PASS. Local DB tests still gate the pass.
- **Database test leftovers:** the creator suites delete only their own
  `creator-a`/`creator-b` rows. Do not reset a hosted database to make tests
  pass. If `tests/api.test.ts` sees unrelated content, use a disposable local
  database and record the condition.
- **Audit network failure:** report "not verified"; do not claim the advisories
  were reviewed.

## 7. Tests / verification commands

### 7.1 Pure and type checks

```bash
npm ci
npm run typecheck
DATABASE_URL= npm test
npm run build
```

Expected: typecheck clean; 43 pure tests pass; build emits `dist/`; database
suites are skipped without `DATABASE_URL`, not failed.

### 7.2 Local database suite

```bash
docker compose up -d db
npm run prisma:migrate
npm run seed:fixtures
npm test
```

Expected: all suites pass, including `tests/api.test.ts`,
`tests/creator-playsets.test.ts`, and `tests/creator-auth.test.ts`.

### 7.3 New build-info tests

Add `tests/build-info.test.ts`:

- `buildInfo('production', { RENDER_GIT_COMMIT: '<40hex>' })` returns the
  lowercase SHA and a 7-character `commitShort`.
- `BUILD_COMMIT` takes precedence over `RENDER_GIT_COMMIT`.
- Invalid/missing commit returns `"unknown"` and `commitShort: null`.
- Valid `BUILD_TIME` is normalized; invalid `BUILD_TIME` becomes `null`.
- Serialized output does not contain any forbidden secret key.
- `GET /api/v1/version` returns 200 with the expected shape. Use a stub
  `PrismaClient` and a `GameRuntime` with a no-op finalizer; this test must not
  require a database.
- The version route is reachable without `Authorization`.

### 7.4 Deployed verification

```bash
npm run verify:deployed -- \
  --base https://higherorlower-api.onrender.com \
  --cold-start-timeout-ms 120000 \
  --expect-commit "$BASELINE_SHA"
```

Expected: health, readiness, catalog, Classic, Time Attack, credentials, CORS,
rate-limit headers, and build version pass. The output records the first-request
latency. No tokens are printed.

### 7.5 Optional hosted creator verification

```bash
npm run verify:creator -- \
  --base https://higherorlower-api.onrender.com
```

Expected: create/get/update/publish/public-preview/unpublish/archive/401 pass, or
a clear SKIP when `.env.cloud` lacks the designated test account. Cleanup removes
only the created playset.

## 8. Evidence to capture for review

The implementer must return these artifacts to the reviewer:

```bash
git log --oneline -5
git rev-parse HEAD
git rev-parse origin/main
git status --short

npm run typecheck
DATABASE_URL= npm test
npm test                    # with the local database running
npm run build

curl -s https://higherorlower-api.onrender.com/api/v1/version
npm run verify:deployed -- \
  --base https://higherorlower-api.onrender.com \
  --cold-start-timeout-ms 120000 \
  --expect-commit "$BASELINE_SHA"
npm run verify:creator -- --base https://higherorlower-api.onrender.com  # optional/SKIP

npm audit
npm audit --omit=dev
```

Also capture:

- The Render deploy log showing the deployed commit, or the dashboard
  branch/build/start settings.
- The exact Render environment variable names present, without values.
- Test summaries with pass/fail/skip counts.
- The dependency decision and any residual accepted risk.
- The first-request latency after a deliberate idle/cold start, if the service
  is on a free plan.

## 9. Acceptance criteria

Pass 1 is complete only when all of the following are true:

- [ ] `origin/main` contains both local creator commits; local and remote SHAs
      match; no history was rewritten.
- [ ] Render deploys `main` and `/api/v1/version.commit` equals the recorded
      baseline SHA.
- [ ] `/api/v1/version` returns only the five safe build fields plus service
      name; no secrets or environment dump; no auth required.
- [ ] `npm run typecheck`, `DATABASE_URL= npm test`, the database suite, and
      `npm run build` pass.
- [ ] All 43 existing pure tests remain green; no solo/creator regression.
- [ ] Creator CRUD passes locally against PostgreSQL; hosted creator CRUD passes
      or is explicitly SKIP with the missing-credential reason.
- [ ] `verify:deployed` passes after a cold start, including the new version
      check; no token is printed.
- [ ] `npm audit` and `npm audit --omit=dev` are re-run and recorded; every
      production high advisory is fixed or explicitly accepted with rationale.
- [ ] OpenAPI, README, `.env.example`, and deployed-verification docs describe
      the version endpoint and the new verification flags.
- [ ] No gameplay, creator-limit, schema, or database behavior changed.

## 10. Rollback

- The version endpoint and docs are additive. If they cause a problem, revert the
  Pass 1 commit; no migration needs reversing.
- If a dependency upgrade causes a regression, revert `package.json` and
  `package-lock.json` together, restore the documented accepted-risk entry, and
  keep the baseline tests green.
- If the Render deploy is wrong, roll back the Render service to the previous
  deploy. Do not reverse migrations; Pass 1 adds none.
- If the creator-hosted check reveals a real defect, fix forward with a focused
  regression test; do not rewrite the creator API or weaken ownership checks.

## 11. Out of scope

- Category catalog and provider refresh (Pass 2/3).
- Room lifecycle and multiplayer (Pass 5/6/7).
- Images and Supabase Storage.
- Frontend integration.
- Scale-out, Redis, or restart recovery of live sessions.
- Resolving every dev-only dependency advisory if a major upgrade would destabilize
  the test toolchain.
