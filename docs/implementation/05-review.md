# Pass 5 Review — Guest Room Lifecycle

**Review date:** 17 November 2026

## Result

Pass 5 is **complete for HTTP room lifecycle**. Live question/answer transport
and shared-round scoring are Pass 6.

## What changed

- Added `src/rooms/{presets,schemas,service,routes}.ts`.
- Added `GameMode.PVP_SPEED`, `GameSessionStatus.LOBBY`, `startedAt`, and a
  `game_results.tokenHash` index.
- Mounted `/api/v1/rooms` in `app.ts`.
- Added a 60-second lobby-expiry sweep in `server.ts`.
- Added `tests/rooms.test.ts`, OpenAPI room schemas/paths, a Rooms Postman
  collection, README docs, and 7 room checks in `verify:deployed`.

## Verified checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` | PASS — 136 passed, 14 skipped (opt-in cloud/Supabase) |
| `npx vitest run tests/rooms.test.ts` | PASS — 9/9 |
| `npm run build` | PASS |
| Local `verify:deployed` with rooms | PASS — **30/30** |
| Create/join/start/reconnect/kick/revoke/end | PASS |
| Concurrent joins cannot exceed capacity | PASS |
| Concurrent starts → one 200, one 409 | PASS |
| Private set cannot host; PUBLISHED PUBLIC can | PASS |
| Lazy expiry + sweep | PASS |
| No snapshot/token hash/numeric value leak | PASS |
| Render deployed room proof | BLOCKED — sandbox cannot reach Render |

## Notes / residual risks

- Lifecycle is HTTP-only in this pass. Reconnect is proven by reusing the same
  token over HTTP; Socket.IO reattachment is Pass 6.
- Host leave revokes the host credential and cancels the room; remaining members
  can still read the cancelled state/results.
- The lobby TTL sweep uses the fixed 30-minute preset. Per-room TTL changes are
  not exposed to clients.
- A restart still cancels RUNNING rooms through the existing orphan-session path;
  LOBBY rooms survive until their TTL. Full live-room restart behavior is Pass 8.
- Real multi-client Socket.IO behavior must be proven in Pass 6/8.

## Next pass

Pass 6 adds Socket.IO attach/answer, the shared-round speed engine, private
acceptance acknowledgements, synchronized reveal, standings, and atomic saved
results. Room lifecycle stays authoritative on HTTP.
