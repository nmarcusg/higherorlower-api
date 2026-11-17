# Pass 2 Review — Backend-Owned Category Catalog

**Review date:** 17 November 2026
**Scope:** catalog table/definitions, public endpoints, seeded metadata, docs.

## Result

Pass 2 is **conditionally complete**. All locally executable checks pass. Render
remains unreachable from the sandbox (`curl` timeout, HTTP 000), so the deployed
catalog is not independently verified here.

## What changed

- Added `categories` as the fifth table with a forward-only migration
  `20261117060355_category_catalog`.
- Added `src/catalog/definitions.ts` with exactly 11 stable IDs and provider
  mappings.
- Added `src/catalog/service.ts` with computed availability, freshness,
  synthetic detection, safe previews, and idempotent seeding.
- Added public `GET /api/v1/categories` and `GET /api/v1/categories/:id`.
- Seed now creates/updates the 11 category rows without overwriting refresh
  metadata.
- Added optional provider key parsing (`RAWG`, `YOUTUBE`, `TWITCH`, `SPOTIFY`).
- Updated OpenAPI, README, `.env.example`, cloud table checks, deployed verifier,
  and added a Postman catalog collection.
- No solo/creator route or rule changed.

## Catalog status observed locally

Seed fixtures are synthetic, so playable fixture-backed categories are
`DEGRADED`, not `SUPPORTED`:

| Category | Availability | Playable |
| --- | --- | --- |
| `movie-rating` | DEGRADED (synthetic) | yes |
| `game-rating` | DEGRADED (synthetic) | yes |
| `game-player-count` | DEGRADED (synthetic) | yes |
| `movie-release-date` | UNAVAILABLE (no linked content yet) | no |
| `movie-gross-revenue` | UNAVAILABLE (no linked content yet) | no |
| `game-release-date` | UNAVAILABLE (adapter not implemented) | no |
| `youtube-subscribers` | UNAVAILABLE (adapter not implemented) | no |
| `twitch-followers` | UNAVAILABLE (adapter not implemented) | no |
| `music-album-count` | UNAVAILABLE (adapter not implemented) | no |
| `music-monthly-listeners` | UNAVAILABLE (no public API) | no |
| `music-album-release-date` | UNAVAILABLE (adapter not implemented) | no |

This is truthful for the current backend: five categories have useful adapters,
six do not yet. Pass 3 adds refresh commands for the five implemented adapters
and can extend the rest later.

## Verified checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` against local PostgreSQL | PASS — 113 passed, 14 skipped (opt-in cloud/Supabase) |
| `npm run build` | PASS |
| Local full `verify:deployed` | PASS — **23 passed, 0 failed, 0 skipped** |
| `GET /categories` | PASS — 11, explicit statuses |
| `GET /categories/movie-rating` | PASS — safe preview, no numeric values |
| `GET /categories/music-monthly-listeners` | PASS — UNAVAILABLE, no preview |
| Unknown category | PASS — 404 safe envelope |
| Catalog read with provider `fetch` disabled | PASS — no provider call |
| Render deployed catalog | **BLOCKED** — target unreachable from sandbox |

## Reviewer acceptance checklist

- [x] 11 stable definitions with unique IDs/order.
- [x] `categories` table + migration; no FK to playsets.
- [x] Idempotent seed that preserves refresh metadata.
- [x] Public list/detail endpoints and safe previews.
- [x] Explicit `SUPPORTED` / `DEGRADED` / `UNAVAILABLE` semantics.
- [x] No numeric values in public output.
- [x] Existing solo/creator tests green.
- [x] OpenAPI/Postman/README/cloud checks updated.
- [ ] Deployed Render catalog proof — blocked from sandbox.

## Residual risks / next pass

- Five categories remain without adapters. That is explicit, not hidden.
- `playsetId` is a logical link without a foreign key by design; a missing
  playset yields `UNAVAILABLE`, not a crash.
- Pass 3 must replace the legacy `import:providers` workflow with repeatable,
  per-category refresh commands, dedupe/validation, truthful dates, and overwrite
  protection, and must keep provider calls out of scoring.
