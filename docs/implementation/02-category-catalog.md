# Pass 2 — Backend-Owned Category Catalog

**Implementation contract for review. This pass adds catalog data and public
catalog endpoints; it does not add provider refresh commands yet.**

## 1. Problem / desired behavior

The API currently exposes only playsets. The product has 11 named categories with
different metrics, providers, provenance, freshness and availability, but that
knowledge lives in frontend adapters and chat history. The backend must own the
catalog so clients can render a stable category menu and know which categories
are actually playable or refreshable.

Desired end state:

- Exactly 11 stable category IDs exist, independent of playset UUIDs.
- Each category declares its domain, value kind, metric name/unit, provider,
  provider metric, provenance, linked system playset, and adapter availability.
- Public `GET /api/v1/categories` returns metadata for all 11.
- Public `GET /api/v1/categories/:id` adds safe preview items when the category is
  playable. Numeric comparison values are never exposed.
- Availability is explicit and truthful:
  - `SUPPORTED` — playable real content, adapter and credentials present, last
    refresh not failed.
  - `DEGRADED` — playable but synthetic, credential-less cached content, or a
    failed last refresh.
  - `UNAVAILABLE` — no adapter, no usable published content, or otherwise not
    playable.
- Freshness is exposed from persisted refresh metadata.
- Existing solo and creator APIs remain unchanged.

## 2. Verified current state

- No `categories` table or catalog module exists.
- `playsets` already has stable system IDs: `system-movies`,
  `system-games-players`, `system-games-reviews`, `system-countries`.
- `src/playsets/imports.ts` already contains TMDB and SteamSpy adapters and
  finite-value validation. These are the only useful provider workflows currently
  in the API.
- Public playset detail already strips numeric values and returns safe previews.
- The four-table comments and cloud checks assume exactly the four gameplay
  tables; they must be updated to include the catalog table.
- `World Bank / countries` is not one of the 11 requested entertainment
  categories. Keep the existing `system-countries` row for compatibility but do
  not catalog it.

## 3. Stable category IDs and mappings

| ID | Domain | Value kind | Metric | Provider | Linked system playset |
| --- | --- | --- | --- | --- | --- |
| `movie-rating` | MOVIE_SERIES | RATING | TMDB vote average /10 | TMDB | `system-movies` |
| `movie-release-date` | MOVIE_SERIES | CHRONOLOGY | Release date | TMDB | `system-movies-release-date` |
| `movie-gross-revenue` | MOVIE_SERIES | CURRENCY | Worldwide gross USD | TMDB | `system-movies-revenue` |
| `game-rating` | GAMING | RATING | Positive review percentage | SteamSpy | `system-games-reviews` |
| `game-player-count` | GAMING | COUNT | Concurrent players | SteamSpy | `system-games-players` |
| `game-release-date` | GAMING | CHRONOLOGY | Release date | RAWG | `system-games-release-date` |
| `youtube-subscribers` | SOCIAL_MEDIA | COUNT | Subscriber count | YouTube Data API | `system-youtube-subscribers` |
| `twitch-followers` | SOCIAL_MEDIA | COUNT | Follower count | Twitch Helix | `system-twitch-followers` |
| `music-album-count` | MUSIC | COUNT | Album count | Spotify Web API | `system-music-albums` |
| `music-monthly-listeners` | MUSIC | COUNT | Monthly listeners | Spotify (not publicly exposed) | none |
| `music-album-release-date` | MUSIC | CHRONOLOGY | Album release date | Spotify Web API | `system-music-release-dates` |

Only the five TMDB/SteamSpy categories have an adapter in this pass:

- TMDB: `movie-rating`, `movie-release-date`, `movie-gross-revenue`
- SteamSpy: `game-rating`, `game-player-count`

The remaining six are explicitly `UNAVAILABLE` until their adapters are added in
Pass 3 or later. `music-monthly-listeners` remains unavailable because Spotify's
public Web API does not expose monthly listeners; do not scrape.

## 4. Required data model

Add a fifth table, `categories`. It is catalog metadata, not a player table.
`playsetId` is a nullable logical link (no foreign key), matching the existing
`playsets.creatorId` approach and allowing a category to exist before its system
playset is imported.

```prisma
enum CategoryDomain {
  MOVIE_SERIES
  GAMING
  SOCIAL_MEDIA
  MUSIC
}

enum CategoryValueKind {
  RATING
  COUNT
  CURRENCY
  CHRONOLOGY
}

enum CatalogRefreshStatus {
  NEVER
  SUCCEEDED
  FAILED
}

model Category {
  id                String               @id
  title             String
  description       String
  domain            CategoryDomain
  valueKind         CategoryValueKind
  metricName        String
  metricUnit        String
  providerKey       String
  providerMetric    String
  providerUrl       String?
  provenanceLabel   String
  playsetId         String?              @unique
  lastRefreshedAt   DateTime?
  lastRefreshStatus CatalogRefreshStatus @default(NEVER)
  lastRefreshError  String?
  sortOrder         Int                  @default(0)
  createdAt         DateTime             @default(now())
  updatedAt         DateTime             @updatedAt

  @@index([sortOrder])
  @@map("categories")
}
```

