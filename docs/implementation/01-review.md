# Pass 1 Review — Verified Backend Baseline

**Review date:** 17 November 2026
**Implementation commit:** `2c86b2f` (`feat(baseline): expose safe build identity and cold-start verification`)
**Remote:** pushed `5893c56..2c86b2f` to `origin/main`

## Result

Pass 1 is **conditionally complete**. All locally executable checks pass. The
Render proof and the optional hosted creator CRUD proof could not be run from the
implementation sandbox:

- `https://higherorlower-api.onrender.com` timed out from this environment
  (`curl` exit 28, HTTP 000) on repeated attempts.
- `.env.cloud` does not contain a designated creator test account in this
  environment, so the hosted creator smoke check is SKIP.

These are recorded as **not verified**, not as passes. The commands to close
them are in the acceptance section.

## What changed

- `src/build-info.ts` — safe build identity from `package.json`,
  `BUILD_COMMIT` / `RENDER_GIT_COMMIT`, `BUILD_TIME`, Node, and environment.
- `src/app.ts` — unauthenticated `GET /api/v1/version` with
  `Cache-Control: no-store`.
- `tests/build-info.test.ts` — pure and HTTP tests, including secret-leak checks.
- `scripts/verify-deployed.mjs` — cold-start timeout, version check,
  `--expect-commit` with short/full SHA matching, preserved session cleanup.
- `scripts/verify-creator-deployed.mjs` + `verify:creator` — optional hosted
  creator CRUD smoke check with scoped DB cleanup.
- `docs/openapi.yaml`, `README.md`, `.env.example`,
  `docs/DEPLOYED_VERIFICATION.md` — contract and operator documentation.
- `docs/dependency-advisories.md` — current audit decision.
- `docs/implementation/00-roadmap.md`,
  `docs/implementation/01-verified-baseline.md` — planning docs.

No gameplay, creator-limit, schema, or migration change was made.

## Verified checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `DATABASE_URL= npm test` | PASS — 64 passed, 53 skipped (opt-in cloud/Supabase) |
| `npm test` against local PostgreSQL | PASS — 103 passed, 14 skipped (opt-in cloud/Supabase) |
| `npm run build` | PASS |
| Local production build, `GET /api/v1/version` | PASS — reports `2c86b2f` when `BUILD_COMMIT` is set |
| Local production build, full `verify:deployed` | PASS — **22 passed, 0 failed, 0 skipped** |
| Deployed Render verification | **BLOCKED** — target unreachable from sandbox |
| Hosted creator CRUD | **SKIP** — no designated test account |

The local deployed verifier exercised health, readiness, version, catalog,
Classic, Time Attack, hidden-answer omission, duplicate/stale answers,
credentials, CORS, rate-limit headers, and cleanup.

## Dependency decision

- `body-parser` 1.20.8 → 1.20.9 and `qs` 6.16.0 → 6.16.2 via non-forced
  `npm audit fix`.
- `zod` 3.24.x → 4.6.7. Typecheck, all tests, and build pass.
- `prisma` 7.10.1 was evaluated to remove the remaining `deepmerge-ts` high. It
  requires the Prisma 7 `prisma.config.ts` + adapter migration, so it was
  reverted. This is deferred to a dedicated pass.
- Remaining: `npm audit --omit=dev` reports **3 high**, all the accepted
  `deepmerge-ts → @prisma/config → prisma` CLI/config chain. Not request-runtime
  reachable. Documented in `docs/dependency-advisories.md`.
- Dev-only `vitest`/`vite`/`tinypool`/`esbuild` advisories remain.

## Reviewer acceptance checklist

- [x] Local `main` contains both creator commits and the Pass 1 commit.
- [x] `origin/main` was fast-forwarded to `2c86b2f`; no history rewrite.
- [x] `/api/v1/version` exists and is tested.
- [x] Build identity exposes no forbidden secret-like fields.
- [x] Typecheck, pure tests, DB tests, and build pass.
- [x] Local production verifier passes 22/22, including the version check.
- [x] Dependency findings re-run and recorded.
- [x] No gameplay/creator/schema behavior changed.
- [ ] Render `/api/v1/version` reports `2c86b2f` — blocked from sandbox.
- [ ] Hosted creator CRUD smoke check — skipped without credentials.

## Commands to close the blocked checks

```bash
# From a network-enabled machine with Render access:
npm run verify:deployed -- \
  --base https://higherorlower-api.onrender.com \
  --cold-start-timeout-ms 120000 \
  --expect-commit 2c86b2f

# Optional, after adding CLOUD_TEST_EMAIL/PASSWORD to .env.cloud:
npm run verify:creator -- --base https://higherorlower-api.onrender.com
```

Expected: `verify:deployed` reports 22/22 (no failures), and
`verify:creator` reports 7/7 or an explicit SKIP.

## Next pass

Pass 2 (backend-owned category catalog) starts only after this review. Its
implementation contract will be written before code changes, including the
11 stable category IDs, provider mapping, availability/freshness semantics, and
the public catalog/preview endpoints.
