# Pass 7 Review — Additional Multiplayer Presets

**Review date:** 17 November 2026

> **Correction (post-review):** the original `pvp-speed-streak-1.0.0` preset
> advertised an unreachable ×2/streak-8 tier. It was corrected to
> `pvp-speed-streak-1.0.1` with ×1.25 at 3 and ×1.5 at 5. The HP healing proposal
> remains an unresolved product decision and is still not implemented. See
> [`09-correction-pass-de96197.md`](09-correction-pass-de96197.md).

## Result

Pass 7 is **complete locally**: score race, streak and HP presets have separate
mode IDs/rules versions, scoring/timing tests, runtime selection and persisted
result metadata. Render remains unreachable from the sandbox.

## What changed

- `GameMode` adds `PVP_SCORE_RACE`, `PVP_SPEED_STREAK`, `PVP_SPEED_HP`.
- `game_results` adds `maxStreak`, `finalHp`, `eliminationReason`.
- `src/rooms/presets.ts` adds all four presets and mode/version lookup.
- `SpeedEngine` supports speed/streak/HP scoring, HP elimination, streak fields
  and optional result metadata.
- New `src/rooms/score-race-engine.ts` implements fixed-time independent
  progression, private correctness and public scores.
- `RoomRuntime` selects the engine by mode and emits per-player
  `question:advanced` for score race.
- Finalizer persists max streak/final HP/elimination reason atomically.
- OpenAPI, README, socket contract and room schemas updated.

## Verified checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` | PASS — **151 passed**, 14 skipped (opt-in cloud/Supabase) |
| `tests/multiplayer-presets.test.ts` | PASS — 5/5 |
| `tests/room-engine.test.ts` | PASS — 6/6 |
| `tests/rooms-socket.test.ts` | PASS — 4/4 |
| Four modes accepted by create-room + settings versions | PASS |
| Score race independent private questions | PASS |
| Score race public scores only | PASS |
| Streak multipliers/maxStreak | PASS |
| HP damage/elimination/final HP | PASS |
| PVP_SPEED existing tests | PASS |
| Local HTTP verifier | PASS — 30/30 |
| `npm run build` | PASS |
| Render preset proof | BLOCKED — sandbox network timeout |

## Notes / residual risks

- The streak/HP variants are exercised by pure engine tests and mode creation;
  the live Socket.IO test covers PVP_SPEED and PVP_SCORE_RACE. A multi-client
  runner in Pass 8 will exercise all presets end to end.
- Score race uses immediate private correctness (by design); shared-round modes
  still withhold correctness until reveal.
- HP matches end at the round limit; eliminated players remain spectators.
- No per-socket event/connection limits yet; Pass 8.

## Next pass

Pass 8 adds deployment/handoff hardening: controlled migration docs, environment
matrix, CORS/socket/restart/cleanup/limits/diagnostics, and a Node multi-client
runner that demonstrates multiplayer (including presets) without frontend work.
