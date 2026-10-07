# Higher or Lower

## Lean Backend Implementation Plan

**Revision 3 | 7 October 2026 | Build plan, not completed implementation**

Preserve the working frontend, replace its game authority with a small trusted backend, then add custom playsets and guest multiplayer. Keep existing gameplay as the reference. This revision supersedes the larger revision 2 plan for first-release implementation; deferred features remain on the roadmap.

### Final stack

| Area | Choice |
| --- | --- |
| Frontend | Existing Next.js + React + TypeScript + Tailwind; deploy on Appwrite Sites. |
| API and live games | One Node.js + TypeScript + Express service with Socket.IO; deploy one paid Render instance. |
| Data | Native PostgreSQL hosted on Appwrite, accessed through Prisma. Do not use TablesDB. |
| Accounts and images | Appwrite Auth and Storage. Express verifies creators and enforces database ownership. |
| Validation and checks | Zod for request/event schemas; Vitest for engine tests; API and socket integration tests. |

### First release

- Server-backed Classic and Time Attack solo, with current rules and reusable visual components.
- Creator-owned custom playsets: draft, edit, images, publish, unpublish, public/unlisted/private access.
- Guest lobby creation/joining, Classic multiplayer, basic reconnect, room standings and saved results.
- Four existing categories remain available as curated starter playsets. Accounts are required only for permanent custom-content ownership.

### Keep the implementation small

One service and database, direct Prisma calls in services, explicit state objects, and one shared engine. No Redis, microservices, generic repository framework, plugin-based modes, event sourcing, background-job platform, separate identity database, or scale-out infrastructure. Add these only when a demonstrated requirement appears.

Native Appwrite PostgreSQL is separately provisioned and requires a paid plan. Its product listing currently labels it beta. Confirm provisioned database access before development; local PostgreSQL uses the same schema. No repository files or tags are changed by this planning task.

## 1. Preserve the project and organize the code

### Baseline before implementation

- Check the latest default branch and working tree. Record the exact starting commit; the earlier audited reference was c7e29dcafc2bd53e687cbb9a31381a53e2d4c667. Do not assume it is still the latest commit.
- Tag the verified baseline, for example frontend-baseline-2026-10-07, and create a backend-integration branch. Keep existing uncommitted work intact.
- Run the frontend build and record actual results. Capture one Classic and Time Attack run, mobile/desktop layouts, keyboard controls, replay and high-score behavior.
- Create a short rule checklist and track defects separately from intended behavior. Back up any new database before destructive migrations.

### Repository layout

```text
Keep the existing Next.js files in their current locations. Add backend/ beside them.
backend/src/{app.ts, server.ts, env.ts, prisma.ts}
backend/src/middleware/{creator-auth.ts, error-handler.ts, rate-limit.ts}
backend/src/playsets/{routes.ts, service.ts, schemas.ts, imports.ts}
backend/src/games/{routes.ts, socket.ts, service.ts, engine.ts, runtime.ts, schemas.ts}
backend/src/integrations/{appwrite.ts, media.ts}
backend/prisma/{schema.prisma, migrations/}; backend/tests/
Frontend: lib/backend.ts, lib/game-contracts.ts, hooks/useGameSession.ts
```

### Boundaries that matter

**Routes and sockets** validate payloads, resolve identity and call services. **Services** authorize actions, read/write Prisma and invoke the engine. **The engine** owns pairs, scoring, phases and deadlines without Express, Prisma or Socket.IO imports. **Runtime** owns live sessions, credentials, timers and a small per-session command queue.

Use a simple mode switch for Classic and Time Attack rather than a registry of interfaces. Split engine.ts into individual mode files only when it becomes hard to read. Define public card/state schemas once in the backend; keep the small frontend types aligned with contract tests rather than reorganizing the repository into a monorepo.

### Migration switch

Use a temporary frontend environment flag to switch between the preserved local flow and backend sessions during development. Disable local scoring on the production path after acceptance. Rollback is an intentional deployment change; an API failure must never silently fall back to unverified scores.

## 2. Preserve the rules, fix authority and timing

