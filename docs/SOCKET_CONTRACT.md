# Socket.IO Room Contract

**Transport:** Socket.IO v4 on the same Express server (`/socket.io`).
**Lifecycle authority:** HTTP (`/api/v1/rooms/...`). Sockets only attach, resync
and answer live questions.

## Handshake

```js
io(baseUrl, {
  auth: { sessionId, gameToken }, // both returned by POST /rooms or /rooms/join
  transports: ['websocket', 'polling'],
});
```

- `gameToken` is the opaque 64-hex room credential. The server hashes it and
  matches the membership row; the client never supplies an `actorId`.
- Missing/malformed/expired/foreign credentials fail with `connect_error`
  (`UNAUTHORIZED` or `FORBIDDEN`).
- A reconnect with the same token attaches the same `actorId`; it never creates a
  second membership.
- A replaced socket for the same actor is disconnected without changing
  membership.

## Client → server

### `room:answer`

```json
{ "questionId": "uuid", "choice": "HIGHER", "requestId": "client-generated-id" }
```

Ack:

```json
{ "ok": true, "accepted": true, "questionId": "uuid", "requestId": "...",
  "submitted": true, "serverNow": 1760000000000, "stateVersion": 4 }
```

- One answer per actor per round.
- The ack and `answer:accepted` contain **no correctness, points, right value or
  standings**. Those are withheld until the shared reveal.
- Same `requestId` for the same question is idempotent. A second requestId in the
  same round → `ALREADY_ANSWERED`.
- At/after the deadline → `DEADLINE_PASSED`; wrong question → `STALE_QUESTION`.
- Error ack: `{ ok: false, error: { code, message } }` and a `room:error` event.

### `room:resync`

Requests the current safe state. Ack:

```json
{ "ok": true, "state": { "...": "EnginePublicState" } }
```

If the live runtime no longer has the room, the ack is
`{ ok: false, error: { code: "ROOM_NOT_RUNNING" } }`.

## Server → client

### `room:attached`

```json
{ "sessionId": "...", "roomCode": "ABC234", "state": { "...": "..." } }
```

Sent once per attach. In the lobby `state` is the HTTP lobby view; in a running
room it is `EnginePublicState`.

### `room:state`

Safe state snapshot. Sent on attach, phase transitions and resync. During a
question the right item has no `value`/`displayValue`, and `standings` is `null`.

### `round:opened`

Per-actor `EnginePublicState` for the shared question. Both players receive the
same `question.id`, `left`, `right.id`, `closesAt` and `stateVersion`; only
`you.submitted` differs.

### `answer:accepted`

Private acceptance acknowledgement. Same shape as the answer ack. Never includes
correctness or points.

### `round:reveal`

Per-actor `EnginePublicState` with:

- `question.right.value` / `displayValue`
- `question.correctChoice`
- `you.choice`, `you.pointsThisRound`, cumulative `you.score`
- `roundResult.answers[]` (choice, correct, points, score)
- `standings[]` with competition ranking

### `standings:updated`

```json
{ "sessionId": "...", "standings": [{ "rank": 1, "actorId": "...", "nickname": "Host", "score": 775 }],
  "serverNow": 1760000000000 }
```

Only sent after a reveal.

### `room:ended`

```json
{ "sessionId": "...", "status": "FINISHED", "standings": [...],
  "finishedAt": "2026-11-17T...", "serverNow": 1760000000000 }
```

`status` may be `FINISHED` or `CANCELLED`. The database transaction that sets
`FINISHED` and finalizes every active `game_results` row commits before this event.
If finalization fails, the runtime retries on later sweeps and does not claim a
saved result. Cancellation/end via HTTP emits `CANCELLED` and disconnects.

### `room:error`

```json
{ "code": "REMOVED_FROM_ROOM", "message": "You were removed from the room." }
```

Known codes include `UNAUTHORIZED`, `FORBIDDEN`, `NOT_ATTACHED`,
`ROOM_NOT_RUNNING`, `STALE_QUESTION`, `ALREADY_ANSWERED`, `DEADLINE_PASSED`,
`NOT_A_PLAYER`, `REMOVED_FROM_ROOM`.

## Speed rules (PVP_SPEED v1)

- 5 rounds; 15s per question; 3s reveal; 3s countdown (defaults).
- All active players share one pair and one `closesAt`.
- Correct score: `100 + floor(900 * remainingMs / roundDurationMs)`.
- Wrong or no answer: `0`.
- No streak/HP in this preset.
- Standings rank by total points; tied scores share a rank.
- Round result and standings are revealed only after the deadline closes.

## Safety and limits

- Payloads never include snapshots, numeric values before reveal, token hashes,
  raw tokens, provider credentials or other players' pre-reveal answers.
- Server queue-processing time is authoritative for deadlines and scoring.
- Socket.IO is configured with a 16 KiB max message size, ping timeouts and the
  same frontend-origin allowlist as Express.
- Per-socket connection/event limits and the multi-client runner are Pass 8.
