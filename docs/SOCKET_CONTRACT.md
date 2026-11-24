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
- In shared-round modes, the ack and `answer:accepted` contain **no correctness,
  points, right value or standings**. Those are withheld until the shared reveal.
  Score race returns the answering player's private correctness, points and score.
- Same `requestId` for the same question is idempotent. A second requestId in the
  same round → `ALREADY_ANSWERED`.
- At/after the deadline → `DEADLINE_PASSED`; wrong question → `STALE_QUESTION`.
- Error ack: `{ ok: false, error: { code, message } }` and a `room:error` event.

### Receipt retry window

An accepted answer receipt is retained **in memory for 30 seconds after the room
becomes terminal** (shared finalization, score-race finalization, cancellation, or
HP elimination does not remove it). This mirrors the solo terminal grace policy.

- Retrying the identical `questionId` + `requestId` returns the original ack
  unchanged, even after reveal, elimination, finalization or a reconnect.
- A receipt return does not change score, HP, streak, deadlines, `stateVersion`
  or persisted results.
- A **new** requestId is still rejected after elimination/cancellation/finalization.
- Kicked/left actors have their credential revoked, are removed from the engine
  and socket map, and receive `REMOVED_FROM_ROOM`; their receipts are deleted.
- A replaced socket is disconnected; answer commands are bound to the current
  socket, so the displaced socket cannot replay a receipt.
- Within the window, a terminal socket remains attached; reconnecting with the
  same valid token reattaches and emits `room:attached` + `room:ended`.
- After 30 seconds, receipt retries expire. A finished postmatch room remains
  available for up to 30 minutes independently of the receipt window; a cancelled
  room is closed after its terminal retention period.
- **Host leave vs host end:** during active play or a sole-player lobby, host leave cancels the room, revokes the departing
  host credential and removes that host's runtime/socket/receipt authority
  immediately while other valid participants keep the terminal receipt window.
  Host end (`POST /rooms/:id/end`) cancels without revoking the host; retained
  host access follows the same window. Cancellation and result finalization
  serialize on the session row: cancellation may still win during `FINALIZING`;
  once finalization commits, another host end returns `FINISHED` without
  cancelling the runtime or changing saved results.
- **Cancelled projection:** while a cancelled room is retained, `room:state`,
  `room:resync`, terminal attach and reconnect return
  `status: "CANCELLED"`, `phase: "CANCELLED"`, `question: null`,
  `standings: null`, `roundResult: null`, and only `you.actorId`/`you.nickname`.
  They never return a live question, right-hand value, correct choice, private
  answer, or active phase. `room:ended` reports the same CANCELLED status.
- Receipts are per-process only. A restart loses them; there is no durable replay,
  per-answer database row, Redis, or restart recovery.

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
Live player snapshots also include `players` entries with `actorId`, `nickname`,
`answered`, and `connected`. Shared-round snapshots include `answeredCount`
and `totalAnswerers`. These fields never disclose an answer, correctness, or
unrevealed score change. Presence and shared answer progress are broadcast as
`room:state` updates; Score Race scores and individual round numbers are sent
through `standings:updated`.
`state.mode` is the actual configured mode (`PVP_SPEED`, `PVP_SPEED_STREAK`,
`PVP_SPEED_HP` or `PVP_SCORE_RACE`); it is never inferred from the rules version.

### `round:opened`

Per-actor `EnginePublicState` for the shared question. Both players receive the
same `question.id`, `left`, `right.id`, `closesAt` and `stateVersion`; only
`you.submitted` differs. Not used by `PVP_SCORE_RACE`.

### `question:advanced`

Sent only to the affected player in `PVP_SCORE_RACE` when their private next
question opens. Payload is that player's `ScoreRaceState`. Other players never
receive this player's pair.

### `answer:accepted`

Private acceptance acknowledgement. Same shape as the answer ack. In shared-round
modes it excludes correctness and points; score race includes the answering
player's private correctness, points and score.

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

Shared-round modes send this after a reveal. Score Race sends coalesced updates
after answers (up to a 100 ms batching window).

### `room:ended`

```json
{ "sessionId": "...", "status": "FINISHED", "standings": [...],
  "finishedAt": "2026-11-17T...", "serverNow": 1760000000000 }
```

`status` may be `FINISHED` or `CANCELLED`. The database transaction that sets
`FINISHED` and finalizes every active `game_results` row commits before this event.
If finalization fails, the runtime retries on later sweeps and does not claim a
saved result. Cancellation/end via HTTP emits `CANCELLED`. The socket remains
available for the receipt retry window described above; it is not disconnected
immediately.

