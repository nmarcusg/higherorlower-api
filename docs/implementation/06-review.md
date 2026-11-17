# Pass 6 Review — First Multiplayer Mode

**Review date:** 17 November 2026

## Result

Pass 6 is **complete for PVP_SPEED v1** and locally verified, including real
two-client Socket.IO tests. Render remains unreachable from this sandbox.

## What changed

- Added `socket.io` runtime dependency and `socket.io-client` dev dependency.
- Added `src/rooms/engine.ts` (pure shared-round speed engine).
- Added `src/rooms/runtime.ts` (serialized live rooms, timers, finalization retry,
  socket ownership, kick/close handling).
- Added `src/rooms/socket.ts` (handshake auth, answer/resync events).
- Integrated Socket.IO into `src/server.ts` and `RoomRuntime` into the rooms
  router/app so start/leave/kick/end update live sockets.
- Added `docs/SOCKET_CONTRACT.md` and README speed rules.
- Added `tests/room-engine.test.ts` and `tests/rooms-socket.test.ts`.

## Verified checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` | PASS — **145 passed**, 14 skipped (opt-in cloud/Supabase) |
| `tests/room-engine.test.ts` | PASS — 6/6 |
| `tests/rooms-socket.test.ts` | PASS — 3/3 |
| Two clients share question/deadline | PASS |
| Acks hide correctness/points | PASS |
| Duplicate requestId idempotent | PASS |
| Second answer rejected | PASS |
| Reveal synchronized; right value only then | PASS |
| Standings and round result after reveal | PASS |
| DB session/results finalized atomically | PASS |
| Reconnect same actor, no extra membership | PASS |
| Kick emits `REMOVED_FROM_ROOM` and disconnects | PASS |
| `npm run build` | PASS |
| Local HTTP verifier (30 checks) | PASS (socket gameplay is covered by tests) |
| Render deployed socket proof | BLOCKED — sandbox network timeout |

## Notes / residual risks

- The runtime owns live state in memory. A process restart still cancels RUNNING
  sessions via the existing orphan path; restart recovery is not claimed.
- Finalization retries every sweep on failure. The HTTP result status is
  `FINALIZING` until the single transaction commits.
- Per-socket event/connection limits, a Node multi-client runner, and multi-instance
  deployment behavior remain Pass 8.
- The deployed verifier currently covers room lifecycle over HTTP, not socket play;
  the same flow should be run against Render when network access is available.

## Next pass

Pass 7 adds `PVP_SCORE_RACE`, then approved streak/HP variants with separate mode
IDs and rules versions, without changing PVP_SPEED or solo behavior.
