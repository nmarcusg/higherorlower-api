# QA Checklist — Higher or Lower platform

Scope: everything implemented in the fork (`nmarcusg/HigherLower` @ `backend-integration` + `nmarcusg/higherorlower-api` @ `main`).

Legend: **ID** · *Setup* · **Steps** · **Expected**. Mark `PASS / FAIL / BLOCKED` and note the build/commit you tested.

---

## 0. Preconditions

| Item | Value |
|---|---|
| Frontend | `https://higher-lower-mult.vercel.app` (must be built from the branch tip, see D1) |
| API | `https://higherorlower-api.onrender.com` (cold start up to ~60 s) |
| Creator login | a Supabase account (Studio → sign in) |
| Multiplayer | two browsers/profiles (Host, Guest) so sessionStorage is independent |
| Tools | browser devtools console, `curl` |

Test data: the seeded `test` playset (`8155ad17-fbe3-42b7-8ee1-0bb833a6da36`) and any system category.

---

## A. Build identity & deploys

| ID | Steps | Expected |
|---|---|---|
| A1 | `GET /api/v1/version` | 200, `version` + `commitShort` equal to the deployed commit |
| A2 | `npm run verify:deployed -- --base https://higherorlower-api.onrender.com --expect-commit <sha>` | all checks pass, no ✗ |
| A3 | Open frontend, devtools → Network → any `/api/backend/*` | responses come from the Vercel origin (proxy), not direct to Render |
| A4 | Cold start: wait 30 min, load `/` | page renders with catalog after at most one reload; never blank |

## B. Solo gameplay

| ID | Steps | Expected |
|---|---|---|
| B1 | Home → pick any available category → Classic → start | Game starts, no "invalid game state" |
| B2 | Play 5 rounds in Classic | Feed-forward uses unseen items until the pool cycles |
| B3 | Answer wrong | Run ends, final score shown, results persist after refresh |
| B4 | Time Attack → play until timer ends | Run ends automatically; score shown |
| B5 | During play press browser Back | Abort confirmation modal appears; "Keep playing" resumes |
| B6 | Abort from the modal | Returns to home, no orphaned session errors in console |
| B7 | Play with keyboard only (↑/↓ or H/L, Enter, Esc) | Everything reachable; focus ring visible |
| B8 | `prefers-reduced-motion: reduce` | Entrance/spark animations suppressed, game still playable |

## C. Custom playsets (creator)

| ID | Steps | Expected |
|---|---|---|
| C1 | `/studio` → sign in | Creator playsets list loads; sign-out works |
| C2 | Create draft with 5 items, save | Saved as PRIVATE DRAFT, `revision` shown |
| C3 | Save with <5 items, then check publish | Save allowed; Publish blocked with a clear message |
| C4 | Two items with the same numeric value | Publish blocked (needs ≥2 distinct values) |
| C5 | Item name 101 chars / value `1e30` | Blocked inline, no request sent |
| C6 | Edit an existing set in a second tab, save from both | Second save gets a revision-conflict message, no data loss |
| C7 | Publish → play it in solo (PUBLIC) | Appears in the category list and is playable |
| C8 | Set UNLISTED → open `/playsets/<id>` | Metadata visible, values not exposed; not listed |
| C9 | Archive a set | Frozen: edits rejected, existing sessions unaffected |
| C10 | Add `https://` image URL to an item, save, reopen | Preview thumbnail renders; value persists after reload |
| C11 | Add `http://…`, `javascript:alert(1)`, `not-a-url`, 501-char URL | Inline "must start with https://"; server rejects if forced |
| C12 | Remove the image URL (clear the field), save | Stored image cleared; gameplay shows placeholder |
| C13 | Play a set whose items have images | Images render in gameplay cards with attribution where present |
| C14 | Item without attribution | No empty "null" credit rendered (regression `a1668fb`) |

## D. Multiplayer — lobby

| ID | Steps | Expected |
|---|---|---|
| D0 | Confirm Vercel deployed the tip commit (`ede08ce` or later) | If not, D-series rematch tests are invalid |
| D1 | Host: pick mode + category/custom set + nick → Create room | Loading copy says "Opening your room…", never "Room unavailable" |
| D2 | Guest: paste code → Join | Loading copy says "Joining room…"; both land in the same room |
| D3 | Guest: tick spectator → Watch room | Read-only view; no questions/answers |
| D4 | Host lobby → Copy code | Clipboard has the room code, button shows "Copied" |
| D5 | Guest joins while host is in lobby | Host's player list updates within ~2 s without refresh. Automated: `node scripts/qa-two-client.mjs` check `D5` (socket push, no polling) |
| D6 | Refresh the host tab | Reconnects to the same room (no "Room unavailable") |
| D7 | Open an unrelated stale room link | "Room unavailable" with a return link (truthful, not a flash) |
| D9 | Guest leaves the lobby | Host's list drops them immediately (no ghost row). Automated: `scripts/qa-spectator-flow.mjs` `QA-25` |
| D8 | Start with 1 player / with 2 players | Blocked with "Waiting for another player" / starts |

## E. Multiplayer — gameplay (run per mode: Speed, Streak, HP, Score Race)

