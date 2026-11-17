# Pass 6 — First Multiplayer Mode (PVP_SPEED)

**Status:** implemented and locally verified. Additional presets are Pass 7.

## 1. Required behavior

- Socket.IO transport on the same server.
- Shared question and deadline for all players.
- One answer per participant per round.
- Private acceptance acknowledgement (no correctness/points).
- Synchronized reveal of correctness, right value, per-round points and standings.
- Server-authoritative speed scoring.
- Atomic saved results and a terminal room event only after commit.
- Reconnect restores the same participant; no duplicate membership.

## 2. Rules frozen for PVP_SPEED v1

| Rule | Value |
| --- | --- |
| Rules version | `pvp-speed-1.0.0` |
| Rounds | 5 |
| Countdown | 3s |
| Question deadline | 15s |
| Reveal | 3s |
| Players | 2–8 |
| Scoring | `100 + floor(900 * remainingMs / roundDurationMs)` for a correct answer |
| Wrong/no answer | 0 |
| Tie handling | shared competition rank |
| Streak/HP | not in this preset |

`remainingMs` is clamped to `0..roundDurationMs` using queue-processing time.
Answers at/after `closesAt` are rejected. The reveal waits for `closesAt`, even if
all players answered early.

## 3. Architecture

### Pure engine — `src/rooms/engine.ts`

- `SpeedEngine` owns rounds, questions, answers, receipts, scores and standings.
- No Prisma, HTTP or sockets.
- `sweep(now)` advances COUNTDOWN → QUESTION → REVEAL → next round/FINISHED and
  catches up through multiple elapsed phases.
- `answer()` enforces one answer per actor/round, idempotent
  `questionId:requestId` receipts, deadline and phase checks.
- `stateFor(actorId, now)` hides the right value, correctness, per-round points
  and standings until reveal.
- At least two items and two distinct values are required.

### Runtime — `src/rooms/runtime.ts`

- One in-memory `ActiveRoom` per live session; all commands/timers serialized by a
  per-room Promise queue.
- Loads the snapshot frozen at room start and the ACTIVE players from PostgreSQL.
- 100 ms sweep; publishes `round:opened`, `round:reveal`,
  `standings:updated`, `room:state`.
- On FINISHED: sets DB `FINALIZING`, runs one transaction that sets `FINISHED`
  and finalizes every active result, then emits `room:ended`. A failure is retried
  on later sweeps and never claims a saved result.
- Kick/leave remove the actor from the live scoreboard and disconnect the socket.
- HTTP end/host-leave closes the live room.

### Socket — `src/rooms/socket.ts`

- Handshake `{ sessionId, gameToken }`; token is hashed and matched to membership.
- `room:answer`, `room:resync`; server events per
  [`docs/SOCKET_CONTRACT.md`](../SOCKET_CONTRACT.md).
- No actorId/token hash from the client. Lifecycle remains HTTP.

## 4. What must NOT change

- Classic/Time Attack solo behavior.
- Creator CRUD rules.
- Room lifecycle HTTP contract and capacity/expiry rules.
- No numeric values before reveal; no token hashes/snapshots on the wire.
- One answer per round; acceptance is private.
- Results are not reported saved before the transaction commits.

## 5. Edge cases covered

- Duplicate retry with same `requestId` returns the cached ack.
- Second requestId in the same round → `ALREADY_ANSWERED`.
- Answer at/after deadline → `DEADLINE_PASSED`.
- Wrong question → `STALE_QUESTION`.
- Answer before question/after reveal → `NOT_ACCEPTING_ANSWERS`.
- Reconnect with the same token restores actor and does not add membership.
- Kicked player is removed from the live engine and receives `REMOVED_FROM_ROOM`.
- Late join remains blocked by the HTTP lifecycle.
- Finalization failure is retried; no premature FINISHED event.

## 6. Tests

- `tests/room-engine.test.ts` (6): countdown, shared question/deadline, private
  acceptance, one-answer enforcement, deadline, synchronized reveal, score math,
  round advance, receipts scoped to question, finish/final standings, kick removal.
- `tests/rooms-socket.test.ts` (3): two real Socket.IO clients play two rounds,
  private acks, identical reveal, standings, DB FINALIZED results; reconnect;
  kick disconnect.
- Existing room lifecycle/solo/creator suites remain green.

## 7. Acceptance criteria

- [x] Socket.IO transport with token handshake.
- [x] Shared questions and deadlines.
- [x] One answer per participant.
- [x] Private acceptance acknowledgements.
- [x] Synchronized reveal of correctness/right value/points/standings.
- [x] Server-authoritative speed scoring.
- [x] Reconnect restores the same participant.
- [x] Kick removes the live participant.
- [x] Atomic saved results before `room:ended`.
- [x] Full test suite and build pass.
- [ ] Render deployed socket proof — sandbox cannot reach Render.
- [ ] Node multi-client runner — Pass 8.