Do not add a relation on `Playset` and do not add a foreign key. Availability is
computed from the definition, the linked playset, provider configuration, and
persisted refresh metadata; do not store a second, easily stale `availability`
column.

## 5. Required files and behavior

### 5.1 `src/catalog/definitions.ts`

Export a frozen `CATEGORY_DEFINITIONS` array with the 11 rows above. Each entry
contains the static metadata and:

- `adapter: 'tmdb' | 'steamspy' | null`
- `providerKey: 'TMDB' | 'STEAMSPY' | 'RAWG' | 'YOUTUBE' | 'TWITCH' | 'SPOTIFY' | 'NONE'`
- `unsupportedReason?: string` — only for a permanently unavailable category
  (`music-monthly-listeners`).

Also export pure helpers:

- `categoryDefinition(id)` — lookup by stable ID.
- `isProviderConfigured(definition, env)`:
  - TMDB → `Boolean(env.tmdbApiKey)`
  - STEAMSPY → `true`
  - RAWG → `Boolean(env.providerKeys.rawg)`
  - YOUTUBE → `Boolean(env.providerKeys.youtube)`
  - TWITCH → both client id and secret
  - SPOTIFY → both client id and secret
  - NONE → `false`

Do not claim an adapter exists when it does not. `adapter: null` wins over
credentials.

### 5.2 `src/env.ts`

Add optional provider keys without making them required:

```ts
providerKeys: {
  rawg?: string;
  youtube?: string;
  twitchClientId?: string;
  twitchClientSecret?: string;
  spotifyClientId?: string;
  spotifyClientSecret?: string;
}
```

Map from `RAWG_API_KEY`, `YOUTUBE_API_KEY`, `TWITCH_CLIENT_ID`,
`TWITCH_CLIENT_SECRET`, `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`. Empty
strings become `undefined`. Update every test `Env` literal.

### 5.3 `src/catalog/service.ts`

- `seedCatalogDefinitions(prisma)` — idempotent upsert of the 11 definitions.
  On create, set static metadata and `lastRefreshStatus: 'NEVER'`. On update,
  refresh static metadata only; never overwrite `lastRefreshedAt`,
  `lastRefreshStatus`, or `lastRefreshError`.
- `listCategories(prisma, env)` — merge persisted rows with definitions so all 11
  are returned even before seeding. Sort by `sortOrder`, then `id`.
- `getCategory(prisma, env, id)` — return `null` for an unknown definition.
- Shared computation:
  - `playable` = linked playset is `PUBLISHED`, visibility is `PUBLIC` or
    `UNLISTED`, item count ≥ 2, and at least two distinct numeric values exist.
  - `synthetic` = every item `sourceLabel` matches `/synthetic/i` (empty content
    is not synthetic for this flag).
  - `itemCount` from the linked playset.
  - Preview items are the first 5 items by `sortOrder` with only
    `{ id, name, imageUrl, sourceLabel, sourceYear }`. Never include `value`.
  - `availability` order:
    1. `adapter === null` → `UNAVAILABLE` with
       `definition.unsupportedReason ?? 'This category is not available yet.'`
    2. not playable → `UNAVAILABLE` with `'No published content is available.'`
    3. synthetic → `DEGRADED` with `'Only synthetic development data is available.'`
    4. provider not configured → `DEGRADED` with
       `'Cached content is available, but provider credentials are not configured.'`
    5. `lastRefreshStatus === 'FAILED'` → `DEGRADED` with
       `'The last provider refresh failed; cached content is served.'`
    6. otherwise `SUPPORTED`.
  - `freshness` = `{ lastRefreshedAt: ISO string | null, lastRefreshStatus: 'NEVER' | 'SUCCEEDED' | 'FAILED' }`.
  - `provider` = `{ key, metric, url }`.
  - `provenance` = `{ label, sourceUrl }`.
  - `metric` = `{ name, unit }`.

Avoid N+1 queries for the list: load linked playsets in one query with counts,
preview-safe item fields, and values needed for distinctness.

### 5.4 `src/catalog/routes.ts` and `src/catalog/schemas.ts`

Mount at `/api/v1/categories` in `src/app.ts` before the games router. No auth.

- `GET /api/v1/categories`
  - `200 { total: 11, categories: CategorySummary[] }`
  - No pagination; the catalog is fixed and small.
- `GET /api/v1/categories/:id`
  - Stable ID pattern `^[a-z0-9][a-z0-9-]{0,63}$`.
  - `200 CategoryDetail` including `preview` (array, possibly empty) when
    playable; `preview: []` when not.
  - `404 NOT_FOUND` for an unknown ID.
- Global rate limiting and safe error envelope apply unchanged.

Public shape:

