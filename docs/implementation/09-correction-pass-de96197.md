# Correction Pass — Base `de96197`

**Scope:** focused remediation of the independent review findings. No hosted
migration, deployment or destructive cleanup was performed.

## 1. Room initialization is concurrency-safe

`src/rooms/runtime.ts` now keeps one shared initialization promise per session:

- Concurrent `ensureRoom()` callers receive the same room/engine.
- The room map is re-checked after the database read and before publishing.
- The session lifecycle status is re-read before the room is stored.
- `closeRoom()` marks an in-flight initialization so cancellation/end cannot
  resurrect it.
- Initialization promises and close markers are removed in `finally`, including
  failure paths, so a retry can safely start a new load.

Tests: `tests/rooms-runtime-init.test.ts` (3) — concurrent callers, preserved
membership, failed-load retry, cancellation during initialization.

## 2. Queue-processing time is authoritative

- `RoomRuntime.answer()` reads `this.now()` inside the per-room queue callback.
- Elapsed transitions are applied (`processRoom`) before the answer is evaluated.
- `sweepOnce()` also reads the clock inside the queued callback.
- No client timestamp is accepted; duplicate receipts still return the original
  acknowledgement without scoring twice.
- Solo runtime behavior is untouched.

Tests: `tests/rooms-runtime-hardening.test.ts` (5) — answer before deadline,
delayed answer after deadline, delayed sweep, score-race before/after deadline,
and idempotent retry. Existing engine/solo suites remain green.

## 3. Actual multiplayer mode is serialized

`SpeedEngine.mode` is now the configured shared mode
(`PVP_SPEED`, `PVP_SPEED_STREAK`, `PVP_SPEED_HP`) instead of a hardcoded base
mode. The mode is carried into `stateFor`, including attach/reconnect/resync
states. `PVP_SCORE_RACE` keeps its separate engine/identity.

Tests: `tests/multiplayer-presets.test.ts` mode identity; HTTP/persisted mode in
`tests/rooms.test.ts`; live `round:opened` mode in
`tests/rooms-socket.test.ts` for PVP_SPEED/STREAK/HP/SCORE_RACE.

## 4. Unreachable streak tier removed

- Five-round match length preserved.
- Removed the ×2 multiplier at streak 8.
- Reachable thresholds remain ×1.25 at streak 3 and ×1.5 at streak 5.
- Rules version corrected: `pvp-speed-streak-1.0.0` → `pvp-speed-streak-1.0.1`.
- Existing sessions keep their frozen settings/rules version; retained results
  are not reinterpreted.

Tests: actual five-round preset exercises both thresholds, integer rounding,
wrong reset, timeout reset and duplicate-answer handling. A frozen-legacy-rules
test verifies old sessions still read their original thresholds.

## 5. Room content is frozen at start

- Creation still validates current eligibility but stores a placeholder snapshot
  (`items: []`, `pendingStart: true`) and no playable numeric snapshot.
- `startRoom()` locks the session row, validates at least two players, then locks
  and reads the playset with `status=PUBLISHED` and
  `visibility IN (PUBLIC, UNLISTED)`.
- The current revision and items are read in the same transaction and written to
  the session together with `RUNNING`/`startedAt`.
- Unpublish/archive/PRIVATE or missing content rejects start with
  `ROOM_CONTENT_UNAVAILABLE`; the lobby remains `LOBBY`.
- Creator edits after a successful start do not change the active snapshot.
- No provider request is made during start or scoring.

Tests: `tests/rooms-start-content.test.ts` (3) — current valid edit, invalid
unpublish/private/archive, concurrent edit/start consistency, post-start edits.

## 6. HP and catalog claims corrected

Historical note: HP rules changed in `pvp-speed-hp-1.0.1` to heal 10 HP per correct answer, capped at 100.

- The shipped HP preset remains **no-heal**: 100 HP, 25 damage on wrong/timeout,
  elimination at 0. No attacks/powerups/balancing constants were added.
- The Messenger proposal for correct-answer healing is recorded as an unresolved
  product decision, not delivered behavior.
- Documentation now distinguishes 11 catalog IDs from 11 real-data playable
  categories. Only TMDB/SteamSpy adapters are implemented; the rest are explicit
  backlog/unavailable.

## 7. Verification evidence

All database tests used a newly created disposable local PostgreSQL database,
migrated with `prisma migrate deploy`, then removed.

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` on disposable DB | PASS — **167 passed, 14 skipped** (opt-in cloud/Supabase) |
| `npm run build` | PASS |
| Local HTTP `verify:deployed` | PASS — **30/30** |
| Multi-client runner smoke: PVP_SPEED | PASS |
| Multi-client runner smoke: PVP_SCORE_RACE | PASS |
| Multi-client runner smoke: PVP_SPEED_STREAK | PASS |
| Multi-client runner smoke: PVP_SPEED_HP | PASS |
| Production audit | 3 high Prisma/deepmerge chain (unchanged, accepted) |
| Render | **UNVERIFIED** — 120s cold-start probe timed out with 0 bytes |

The disposable databases were dropped; the shared local `higherlower_dev` and
hosted databases were not used for tests. No hosted migration or deployment was
performed.

## 8. Remaining product decisions / limitations

- HP healing (Messenger proposal) is unresolved; current no-heal preset is
  documented, not silently changed.
- The category catalog is infrastructure, not 11 real-data playable categories;
  RAWG/YouTube/Twitch/Spotify adapters remain backlog.
- Hosted deployment/readiness/multiplayer acceptance remains unverified because
  Render is unreachable from this environment.
- Single-process architecture and restart cancellation are preserved; no Redis or
  live-match recovery was added.
- The accepted Prisma `deepmerge-ts` advisory remains; no dependency change was
  made in this correction pass.