### `room:postmatch`

```json
{ "sessionId": "...", "status": "FINISHED", "hostActorId": "...",
  "connectedActorIds": ["..."], "players": [{ "actorId": "...",
  "nickname": "Host", "isHost": true, "connected": true, "status": "FINALIZED" }],
  "serverNow": 1760000000000 }
```

A finished-room presence and host snapshot. If the host is absent for 30 seconds
in the finished room, the earliest joined connected `FINALIZED` participant is
chosen, with actor ID breaking ties. If nobody is connected the room waits; a
returning former host is an ordinary participant after transfer. During an active
match the host keeps ownership and game timers and timeout penalties continue.
A sole participant disconnecting from a lobby closes that lobby; it cannot be
restored by reconnecting.

### `room:rematch`

```json
{ "sessionId": "old-session", "nextSessionId": "new-session", "roomCode": "ABC234" }
```

The host creates a rematch through `POST /api/v1/rooms/{id}/rematch`. The new
lobby has a new session ID, the same room code and eligible participant
credentials; finished scores remain in the old session. The response is a room
state, not a new token. A missed event can be recovered through authenticated
`GET /rooms/{id}` and `settings.nextSessionId` (the new room exposes
`settings.previousSessionId`). Persist the current session ID and token locally
as sensitive data, never log the token, offer a rejoin option, and reconnect
using the server's latest state. Leaving a finished room revokes only that
session's credential, preserves its saved score, and excludes that participant
from a subsequently created rematch. Finished-room rematches are available for
30 minutes; accepted-answer receipts expire independently after 30 seconds.

### `room:closed`

```json
{ "sessionId": "...", "status": "FINISHED" }
```

Sent when the terminal room is removed, immediately before the socket is
disconnected. Finished postmatch retention is separate from the 30-second
answer receipt retry window.

### `room:host:transferred`

```json
{
  "sessionId": "...",
  "previousHostActorId": "...",
  "hostActorId": "...",
  "hostNickname": "Guest",
  "serverNow": 1760000000000
}
```

Emitted to attached room/lobby players and spectators whenever host ownership
changes—either via manual lobby transfer (`POST /api/v1/rooms/{id}/transfer-host`),
lobby host departure/disconnect recovery, mid-match host leave (`POST /api/v1/rooms/{id}/leave`),
or post-match absent-host recovery. Updated `room:state` (`playsetTitle`, `hostActorId`,
`you.isHost`, `players[].isHost`) accompanies lobby transfers.

### `room:error`

```json
{ "code": "REMOVED_FROM_ROOM", "message": "You were removed from the room." }
```

Known codes include `UNAUTHORIZED`, `FORBIDDEN`, `NOT_ATTACHED`,
`ROOM_NOT_RUNNING`, `STALE_QUESTION`, `QUESTION_NOT_OPEN`, `ALREADY_ANSWERED`,
`DEADLINE_PASSED`, `NOT_A_PLAYER`, `REMOVED_FROM_ROOM`.

## Presets

Set `matchDurationMinutes` when creating a Score Race room, or `roundCount`
and `answerTimeSeconds` for a shared-round room. Omitted options use the
defaults below. The server returns the effective settings and `playsetTitle` to
lobby members; the host can edit rules in the lobby via
`PATCH /api/v1/rooms/{id}/settings` (or forfeit an active match without
transferring host ownership via `POST /api/v1/rooms/{id}/leave-match`), and a
rematch inherits its room settings.

| Mode | Rules version | Transport behavior |
| --- | --- | --- |
| `PVP_SPEED` | `pvp-speed-1.1.0` | Shared rounds; private acceptance; shared reveal. |
| `PVP_SCORE_RACE` | `pvp-score-race-1.1.0` | Timed race; private independent questions; immediate private correctness; public scores only. |
| `PVP_SPEED_STREAK` | `pvp-speed-streak-1.1.0` | Shared rounds; reachable ×1.25/×1.5 streak multipliers; streak shown at reveal. |
| `PVP_SPEED_HP` | `pvp-speed-hp-1.1.0` | Shared rounds; wrong/no answer loses HP; 0 HP eliminates; HP shown at reveal. |

All multiplayer decks are shuffled and avoid reusing an item while an eligible
alternative remains; pairs still require unequal values.

### Shared-round rules (PVP_SPEED / STREAK / HP)

