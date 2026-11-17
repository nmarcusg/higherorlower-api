# Pass 7 — Additional Multiplayer Presets

**Status:** implemented and locally verified. Classic/Time Attack and PVP_SPEED
remain unchanged.

## 1. Presets and rule versions

| Mode | Rules version | Format |
| --- | --- | --- |
| `PVP_SPEED` | `pvp-speed-1.0.0` | 5 shared rounds × 15s, 3s reveal/countdown |
| `PVP_SCORE_RACE` | `pvp-score-race-1.0.0` | Fixed 5-minute race, private independent questions, +1/correct |
| `PVP_SPEED_STREAK` | `pvp-speed-streak-1.0.1` | Shared speed rounds with reachable streak multipliers |
| `PVP_SPEED_HP` | `pvp-speed-hp-1.0.0` | Shared speed rounds with HP/elimination |

`PVP_SPEED` timing/scoring is unchanged.

## 2. Score race rules

- 3s countdown, then a 5-minute match.
- Each player has a private question stream from the same frozen item pool.
- Correct = +1, wrong = 0. Both advance after the same feedback delay (500ms).
- The affected player sees their own correctness/right value and receives
  `question:advanced` for their next private pair.
- Public `standings:updated` carries scores only; no other player's pair leaks.
- Late answers → `DEADLINE_PASSED`; the match finishes at the fixed deadline.

## 3. Streak rules

- Same timing/shared rounds as PVP_SPEED.
- Base speed points are multiplied by:
  - ×1.25 at streak 3
  - ×1.5 at streak 5
- Correct answers increment streak; wrong/no answer resets it to 0.
- **Correction:** the original preset advertised ×2 at streak 8, which a
  five-round match cannot reach. The five-round length was preserved and the
  unreachable tier removed in `pvp-speed-streak-1.0.1`. Existing sessions keep
  their frozen settings/rules version.
- `streak` and `maxStreak` are hidden until the reveal, then included in
  `you`, `roundResult.answers` and `standings`.

## 4. HP rules

- Same timing/shared rounds as PVP_SPEED.
- Max HP 100; wrong or unanswered loses 25 HP; correct answers do not heal in
  this preset. The Messenger proposal for correct-answer healing is an unresolved
  product decision; no healing/attacks/powerups were added.
- 0 HP sets `eliminated: true`; that player cannot answer later rounds.
- HP/elimination is hidden until reveal, then included in `you`,
  `roundResult.answers` and `standings`.
- The match still ends at the round limit; eliminated players can watch.

## 5. Persistence

- `GameMode` adds the three new mode IDs.
- `game_results` adds `maxStreak`, `finalHp`, `eliminationReason`.
- Finalization writes score, eliminated, max streak, final HP and elimination
  reason in the same transaction as the session FINISHED status.
- Migration: `20261117063540_multiplayer_presets`.

## 6. Runtime/transport

- `RoomRuntime` selects `ScoreRaceEngine` for `PVP_SCORE_RACE` and `SpeedEngine`
  for the three shared-round modes.
- Shared modes keep `round:opened`/`round:reveal`; score race uses per-player
  `question:advanced`, `answer:accepted` with private correctness, and public
  `standings:updated`.
- Separate mode IDs/rules versions are stored on the session and returned in room
  state/settings.

## 7. Things that must NOT change

- Classic/Time Attack behavior.
- PVP_SPEED timings, score formula, reveal rules or privacy.
- Room lifecycle/capacity/expiry/reconnect semantics.
- One answer per player per question.
- No pre-reveal leak in shared modes; no cross-player pair leak in score race.
- Atomic saved results before `room:ended`.

**Catalog scope:** the 11 category IDs are a catalog, not 11 real-data playable
categories. Only the TMDB/SteamSpy adapters are implemented; the rest remain
backlog or explicitly unavailable.

## 8. Tests

- `tests/multiplayer-presets.test.ts` (9):
  - four distinct mode IDs/rules versions and preset values;
  - actual shared mode identity for base/streak/HP;
  - score race independent questions, private correctness, public scores,
    feedback advance, fixed deadline;
  - the shipped five-round streak preset through both reachable thresholds,
    integer rounding, wrong reset, timeout reset and duplicate-answer handling;
  - frozen legacy rules remain readable under their original rules version;
  - HP damage/elimination/no-heal and final HP/reason.
- `tests/rooms-socket.test.ts` (5): PVP_SPEED two-client play; PVP_SCORE_RACE
  two-client private questions/scores; live streak/HP mode identity; reconnect;
  kick.
- `tests/rooms.test.ts` creates all four modes and checks HTTP state, settings,
  rulesVersion and persisted session mode.
- `tests/rooms-runtime-*` and `tests/rooms-start-content.test.ts` cover the
  correction-pass hardening.
- Existing solo/creator/catalog suites remain green.

## 9. Acceptance criteria

- [x] Fixed-time score race with separate mode/rules version.
- [x] Streak variant with separate mode/rules version.
- [x] HP variant with separate mode/rules version.
- [x] Per-preset scoring/timing tests.
- [x] Score race uses independent private questions and public scores only.
- [x] Streak/HP values withheld until reveal.
- [x] Results persist max streak/final HP/elimination reason.
- [x] Classic/Time Attack/PVP_SPEED behavior preserved.
- [x] Full suite/build and local HTTP verifier pass.
- [ ] Render deployed multiplayer preset proof — sandbox cannot reach Render.
- [ ] Node multi-client runner covering presets — Pass 8.