| Rule | Classic solo | Time Attack solo |
| --- | --- | --- |
| Start | Score 0; shuffled chained pairs. | Score 0; 60 seconds. |
| Correct | +1; reveal and advance. | +1; add 3 seconds, cap remaining time at 999 seconds; reveal and advance. |
| Wrong | Reveal and end the run. | Subtract 5 seconds, clamp at zero; continue if time remains. |
| Reveal | 1,500 ms. | 800 ms correct; 400 ms wrong. Countdown continues. |
| End | First wrong answer or explicit stop. | Expiry or explicit stop. |
| Deck and replay | Right becomes left; recycle spent items. Replay starts a fresh session. | Same chained deck and fresh-session replay. |

### Engine implementation

- Freeze content for the session. Select pairs server-side; never emit equal-value pairs or an item against itself. Search for an unequal candidate when reshuffling. Reject unusable content with a safe error.
- Use the same normalized value for comparison and display precision. Permit zero and negative custom values. Images are optional.
- Use server deadlines rather than decrementing a counter once per interval. At answer processing, remainingMs = max(0, expiresAt - now). Reject at or after expiry.
- On correct Time Attack answers, immediately credit +1 exactly once and set expiresAt = now + min(remainingMs + 3000, 999000). On wrong answers use max(0, remainingMs - 5000). Zero finishes immediately.
- Set revealEndsAt from the accepted answer time. Expiry during reveal finishes the run without opening another question. A valid pre-expiry answer still counts.
- One answer per actor/question. Retries with the same requestId return the cached receipt while retained; older unknown retries are stale and cannot score again. A second different answer is rejected.

### Concurrency without a distributed system

All commands and timer transitions for one session pass through one promise queue. Capture receivedAt on ingress for diagnostics; queue processing time is the authoritative acceptance time. Keep engine mutation synchronous with no database or provider awaits inside it. If a persistence operation is in progress, queued inputs do not bypass it. A small periodic runtime sweep handles reveal/expiry/cleanup using current deadlines; deadlines are rechecked on every command.

Use sessionId, questionId and monotonic stateVersion on responses/events. Replay uses a new sessionId. The frontend ignores older versions and events for another session. The 999-second cap is remaining time, not total run duration; do not impose a hidden total-duration cap.

## 3. Identity, permissions and essential security

### Two explicit identities

**Creators:** register/login/logout directly with Appwrite Auth. The frontend obtains a short-lived Appwrite JWT for Express requests. Express validates it with a request-scoped Appwrite account client and account.get(); never merely decode and trust the token. Set creatorId from the verified account ID. Renew expired JWTs through Appwrite. Store no passwords in PostgreSQL.

**Guests:** creating a solo session, hosting or joining automatically issues a random 256-bit opaque game token. This is not account registration. Return it once over HTTPS, keep it in same-tab sessionStorage, send it in the authorization header or Socket.IO handshake auth field, and store only its hash server-side. It is scoped to that session and actor. Room code and nickname confer no host authority.

Appwrite JWTs authorize content ownership; game tokens authorize a particular run/room. A signed-in creator can also use a game token. Do not invent another password or login system. Clear the game token on explicit leave; revoke it server-side on kick/cancellation. Never put tokens in URLs, events to other players, analytics or logs.

| Action | Required authorization |
| --- | --- |
| Browse public or linked unlisted sets; solo; host/join | Guest permitted. Private sets are owner-only solo in this release. |
| Create/edit/publish/unpublish/archive; upload images | Verified creator, then ownership check for the referenced set and item. |
| Start/kick/end multiplayer | Valid game token identifying the session host. |
| Read live state/results; submit an answer | Valid session membership and actor credential; answers require active participant state. |

### Server defenses

- Validate all HTTP bodies, query parameters and socket events with Zod. Reject unknown authority fields such as score, creatorId or isHost. Bound JSON/event size, names and item counts.
- Rate-limit create/join/write/answer operations and socket connections by IP plus actor. Limit brute-force code lookups and use collision-checked cryptographically random six-character room codes.
- Enforce HTTPS, allowed frontend origins for both HTTP and Socket.IO, safe error messages and restrictive security headers. CORS supplements authentication; it does not replace it.
- Keep PostgreSQL credentials and Appwrite server keys backend-only; use a limited application DB role. Parameterize queries through Prisma; isolate migration credentials.
- Render names/descriptions as plain text. Avoid unsafe HTML. Serialize gameplay through explicit public schemas; do not spread private engine objects into responses.

