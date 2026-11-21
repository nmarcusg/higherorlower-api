> Historical record: HP healing was later added in `pvp-speed-hp-1.0.1` (10 HP per correct answer, capped at 100).

# Follow-up Correction — Host-Leave Revocation and Cancelled Projection

**Base:** `f1587fb`  
**Scope:** two reproduced cancellation regressions. No scoring/preset rule,
dependency, schema migration or unrelated refactor was made.

## 1. Host leave revokes runtime authority

The HTTP leave route previously cancelled a host room without removing the
host's retained runtime socket/receipt authority. The host credential was revoked
in PostgreSQL, but the old socket could still replay an accepted receipt during
the terminal retention window.

Correction:

- `POST /rooms/:id/leave` now calls `disconnectActor(hostActorId)` after
  `closeRoom()` for a departing host.
- `disconnectActor()` immediately:
  - marks the actor revoked in the runtime;
  - removes the socket from the room/pending map;
  - removes the actor and receipts from the engine;
  - emits `REMOVED_FROM_ROOM` and disconnects the socket.
- `attach()` re-checks the revocation marker after token authorization and before
  storing the socket, covering an attach that raced with leave.
- `answer()` and `stateFor()`/resync verify the exact current socket and the
  revocation marker.
- Revocation markers are bounded by the same 30-second terminal window and are
  pruned/cleared with the retained room.

Invariants:

- Host leave: host token is 401 for HTTP, old socket is disconnected, replay,
  resync and reconnect fail.
- Host end: host is not revoked; retained host read/receipt access follows the
  documented 30-second terminal policy.
- Non-host leave and kick remain immediately unauthorized.
- Other participants with valid credentials retain their own terminal receipts.

## 2. Cancelled rooms project one terminal state

Previously `closeRoom()` retained the room but `stateFor()` returned the
underlying engine state, so an HTTP cancelled view could be contradicted by a
socket resync reporting `RUNNING`/`QUESTION`.

Correction:

- Added a safe `CancelledRoomState` projection:
  - `status: "CANCELLED"`
  - `phase: "CANCELLED"`
  - `question: null`
  - `standings: null`
  - `roundResult: null`
  - only `you.actorId` and `you.nickname`
- Used by `room:state`, `room:resync`, terminal attach/reconnect and cancellation
  broadcasts.
- The projection does not expose unresolved right-hand values, correct choices,
  private answers, HP changes, or active question state.
- It is read-only: no scoring, deadlines, `stateVersion` mutation, finalization or
  persisted-result change.
- Repeated cancellation/resync/reconnect/receipt retries do not reset
  `terminalAt`; cleanup still occurs at the original fixed deadline, emits
  `room:closed`, disconnects sockets and removes retained state.
- Normal FINISHED rooms continue to use their engine FINISHED state.

## 3. Contract changes

- `room:state` / `room:resync` / terminal attach for a cancelled retained room
  return the CANCELLED projection above.
- `room:ended` still reports `CANCELLED`.
- Host leave vs host end is explicitly documented: leave revokes the host; end
  keeps the host's retained access for the window.
- No HTTP OpenAPI schema change was required for the projection because it is a
  Socket.IO state shape; HTTP room state already reports CANCELLED.

## 4. Verification evidence

All database checks use a newly created disposable local PostgreSQL database with
all committed migrations applied by `prisma migrate deploy`; it is removed after
verification. Shared local and hosted databases are not used.

| Evidence | Result |
| --- | --- |
| Typecheck | PASS |
| Full suite on disposable DB | PASS — **180 passed, 14 skipped** |
| Production build | PASS |
| Fake-clock engine/runtime suites | PASS — `room-engine` 7, `multiplayer-presets` 9, `rooms-runtime-hardening` 13 |
| Real Socket.IO suite | PASS — **9 tests**, including host leave/end and receipt replay |
| Local HTTP verifier | PASS — 30/30 |
| Runner smoke (all four modes) | PASS |
| Hosted | **UNVERIFIED** — Render unreachable |

## 5. Remaining limitations

- Hosted acceptance remains unverified.
- Receipts/terminal state/revocation markers are process-local; restart loses the
  retry window. No Redis, durable replay or per-answer persistence.
- HP healing remains an unresolved product decision; the no-heal preset is
  unchanged.
- The 11 catalog IDs are not 11 real-data playable categories.
- Single-process architecture and restart cancellation are preserved.
- No push, deployment, hosted migration or hosted data change was performed.