| ID | Steps | Expected |
|---|---|---|
| E1 | All players answer before the timer | Round reveals immediately, no wait for the countdown |
| E2 | One player never answers | Round reveals at the deadline |
| E3 | Correct answer | Green "Correct!" with scale-in animation; score increases |
| E4 | Wrong answer | Red "Wrong!" with shake animation |
| E5 | Leaderboard during a live round (all modes) | Always visible; values update at reveal, not hidden between rounds |
| E6 | Player disconnects | Row dimmed + "Disconnected"; host keeps playing |
| E7 | Player eliminated (HP mode) | Row dimmed + "Eliminated" |
| E8 | HP mode | HP bar renders for the player, mirrors Time Attack styling |
| E9 | Speed/Streak timer ends | Match finishes; standings persist |
| E10 | Spectator during a live round | Sees the same question card; the next value and correct answer only at reveal. Automated: `scripts/qa-spectator-flow.mjs` `QA-26` |
| E11 | Second tab with the same invitation link | Each tab keeps its own room identity |

## F. End of match & rematch

| ID | Steps | Expected |
|---|---|---|
| F1 | Match ends | Final score stays (does not reset to 0 after seconds) |
| F2 | Leaderboard after finish | Status text reads "Match finished" |
| F3 | Results screen buttons | Only the upper-left Leave remains; no duplicate "Back to lobby" |
| F4 | Host: Rematch | New LOBBY opens in the same tab, same room code, host present. Automated: `scripts/qa-two-client.mjs` checks `F4`–`F7` |
| F5 | Guest during F4 | Guest follows automatically to the new lobby (no "disconnected"). Spectators follow too. Automated: `scripts/qa-spectator-flow.mjs` `QA-24a/QA-24b` |
| F6 | Copy the old URL after rematch | Old session shows finished/ended state, not a broken room |
| F7 | Rematch from a non-host | Button absent/denied |
| F8 | Rematch after the 30-minute window | Clear "rematch window has expired" error |

## G. Audio & atmosphere

| ID | Steps | Expected |
|---|---|---|
| G1 | Fresh load → click Higher without touching the sound control | SFX plays on the first gesture |
| G2 | Fresh load → keyboard answer | SFX plays via keyboard path |
| G3 | Mute via the audio control, then answer | Silent; unmute → sound returns |
| G4 | Switch tabs away and back, then answer | Sound still works (context resumed) |
| G5 | Hover ticks toggle | Hover ticks follow the setting |

## H. Catalog & data

| ID | Steps | Expected |
|---|---|---|
| H1 | `GET /api/v1/categories` | 200, 11 categories |
| H2 | Home with API reachable / unreachable | Live catalog / graceful fallback, never empty |
| H3 | Twitch Followers category | **Known gap** — items have no `imageUrl` until a catalog refresh; record the state |
| H4 | Any catalog item with attribution | Credit renders in the card |
| H5 | Movie/game/music image hosts | Images load (allowed hosts configured) |

## I. API matrix (curl)

| ID | Request | Expected |
|---|---|---|
| I1 | `POST /api/v1/sessions` `{playsetId, mode:"CLASSIC"}` | 201 with `sessionId`, `gameToken`, `state.left/right` (no `attribution: null`) |
| I2 | `POST /sessions/:id/answers` `{questionId, choice, requestId}` + Bearer token | 200, reveal, score |
| I3 | same `requestId` twice | 200 cached, score counted once |
| I4 | stale `questionId` | 409 `STALE_QUESTION` |
| I5 | no/foreign token | 401 / 403 |
| I6 | `POST /api/v1/me/playsets` with `imageUrl:"http://x"` | 400 validation error |
| I7 | same with `imageUrl:"https://cdn/x.png"` | 201, echoed in item |
| I8 | `PUT` item without `imageUrl` | previously stored image preserved |
| I9 | `PUT` item with `imageUrl:null` | image cleared |
| I10 | `POST /api/v1/rooms` then `/rooms/join` | 201 / 200, same `sessionId` |
| I11 | `/rooms/:id/start` with <2 players | error code, no start |
| I12 | finished room → `/rooms/:id/rematch` (host) | 200, new `sessionId`, `status: LOBBY`, same `roomCode` |
| I13 | GET new room with old host token / old guest token | 200 / 200 |
| I14 | `/rooms/:id/rematch` as guest | 403 |
| I15 | CORS preflight from a disallowed origin | 403 |

## J. Regression gates (CI/manual)

| ID | Command | Expected |
|---|---|---|
| J1 | `cd higher_or_lower_api && npm run typecheck` | clean |
| J2 | `npm test` | 192 passed, 0 failed (env-gated suites skip) |
| J3 | `cd HigherLower-integrated && npx eslint` | 0 errors (2 known unused-var warnings) |
| J4 | `npm run build` (frontend) | build succeeds |
| J5 | `npm run verify:deployed -- --base … --expect-commit <sha>` | 30 passed, 0 failed |

---

## Known/blocked items to record, not fail

1. **Twitch Followers images** — deployed rows have `imageUrl: null`; needs `catalog:refresh` in the deployed environment.
2. **In-room settings** — mode/category cannot be changed inside a live room (no backend endpoint); the lobby displays them as locked.
3. **Frontend deployment lag** — D-series rematch tests require the Vercel build to include `ede08ce`.
4. **Host-sees-joiner** — depends on the 2 s lobby poll; if it fails, capture console timing and socket frames.

## Reporting template

```
Build: <frontend sha> / <api sha>
Tester/date/device:
PASS: A1,A2,…
FAIL: B3 (steps, actual, console/network evidence)
BLOCKED: H3 (reason)
New issues: <id, area, steps, expected vs actual>
```