## 4. Four database tables and the playset workflow

| Table | Minimum fields / responsibility |
| --- | --- |
| playsets | id, creatorId (null for system sets), title, description, metricName, metricUnit, visibility, status, revision, timestamps. States: DRAFT, PUBLISHED, ARCHIVED. |
| playset_items | id, playsetId, name, numeric comparison value, displayValue, imageFileId or allowlisted source image URL, sortOrder, optional source/year. |
| game_sessions | id, playsetId, mode, kind (SOLO/ROOM), status, rulesVersion, immutable snapshot JSON, hostActorId, hostTokenHash, credentialExpiresAt, roomCode, settings, timestamps. |
| game_results | id, sessionId, actorId, optional verified userId, nickname, tokenHash, credentialExpiresAt, status, score, eliminated, finishedAt. Insert membership first; finalize scores at the end. |

Use foreign keys and indexes on set ownership/catalog filters, items by set, results by session, and a unique (sessionId, actorId) result constraint. Keep an optional roomCode unique while reserved; clear it when the room terminates. Runtime also reserves codes while creation is pending. Do not add separate profiles, answers, rounds, rankings or guest-account tables for the first release.

### Publishing and content consistency

Drafts may be incomplete. Publishing requires a 3-100 character title, one metric, at least five valid items and at least two distinct comparison values; cap a set at 200 items for the first release. Names are 1-100 characters, descriptions at most 500, and values must be finite. Imported existing categories may start with two valid distinct items so migration does not unnecessarily change their availability.

Save the complete editor form in one transaction using PUT, including an items array. Existing IDs must belong to this set; the server generates IDs for new items. Use expectedRevision to reject stale saves with 409. Updating a published set returns it to DRAFT until republished. Public/unlisted detail responses return metadata and safe previews, not numeric answer lists; full editor data is owner-only.

Create the session snapshot in a database transaction consistent with publication/revision. Solo freezes at creation; multiplayer freezes when the host starts. Creator edits do not change active games. Archive blocks new games while keeping existing snapshots/results. Public lists exclude private and unlisted content; unlisted URLs are shareable, not secret authorization.

### Images and source imports

Upload through an owner-authorized item-image endpoint. Allow JPEG/PNG/WebP up to 2 MB; verify actual decoded format, re-encode and strip metadata before Appwrite Storage upload. Reject SVG/HTML. Save the resulting file ID on the owned item and delete replaced files only when no retained session snapshot references them. Cleanup can scan the small snapshot set; no media registry is needed initially. Never accept an arbitrary creator-supplied file ID or fetch arbitrary image URLs server-side.

Move active provider adapters from lib/api/ into a manual import/refresh command with fixed provider hosts. Seed four system playsets and store provenance. Refresh outside active games; existing snapshots survive provider failures. Keep the actual TMDB, SteamSpy and World Bank metric labels. No scheduler is needed initially.

## 5. Minimal HTTP API and safe game contracts

Base path: /api/v1. Use one small checked-in OpenAPI document for implemented HTTP contracts and a companion socket-event section. Appwrite handles account registration/login directly, so do not build duplicate auth endpoints.

| Endpoint | Purpose / guard |
| --- | --- |
| GET /health; GET /ready | Process health; bounded DB connectivity/readiness check. No secrets. |
| GET /playsets | Public published metadata, paginated; fixed maximum page size. |
| GET /me/playsets | Verified creator: owned drafts/published/archive listing. |
| GET /playsets/:id; GET /playsets/:id/editor | Accessible safe metadata; separate owner-only full editor payload. |
| POST /playsets; PUT /playsets/:id | Creator creates draft; owner saves metadata + item list atomically with expectedRevision. |
| POST /playsets/:id/publish; POST /playsets/:id/unpublish; DELETE /playsets/:id | Owner validation, status transition or archive. DELETE is soft archive. |
| POST /playsets/:id/items/:itemId/image; DELETE same path | Owner uploads/replaces or clears item image. |
| POST /sessions | Guest solo creation: {playsetId, mode}; returns session and game token. |
| GET /sessions/:id; POST /sessions/:id/answers; POST /sessions/:id/end | Member-only state; {questionId, choice, requestId}; finish own solo run. Room host ends through socket. |
| GET /sessions/:id/results | Member-only finalized results; pending returns finalizing state. |
| POST /rooms; POST /rooms/join | Guest host: {playsetId, nickname}; guest join: {code, nickname}. Return scoped game token and safe state. |

