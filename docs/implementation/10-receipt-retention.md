> Historical record: HP healing was later added in `pvp-speed-hp-1.0.1` (10 HP per correct answer, capped at 100).

# Follow-up Correction — Receipt Stability and Start Contract

**Base:** `b034e90`  
**Scope:** only the two remaining review findings. No gameplay rules, scoring
presets, dependencies, hosted data or deployment were changed.

## 1. Receipts survive reveal, elimination and finalization

The previous runtime finalized/removed a terminal room before the receipt lookup,
and the HP engine checked elimination before its receipt. Both reproduced failures
are corrected.

### Runtime policy

- `RoomRuntime.answer()` now requires the **current socket** and checks the
  engine's read-only receipt before processing elapsed transitions/finalization.
- It checks the receipt again after queued processing, before rejecting a terminal
  room, so a duplicate queued behind finalization still returns the original ack.
- New submissions still use queue-processing time and are rejected at/after the
  deadline, after elimination, or once the room is terminal.
- Terminal rooms are retained **in memory for 30 seconds** after becoming
  terminal (shared finalization, score-race finalization, HP elimination/
  finalization or cancellation). This mirrors the solo terminal grace policy.
- Terminal sockets are not disconnected immediately. They remain able to retry;
  a valid token may reconnect to the retained terminal room within the window.
- After the window the runtime emits `room:closed`, disconnects the sockets,
  removes the room/engine/receipts, and retries return `ROOM_NOT_RUNNING`.
- Receipts are process-local. There is no per-answer DB persistence, durable
  replay, Redis or restart recovery. A restart loses the retry window.

### Authorization

- Answers are bound to the exact current socket, not just the actor id. A replaced
  socket is disconnected and cannot replay the new socket's receipt.
- Kicked/left actors have their credential revoked and are removed from the
  socket map and engine, which deletes their receipts.
- A terminal reconnect must pass the existing token/membership authorization.

### Engine changes

- `SpeedEngine.receiptFor()` and `ScoreRaceEngine.receiptFor()` provide read-only
  lookup.
- HP `SpeedEngine.answer()` checks the receipt before the eliminated check.
- Score-race and shared engines retain the receipt before terminal/phase/deadline
  rejection.
- Returning a receipt mutates no score, HP, streak, deadline, state version or
  persisted result.

## 2. Room-start OpenAPI contract corrected

`POST /rooms/{id}/start` now documents:

- publication and `PUBLIC`/`UNLISTED` revalidation;
- at least two usable, distinct comparison values;
- consistent metadata/items read and revision freeze in the RUNNING transaction;
- HTTP `409 ROOM_CONTENT_UNAVAILABLE`, with the room remaining in `LOBBY`.

The room Postman start example and handoff/socket documentation describe the same
boundary.

## 3. Contract summary

- **Retry window:** 30 seconds after terminal, in memory.
- **Retained state:** terminal room, engine receipts, sockets, current room queue.
- **Reconnect:** valid same-token terminal reconnect within the window is allowed
  and can retrieve receipts.
- **New request IDs:** rejected after elimination/deadline/terminal.
- **Room close:** `room:ended` remains the terminal event; `room:closed` marks the
  end of the retry window immediately before disconnect.
- **Restart:** no receipt recovery; live/terminal in-memory state is lost.

## 4. Verification

| Evidence | Result |
| --- | --- |
| Typecheck | PASS |
| Full suite on disposable PostgreSQL | PASS — **173 passed, 14 skipped** |
| Production build | PASS |
| Fake-clock engine/runtime receipt tests | PASS |
| Real Socket.IO lost-ack/HP/score-race retries | PASS |
| Local HTTP verification | PASS — **30/30** on a local production build |
| Multi-client runner smoke | PASS — PVP_SPEED, PVP_SCORE_RACE, PVP_SPEED_STREAK, PVP_SPEED_HP |
| Hosted | **UNVERIFIED** — Render remains unreachable |

All database checks used a newly created disposable local PostgreSQL database;
it was removed afterward. The shared local and hosted databases were not used.

## 5. Remaining issues

- Hosted acceptance remains unverified.
- HP healing remains an unresolved product decision; the shipped no-heal preset
  is unchanged.
- The 11 catalog IDs are not 11 real-data playable categories; adapters remain
  backlog.
- Single-process architecture and restart cancellation are preserved.
- No multi-instance receipt/replay coordination.