- Host chooses 5–30 rounds (default 5) and 3, 5, 10 or 15 seconds per question (default 15) at room creation. Reveal and countdown remain 3 seconds.
- All active players share one pair and one `closesAt`.
- Speed base score: `100 + floor(900 * remainingMs / roundDurationMs)`.
- Wrong or no answer: `0` speed points.
- Streak multipliers: ×1.25 at 3, ×1.5 at 5; wrong/timeout resets. The ×2 tier
  at streak 8 was unreachable in the five-round preset and was removed in
  `pvp-speed-streak-1.0.1`.
- HP: 100 max, 25 damage on wrong/timeout, 10 HP healed per correct answer capped at 100; 0 HP eliminates.
- Standings rank by total points; tied scores share a rank.
- Correctness, right value, per-round deltas, streak/HP changes and standings are
  revealed only after the deadline closes.

### Score race rules (PVP_SCORE_RACE)

- Host chooses 1–15 minutes (default 5) at room creation; the match follows a 3s countdown.
- Each player has a private question stream from the same frozen item pool.
- Correct answer: +1; wrong: 0; both advance after the same feedback delay.
- The answer ack and `answer:accepted` include that player's own `correct`, `points`
  and `score` (private). The next private question is announced with
  `question:advanced` after the feedback delay.
- Public `standings:updated` contains scores only; it never contains another
  player's current pair.
- At the match deadline the room finishes; late answers → `DEADLINE_PASSED`.

## Safety and limits

- Payloads never include snapshots, token hashes, raw tokens, provider credentials
  or other players' pre-reveal answers. In shared-round modes the right-hand value
  is withheld until reveal; score-race feedback is private to the answering player.
- Server queue-processing time is authoritative for deadlines and scoring.
- Socket.IO is configured with a 16 KiB max message size, ping timeouts and the
  same frontend-origin allowlist as Express.
- Limits: 50 concurrent connections per IP and 20 answer/resync events per socket
  per second by default (`SOCKET_MAX_CONNECTIONS_PER_IP`,
  `SOCKET_MAX_EVENTS_PER_SECOND`). The multi-client runner is
  `npm run multiplayer:run`.

Score Race leaderboard updates are coalesced per room over a 100 ms window.
Private answer feedback remains immediate; final standings flush before match-end
events. Event names and payload shapes remain unchanged.


## Spectators, disconnect warnings and lobby ownership

`POST /api/v1/rooms/spectate` accepts `{code,nickname}` and returns spectator
`sessionId`, `gameToken`, `roomCode`, and safe room state. Attach using the same
Socket.IO handshake. Each room allows at most 10 spectators independently of its
35 player slots. The defaults allow 50 socket connections/IP, with at most 10
permanent spectator connections/IP. Spectators cannot start, kick, end, answer,
consume player slots, satisfy minimum players, or become host.

Spectators and players forfeited from the current match receive `room:state`
with `readOnly:true`, standings, player connection/forfeit/disconnect metadata,
mode stats and clock data. They never receive question pairs, item values,
answer choices or reveal answers. Live state includes `serverNow`,
`phaseEndsAt`, `roundClosesAt` and `matchEndsAt` as applicable. Clients animate
countdowns from these deadlines; they must not send authoritative elapsed time.
Updates are coalesced over 100 ms. Lobby and persisted postmatch projections use
null active deadlines. The same restricted shape is used by attach, resync,
phase transitions and match-end events.

During a RUNNING match only, a confirmed registered player connection loss is
persisted. First and second losses produce warnings and allow the player to
reconnect and continue; there is no reconnect deadline. Timers and normal round
penalties continue. The third loss immediately forfeits the current match with `DISCONNECT_FORFEIT`; earned
score/stats remain, no new answers are accepted, and reconnect returns to the
read-only view until match end. Disconnects in a lobby, after match end, for
spectators, or for sockets displaced by an authenticated replacement do not
count. A browser refresh that actually drops the current connection can count.

`room:disconnect:warning` includes `disconnectCount`, `remaining`, and applicable
actor/session/reconnect/forfeited metadata. A disconnected browser cannot receive
its warning until it reconnects; the frontend should also show a local connection
warning. `room:player:forfeited` identifies the actor, reason and server time.
Forfeiture lasts one match: eligible PLAYER identities can enter a rematch with
fresh disconnect counts. Permanent spectators rejoin the successor by its room
code through `/spectate`; they are not copied into player memberships.

In multi-player pregame lobbies an absent/departing host is replaced immediately
by the earliest-joined connected unrevoked PLAYER, with actor ID breaking ties.
Spectators are excluded. With no connected candidate, ownership waits for a
player to connect. A sole-player lobby dissolves on detected host disconnect.
During active play the existing host remains owner; finished-room absence still
uses the separate 30-second grace policy. Returning former hosts do not reclaim
ownership automatically.