### Before an answer

```text
{sessionId, questionId, stateVersion, serverNow, phase, score, expiresAt?, revealEndsAt?,
 left: {id, name, imageUrl?, displayValue}, right: {id, name, imageUrl?}}
Never include right.value, right.displayValue, correctChoice, shuffle seed, future deck or snapshot.
```

### Acceptance, reveal and frontend polling

For solo, an accepted answer returns correctness, revealed displayValue, authoritative score, phase and deadlines. After reveal, GET state returns the next pair. The frontend schedules that fetch from revealEndsAt; it also fetches on resume and at expiry. It interpolates the visible countdown using serverNow/expiresAt; no request every second is needed. Answer submission never accepts client scores or client timer values.

On ambiguous failure, retry the same requestId. On stale question/state, refresh authoritative state. Return safe {code, message, requestId} errors with 400/401/403/404/409/429 as applicable. Do not expose raw database/provider errors. Idempotent end commands cannot write duplicate results.

## 6. Classic multiplayer and reconnect

**New extension, not existing frontend behavior:** first-release multiplayer is synchronized Classic elimination. Keep Time Attack solo unchanged; implement its multiplayer variant only after this release. Proposed room defaults below are concrete implementation defaults, not claims about existing code.

- Room holds 2-20 participants, including the host as a player. No separate spectator role, ready toggle or host transfer in the first release. Host explicitly starts; late joins are blocked after start.
- All active players see the same pair. Each can answer once within a fixed 15-second room deadline. Correct adds +1; wrong or no answer eliminates. Solo Classic remains untimed.
- A submission acknowledgment says accepted only. Hold correctness, answer values, colors and score changes until everyone eligible has answered or the deadline passes. HTTP state reads and reconnect payloads must also withhold updated scores until reveal.
- Reveal for 1.5 seconds, then advance survivors. Eliminated players watch resolved rounds only. End at at most one survivor; survivor wins, or if all fail, rank by score with shared ranks for ties. No speed-based tie-breaker.
- Host can kick another player or cancel the room. Kicks revoke credentials. If a player is removed mid-round, recompute who is still eligible without revealing early.

| Direction | Events |
| --- | --- |
| Client to server | room:attach {sessionId}; room:start; room:answer {questionId, choice, requestId}; room:leave; room:kick {actorId}; room:end. |
| Server to client | room:state (full safe state and phase); answer:accepted (ack only); room:reveal (resolved value and standings); room:ended (finalized results); room:error. |
| Every connection | Handshake auth carries gameToken. Each command checks membership, actor state and host rights again. Never trust client socket-room membership alone. |

### Same-browser recovery

Refresh reconnects with the same saved token and room:attach; return full authoritative state, current deadline and whether an answer was already submitted. A new socket replaces the old actor socket. No duplicate player on reconnect, and no timer pause while disconnected. Socket.IO reconnects transport; the application restores identity and game state explicitly.

Allow 60 seconds for host recovery; cancel the room if the host remains absent. Other players may reconnect during that window but remain subject to round deadlines and elimination. If all eligible players disconnect, deadlines still resolve. Leaving explicitly revokes the actor credential. A host leave cancels immediately.

### Runtime and persistence limits

Active decks, accepted-answer receipts and clocks stay in memory. Database membership rows retain credential hashes and final results. On finish, write results plus terminal session status in one transaction; unique constraints make retry safe. While saving fails, expose FINALIZING and retry a bounded number of times; never claim results are saved. A server restart cancels orphaned active sessions instead of pretending to recover them. Show this clearly on reconnect.

Do not write every tick or answer to PostgreSQL. Trim obsolete question receipts, bound room/session creation, expire idle solo sessions and unstarted lobbies after 30 minutes, and clear terminal runtime state after a short grace period. These are idle cleanup rules, not hidden active-run time limits. Refresh credential expiry to seven days after termination. Finalized result responses contain public standings only, never stored token hashes or private snapshots.

## 7. Frontend migration and flagged conflicts