```json
{
  "id": "movie-rating",
  "title": "Movie Rating",
  "description": "Audience vote averages for currently popular films.",
  "domain": "MOVIE_SERIES",
  "valueKind": "RATING",
  "metric": { "name": "TMDB vote average", "unit": "/10" },
  "provider": { "key": "TMDB", "metric": "vote_average", "url": "https://www.themoviedb.org/" },
  "provenance": { "label": "TMDB popular titles", "sourceUrl": "https://www.themoviedb.org/" },
  "availability": "DEGRADED",
  "unavailableReason": "Only synthetic development data is available.",
  "freshness": { "lastRefreshedAt": null, "lastRefreshStatus": "NEVER" },
  "playable": true,
  "playsetId": "system-movies",
  "itemCount": 20,
  "synthetic": true,
  "preview": [
    { "id": "...", "name": "...", "imageUrl": null, "sourceLabel": "...", "sourceYear": 2024 }
  ]
}
```

`CategorySummary` omits `preview`; `CategoryDetail` adds it. Do not expose
numeric values, snapshots, provider credentials, or refresh error text.

### 5.5 Seed and table-count updates

- Call `seedCatalogDefinitions` from `prisma/seed.ts` after the synthetic
  playsets. Report the category count.
- Update `scripts/cloud-verify.mjs` and `tests/cloud-integration.test.ts`
  `APP_TABLES` to include `categories`; rename "four application tables" wording
  to "application tables".
- Update `prisma/schema.prisma` header, `README.md` database/table/API sections,
  and `docs/SUPABASE_CLOUD_VERIFICATION.md` from four tables to five.
- Do not add placeholder playsets for unavailable categories.

## 6. Things that must NOT change

- Classic/Time Attack solo rules and routes.
- Creator ownership/revision/publish/archive behavior and limits.
- Public playset payloads (no new numeric values; `/playsets` shape unchanged).
- Existing game token, rate limit, CORS, body cap, and error envelope behavior.
- The existing `system-countries` playset; leave it out of the catalog.
- Provider calls during scoring: catalog reads must not fetch from providers.
- One process, Prisma, no Redis, no Socket.IO in this pass.

## 7. Edge cases

- Categories table not seeded / migration not applied: the API may fail like any
  other DB-backed route. Do not silently invent data; seed is part of deployment.
- Category row exists but linked playset is missing, archived, private, or has
  fewer than two distinct values: `playable: false`, `UNAVAILABLE`.
- Category row exists but `playsetId` points to synthetic content: `DEGRADED`,
  never `SUPPORTED`.
- Provider credentials absent: synthetic content still previews, but status is
  `DEGRADED`, not `SUPPORTED`.
- Last refresh failed: cached playable content is `DEGRADED`, not `UNAVAILABLE`.
- Unknown category ID: `404`, not an empty 200.
- Numeric-value leak attempts: previews must not contain `value`; test recursively.
- A category with no adapter (including monthly listeners) must remain
  `UNAVAILABLE` even if someone later links a playset to it.

## 8. Tests

Pure:

- Exactly 11 definitions, unique IDs, unique sort orders.
- Every definition has a supported domain/value kind, metric, provider, and
  provenance.
- Mapping table matches the contract.
- Monthly listeners has no adapter and a permanent unsupported reason.
- `isProviderConfigured` honors each credential shape.

Database/API (`describe.skipIf(!DATABASE_URL)`):

- Seed creates/updates 11 categories idempotently.
- `GET /categories` returns 11, sorted, with explicit statuses.
- Synthetic supported categories are `DEGRADED`; unimplemented ones are
  `UNAVAILABLE`.
- `GET /categories/movie-rating` is playable and previews omit numeric values.
- `GET /categories/music-monthly-listeners` is `UNAVAILABLE`, `playable: false`.
- Unknown ID returns 404 with the safe error envelope.
- Archived/private/missing linked playsets are not playable.
- No provider `fetch` occurs during catalog reads.

## 9. Verification commands

```bash
npm run typecheck
DATABASE_URL= npm test
npm run prisma:migrate
npm run seed:fixtures
npm test
npm run build
```

Plus local production verifier after the change:

```bash
PORT=3100 npm start
CLOUD_ENV_FILE=.env npm run verify:deployed -- \
  --base http://127.0.0.1:3100 --allow-local --expect-commit "$(git rev-parse HEAD)"
```

## 10. Acceptance criteria

- [ ] 11 stable category IDs exist in one backend definition module.
- [ ] `categories` table + migration exist; no foreign key to playsets.
- [ ] Seed is idempotent and preserves refresh metadata.
- [ ] `GET /categories` and `GET /categories/:id` are public, documented, and
      return all 11 with explicit availability/freshness.
- [ ] Playable categories expose safe previews with no numeric values.
- [ ] Unimplemented/keyless categories are truthful (`UNAVAILABLE`/`DEGRADED`).
- [ ] Existing solo/creator tests remain green.
- [ ] OpenAPI, Postman/HTTP docs, README, and cloud table checks are updated.
- [ ] No provider request occurs in a catalog read or scoring path.
