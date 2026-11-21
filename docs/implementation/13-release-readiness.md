> Historical record: HP healing was later added in `pvp-speed-hp-1.0.1` (10 HP per correct answer, capped at 100).

# Release readiness follow-up

Starting commit: `cbf53d4`. Backend only; no hosting purchase, dependency upgrade,
schema migration, gameplay-rule change or frontend change.

## Corrections

- The production Socket.IO options enforce the exact frontend origin allowlist
  at the Engine.IO handshake for both polling and WebSocket. Missing Origin
  remains allowed for server-side clients; membership authentication is separate.
- The multi-client runner subscribes before start, handles independent score-race
  question streams, completes the full five-minute match, skips eliminated HP
  answers, checks failed acknowledgements/results, and ends rooms on errors.
- `catalog:init` upserts only the 11 category definitions and preserves content
  and refresh status. A new deployment need not seed synthetic playsets to
  initialize metadata.
- Non-forced imports recheck overwrite protection inside the transaction, after
  a per-playset advisory lock and existing-row lock. Concurrent imports of a
  missing playset cannot overwrite the first real dataset without `--force`.
- Fixture helpers no longer load environment files or import the Prisma runtime
  when imported. Vitest pins an absent database URL to an empty value before test
  imports, so database suites require an explicit connection.
- Deployment documentation now describes current creator routes, migration
  inventory, verification prerequisites, fixture risks and single-process limits.

## Production-process acceptance

The parent verifier used a newly migrated disposable local database, the built
`dist/server.js`, actual HTTP requests, actual Socket.IO clients, and the shipped
runner. No gameplay durations were shortened.

Final typecheck and production build passed. The complete suite on a separately
migrated disposable database passed **197 tests, with 14 opt-in hosted tests
skipped**. A catalog-only run with DATABASE_URL unset passed five pure tests and
skipped all six database tests, verifying the new opt-in guard. No database URL
is emitted by the seed-import regression.

| Check | Result |
| --- | --- |
| HTTP verifier | 30 passed, 0 failed, 0 skipped; scoped cleanup reported successful |
| Origin policy | Allowed, disallowed and absent Origin checked over polling and WebSocket |
| PVP_SPEED | Full match, 2 players, persisted FINISHED results |
| PVP_SPEED_STREAK | Full match, 3 players, persisted FINISHED results |
| PVP_SPEED_HP | Full match, 8 players, persisted FINISHED results |
| PVP_SCORE_RACE | Full five-minute match, 3 players, 1,612 accepted answers, persisted FINISHED results |
| Restart | Running room and solo cancelled; lobby and finalized results preserved |
| Record cleanup | Dry run changed nothing; apply removed only an expired terminal test session/results |
| Catalog initialization | Repeated initialization on empty database created 11 definitions and zero playsets/items |
| Live SteamSpy dry run | Two categories validated, 20 items each; no content or freshness writes |

Separate live SteamSpy imports into another disposable database produced
`SUPPORTED`, non-synthetic game-rating and game-player-count categories, each
with 20 items. Both started rooms with frozen 20-item snapshots. No TMDB key is
configured locally, so live TMDB acceptance is not claimed.

All disposable databases were removed. Hosted acceptance is separate: the Render
health probe timed out after 120 seconds with zero response bytes, and hosted
read-only database inspection could not complete. No hosted configuration,
migration, content, push or deployment change was performed.

## Test isolation incident

During this pass, a subagent attempted to run a catalog test without DATABASE_URL.
Prisma/environment imports activated the configured shared local database, and
the existing suite setup reseeded four fixed-ID synthetic playsets and catalog
metadata. The new test's own transaction rolled back. This was not a hosted
database. The pre-run row contents were not captured, so unchanged content is
not claimed. Further checks used disposable databases; the import and Vitest
changes above prevent this implicit opt-in path.

## Remaining release work

1. Inspect the actual Render service configuration and target database migration
   history. Use one process with the documented origins, proxy and connection
   settings. Repository state does not prove hosted state.
2. Perform the separately authorized push/deployment and only pending forward
   migrations. Initialize category metadata with `catalog:init`, never fixtures.
3. Import selected real content explicitly. SteamSpy was verified without a key;
   TMDB requires the configured key. Existing real content requires an intentional
   `--force` refresh.
4. Verify exact deployed SHA, HTTP, creator CRUD and multiplayer against the
   intended hosted target. Inspect verifier cleanup results.

The remaining Prisma audit chain is unchanged (three accepted production high
findings in CLI/config dependencies). HP healing remains a product decision;
the no-heal preset is unchanged. Six provider adapters remain unavailable.
Multi-instance support and restart recovery remain outside this release.