| Finding | Required change |
| --- | --- |
| Full initialPool includes hidden answers | Game pages request a backend session instead of sending the pool to a client component. Remove hidden values from public types and DOM. |
| ClassicGame / TimeAttackGame decide results locally | useGameSession sends inputs and renders accepted server state. Components retain presentation, keyboard controls and animations. |
| Local shuffling, recycling and phase timers | Backend owns deck and transitions. UI timers animate or schedule state reads only. |
| Interval timer and delayed Time Attack score callback | Render deadline-derived time; credit from accepted state. Prevent post-expiry/post-replay callbacks from changing state. |
| CategoryId is a fixed four-category union | Support playsetId selection. Map current categories to seeded set IDs so existing menu remains usable. |
| Image filters remove otherwise valid items | Allow missing images and reuse visual fallbacks. Source adapters must not drop usable imageless custom content. |
| Best-effort tie removal can leave equal pairs | Backend must guarantee unequal pairs, including after recycling and with small duplicate-value pools. |
| Shared Best Scores modal only reads Classic keys | Make records mode-aware. Keep local personal bests separate from server-verified results. |
| Movie wording implies IMDb; provider is TMDB | Correct actual source/metric labels and show provenance where useful. |
| Public /api/test-fetch exposes numeric samples | Remove from deployed builds or enforce a real development-only gate. |
| No editor/lobby/multiplayer UI exists | Add small creator, host/join, lobby and results screens. Endpoints alone do not provide the new features. |

### Reuse instead of rewriting

Keep GameCard styling, responsive layouts, buttons, keyboard shortcuts, error/loading views and modal presentation. Add transport/state handling in one hook and a small API client. Add an optional revealed display value to the card contract; do not retain a complete secret-bearing GameItem behind opacity.

Solo replay requests a new session and clears scheduled callbacks for the old session. On a lost response, preserve the same requestId for retry. Disable buttons while pending or revealing, but rely on server checks for correctness. On room reconnect, request state instead of assuming missed events were replayed.

### Account requirement stays narrow

Show account prompts in the custom-playset creation/edit flow only. Browsing, solo, room creation and joining must not redirect to login. Existing browser bests can remain on the same device; do not upload them as trusted historical scores or promise cross-device guest history.

## 8. Delivery milestones and meaningful tests

| Stage | Deliverable and acceptance gate |
| --- | --- |
| 0. Preserve | Baseline commit/tag/branch and current-rule checklist recorded. Existing frontend build checked; known failures documented. |
| 1. Foundation | Backend starts locally; validated environment, Prisma migrations, four seeded categories, safe schemas and health checks. No frontend game rewrite yet. |
| 2. Solo replacement | Both engine modes and HTTP session/answer/state/end/results routes. Duplicate guesses, ties and timing boundaries pass engine/integration tests. |
| 3. Existing frontend | Migrate Classic, then Time Attack through one hook. Same intended gameplay, no hidden answers, working replay and mode-aware best display. |
| 4. Creator workflow | Appwrite identity verification, owned CRUD/editor/images, publishing and catalog. Created set works in both solo modes; ownership tests pass. |
| 5. Guest multiplayer | Create/join/start Classic rooms, held reveals, elimination, standings, kick/end and recovery. Three separate browsers complete one game without signup. |
| 6. Release | Deployed frontend/backend/DB; HTTPS and origin checks, migrations, backup/restore check, restart cancellation and failure states verified. Small docs and repeatable demo. |

### Automated coverage that earns its cost

- Engine: strict higher/lower, unequal pairs through recycling, Classic first-wrong end, Time Attack +3/-5/999/zero, countdown during reveal, expiry at the boundary, and fresh-session replay. Use a fake clock.
- Contracts/concurrency: identical retry credits once; changed choice for the same question fails; concurrent answers/timer transition cannot double-score; old-session events cannot mutate replay.
- Database/API: foreign-key and result uniqueness, transaction failure/retry during finalization, stale editor revision, snapshot unaffected by edits, public/private/unlisted boundaries, invalid values and optional images.
- Authorization: missing/expired Appwrite JWT, wrong creator editing or uploading, forged creatorId, non-host start/kick/end, wrong room token, revoked credentials and brute-force join throttling.
- Socket flow: two/three clients, no early correctness leak, duplicate answer, timeout elimination, disconnected host grace, refresh restores same actor, late join blocked and terminal result event.
- Security payloads: before-answer HTTP/socket/DOM payloads contain no hidden right value, formatted answer, future pool or tokens belonging to other actors.

