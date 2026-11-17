# Pass 3 — Reliable Content Ingestion

**Implementation contract (implemented in this pass).** Provider refresh is a
manual, explicit command. It never runs in a request or scoring path.

## 1. Problem / desired behavior

The legacy importer fetched four fixed sets, replaced items without a dry run or
per-category selection, had no duplicate policy, and did not update catalog
freshness. The backend needs repeatable category-level refresh with validation,
truthful provenance, overwrite protection, and a frozen session snapshot.

Required behavior:

- `catalog:list` shows the 11 IDs, providers, adapters and linked playsets.
- `catalog:refresh --all` or repeated `--category <id>` refreshes selected
  categories.
- `--dry-run` fetches and validates without writing.
- `--force` is required to overwrite an existing non-synthetic playset.
- Values must be finite and in the same stored range/scale as creator playsets.
- Duplicate items are removed deterministically.
- Source years/dates are truthful; missing values stay null.
- A failed refresh records `FAILED` on the category and preserves cached content.
- Provider calls never run during session creation, answers, scoring, or catalog
  reads.
- Sessions keep the content revision captured at creation.

## 2. Implemented design

### Providers

`src/catalog/adapters.ts` implements:

- TMDB popular movies → `movie-rating` (vote average).
- TMDB popular movies → `movie-release-date` (UTC epoch days; display ISO date).
- TMDB popular movies + movie details → `movie-gross-revenue` (USD; display
  human-readable).
- SteamSpy top-100 → `game-rating` (positive review %, minimum 50 reviews).
- SteamSpy top-100 → `game-player-count` (concurrent users).

Fixed hosts only. A per-refresh cache shares the TMDB popular and SteamSpy
responses across categories. Errors include only a safe status message; they never
include the URL or API key.

Adapters for RAWG, YouTube, Twitch and Spotify remain absent. Those categories
are `UNAVAILABLE`; no scraping is added for monthly listeners.

### Validation and duplicate policy

`prepareItems` in `src/catalog/refresh.ts`:

- Rejects `NaN`, `Infinity`, non-numbers, and magnitudes ≥ `1e24`.
- Normalizes values to 6 decimal places.
- Trims/collapses item names.
- Deduplicates by case-insensitive `name|sourceYear`; the first provider-order
  item wins (provider order is popularity/rank). Different years are preserved
  for remakes.
- Drops invalid source years to `null` rather than inventing one.
- Requires 2–200 items and at least two distinct stored values.

### Overwrite protection and transactions

- Existing empty/all-synthetic playsets may be replaced without `--force`.
- Any non-synthetic existing playset is skipped unless `--force`.
- A real refresh writes playset metadata, increments `revision`, replaces items,
  and updates `categories.lastRefreshedAt/lastRefreshStatus` in one transaction.
- A failed refresh updates only the category status/error; existing items and
  revision are untouched.
- `--dry-run` writes nothing.

### Session freeze and provider isolation

- `loadSessionContent` reads the playset and its items in one query; the session
  snapshot stores that revision and item list.
- Refresh writes playsets/items atomically, so a session creation sees one
  consistent revision.
- No catalog/provider module is imported by the engine or scoring path.

### CLI

```bash
npm run catalog:list
npm run catalog:refresh -- --all --dry-run
npm run catalog:refresh -- --all
npm run catalog:refresh -- --category movie-rating --category game-rating
npm run catalog:refresh -- --category movie-rating --force
```

`npm run import:providers` remains an alias for `catalog:refresh --all`.
Exit code is non-zero only when at least one selected category fails.

## 3. Things that must NOT change

- Solo Classic/Time Attack rules, timers, reveal, hidden answers.
- Creator CRUD ownership/revision/publish/archive rules.
- Public catalog/playset payload shapes; public previews remain value-free.
- No provider request during a request path.
- No synthetic fixtures in a real deployment.
- No scraping of Spotify monthly listeners.

## 4. Edge cases

- Provider returns fewer than two usable or distinct items → `FAILED`, cached
  content preserved.
- Provider returns duplicate names → first wins; duplicates counted.
- Provider date malformed → `sourceYear: null`; chronology items with no valid
  date are omitted.
- Missing provider key → `unavailable`, no fetch attempted.
- Existing non-synthetic set + no `--force` → `skipped`; provider data is fetched
  and validated but not written.
- Category row missing (unseeded) → refresh fails safely; run `seed:fixtures`.
- A session created before refresh keeps its old snapshot and revision.
- A failed refresh does not change `revision` or items.

## 5. Tests

`tests/catalog-refresh.test.ts` covers:

- Non-finite/out-of-range rejection.
- Duplicate name+year handling and remake preservation.
- Minimum item/distinct-value checks.
- 6-dp normalization and `maxItems`.
- TMDB rating/date/revenue mapping with truthful source years.
- SteamSpy rating/player-count mapping with null source years.
- Safe provider errors without the API key.
- UTC epoch-day conversion and invalid dates.
- Create → skip-without-force → force-update.
- Dry-run does not create a playset.
- Failure records `FAILED` without deleting/replacing content.
- Session snapshot unchanged across a refresh.
- Session creation/read path with `fetch` forced to throw.

## 6. Verification commands

```bash
npm run typecheck
npm run catalog:list
npm run catalog:refresh -- --category music-monthly-listeners --dry-run
npm test
npm run build
```

## 7. Acceptance criteria

- [x] Explicit `catalog:list` and `catalog:refresh` commands.
- [x] Per-category and `--all` selection, `--dry-run`, `--force`.
- [x] Finite values, 6-dp normalization, 2–200 items, ≥2 distinct values.
- [x] Deterministic duplicate handling.
- [x] Truthful `sourceYear`/chronology values; no invented dates.
- [x] Non-synthetic overwrite protection.
- [x] Atomic writes and revision increment.
- [x] Failed refresh preserves content and records `FAILED`.
- [x] Catalog freshness updated on success.
- [x] No provider calls in scoring/session/catalog-read paths.
- [x] Session snapshots remain frozen across refresh.
- [x] Full test suite and build pass.
