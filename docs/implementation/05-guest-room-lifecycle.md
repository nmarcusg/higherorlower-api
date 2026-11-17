# Pass 5 — Guest Room Lifecycle

**Status:** implemented and locally verified. Socket.IO live rounds are Pass 6.

## 1. Required behavior

- Guests create/join rooms without accounts.
- 6-character unique room codes and nicknames.
- Host permissions: start, kick, end; host leave cancels.
- Capacity 2–8 enforced under concurrent joins.
- Start requires two active players; concurrent starts cannot both win.
- Leave/kick revoke the participant credential immediately.
- Lobby expiry and host cancellation.
- Reconnect with the same token restores the same `actorId` without a second
  membership.
- Creation validates eligibility; `start` revalidates and freezes the current published playset revision in one transaction. Later creator edits do not alter an active snapshot.
- Safe room state: no snapshot, token hashes or numeric comparison values.

## 2. Data model

- `GameMode` adds `PVP_SPEED`.
- `GameSessionStatus` adds `LOBBY`.
- `game_sessions.startedAt` added.
- `game_results.tokenHash` indexed for reconnect/membership lookup.
- Room settings are frozen in `game_sessions.settings`:
  `PVP_SPEED` rules version `pvp-speed-1.0.0`, 2–8 players, 30-minute lobby TTL,
  5 rounds × 15s, 3s reveal/countdown (round engine arrives in Pass 6).

Migration: `20261117061904_room_lifecycle` (enum additions, `startedAt`, index).

## 3. HTTP contract

| Method | Path | Auth |
| --- | --- | --- |
| POST | `/api/v1/rooms` | none |
| POST | `/api/v1/rooms/join` | none |
| GET | `/api/v1/rooms/:id` | room game token |
| GET | `/api/v1/rooms/:id/results` | room game token |
| POST | `/api/v1/rooms/:id/start` | host game token |
| POST | `/api/v1/rooms/:id/leave` | room game token |
| POST | `/api/v1/rooms/:id/kick` | host game token |
| POST | `/api/v1/rooms/:id/end` | host game token |

Create/join return `{ sessionId, roomCode, gameToken, state }`. The token is
returned exactly once and stored only as a hash.

## 4. Concurrency and locking

- `join` locks the session row by `roomCode` with `SELECT ... FOR UPDATE`, then
  counts ACTIVE memberships before inserting.
- `start`/`leave`/`kick`/`end` lock the session row by id.
- A second concurrent start sees `RUNNING` and returns 409.
- A room at capacity rejects the extra join with `ROOM_FULL`.
- Code collision uses the unique `roomCode` constraint and retries.

## 5. Credential and cancellation rules

- Reconnect uses the same token hash; no new membership row.
- Non-host leave: own row `ABANDONED`, `credentialExpiresAt=now`.
- Kick: target row `ABANDONED`, credential revoked; capacity freed.
- Host leave: room `CANCELLED`, all ACTIVE rows `ABANDONED`, host credential
  revoked; remaining members keep read access.
- Host end: room `CANCELLED`, idempotent for the host; members keep read access.
- Lobby expiry: lazy on join/state plus a 60-second server sweep.

## 6. Edge cases covered

- Unknown room code → 404.
- Wrong/foreign/missing token → 403/403/401.
- Room full, already started, not enough players, expired lobby.
- Non-host start/kick/end → 403.
- Host self-kick → 400.
- Private/missing playset cannot host a room; PUBLIC/UNLISTED can.
- Kicked/left credentials fail with 401.
- Terminal room state/results are readable by retained credentials.
- No numeric values/snapshot/token hashes in room responses.

## 7. Tests

`tests/rooms.test.ts` covers create/join, lowercase codes, reconnect, capacity
under concurrent joins, host/non-host permissions, concurrent starts, late join
blocking, kick revocation, leave/host-leave cancellation, idempotent end, foreign
credentials, lazy expiry and the expiry sweep.

Local deployed verifier adds: create → join → start → reconnect → kick →
revoked credential → end (30 total checks).

## 8. Acceptance criteria

- [x] Create/join with room codes and nicknames.
- [x] Host start/kick/end and host-leave cancellation.
- [x] Capacity and minimum-player enforcement.
- [x] Concurrent join/start safety via row locks.
- [x] Leave/kick credential revocation.
- [x] Reconnect restores the same participant.
- [x] Lobby expiry (lazy + sweep).
- [x] Content revision validated and frozen atomically at room start.
- [x] Safe payloads and updated OpenAPI/Postman/README.
- [x] Full test suite and local deployed verifier pass.
- [ ] Socket.IO live rounds — Pass 6.