### Manual acceptance

Complete Classic and Time Attack on desktop/mobile; verify shortcuts, rapid clicks, slow network, ambiguous retries, expiry during reveal, replay and route exit. Create and publish a custom set with an imageless item; use it in solo and a three-browser room. Test page refresh, disconnect, invalid code, host cancellation and backend restart. Check a failed provider refresh does not break stored sets.

Run TypeScript checks, targeted tests and production builds in CI on pull requests. Do not build a large generic test harness or aim for a coverage percentage at the expense of actual rules and permission boundaries. Record checks performed; this document does not claim they have already passed.

## 9. Deployment, limits and the next small increment

### Deploy the first release

- Provision Appwrite Auth, an image bucket and native PostgreSQL; configure allowed web platforms, least-privilege keys, TLS database URL and backups. Verify native database availability and actual billing first.
- Deploy Express/Socket.IO as one paid persistent Render service. Set a production frontend origin allowlist and backend secret variables; keep one instance until runtime state is redesigned for scale-out.
- Deploy Next.js to Appwrite Sites with only public backend/Appwrite identifiers in browser-exposed variables. Use backend origin over HTTPS and secure socket transport.
- Run committed Prisma migrations as a release step, then idempotent seed/import. Avoid development schema-push commands against production.
- On startup cancel stale RUNNING/LOBBY/FINALIZING sessions left by the prior process; preserve finalized rows. On graceful shutdown stop new joins, mark active runs cancelled and clean up timers.
- Check health/readiness, origin rejection, creator login, one uploaded image, both solo modes, a multiplayer game and backup restoration in a test database. Document rollback to the baseline and compatible migration handling.

### Practical operations

Use structured logs with request/session IDs for accepted/rejected commands, reconnects, persistence failures and finalization. Redact tokens and provider/DB secrets. Configure maximum active sessions and room counts according to the selected instance; return a clear capacity error. Delete expired guest credentials and old terminal snapshots on a simple daily maintenance command. Keep a documented retention period, initially 30 days for guest game records.

The first leaderboard is room standings, not a global ranking platform. No cross-device guest identity or seamless process-restart recovery is promised. Content is served from stored playsets; provider refresh is manual. Public content has a manual operator unpublish/archive path; broader public discovery needs reporting/moderation before promotion.

### Follow-up order, after the acceptance gates

**Endless solo:** reuse the engine, no timer or deaths, wrong resets streak and increments incorrect count; finish on user stop. **Time Attack multiplayer:** independent 60-second +3/-5 player timers, not a shared fixed countdown; room ends when all players finish or host cancels. Define fairness/secrecy before shipping. Co-op stays disabled until its team rules are specified. Global leaderboards, account history, CSV import and Redis are later increments, not hidden first-release tasks.

### Monetization and plan choice

Enable ads/support links after gameplay acceptance and on plans permitting commercial use. Appwrite Education prohibits commercial use; treat revenue-generating ads as commercial and change plan before enabling them. Do not assume education credits include native database compute. Keep ads off controls and active countdowns. This document contains no provider comparison or revenue estimate.

### Evidence and references

Repository: https://github.com/tjbriza/HigherLower. Canonical files: components/game/ClassicGame.tsx, components/game/TimeAttackGame.tsx, components/HighScoresModal.tsx, app/game/*/page.tsx, lib/api/index.ts, app/api/test-fetch/route.ts. Existing defects are static findings; reproduce during implementation. Multiplayer defaults and operational limits above are proposed first-release decisions.

Native PostgreSQL: [https://appwrite.io/docs/products/databases/postgresql](https://appwrite.io/docs/products/databases/postgresql)

Appwrite JWT verification: [https://appwrite.io/docs/products/auth/jwt](https://appwrite.io/docs/products/auth/jwt)

Frontend hosting: [https://appwrite.io/docs/products/sites](https://appwrite.io/docs/products/sites)

Persistent WebSockets: [https://render.com/docs/websocket](https://render.com/docs/websocket)

Plan restrictions: [https://appwrite.io/docs/advanced/billing/fair-use-policy](https://appwrite.io/docs/advanced/billing/fair-use-policy)
