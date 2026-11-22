# Pass 8 — Deployment and Backend Handoff

**Status:** implemented and locally verified. Render verification remains blocked
by the implementation sandbox network.

## 1. Required behavior

- Controlled, forward-only migrations.
- Environment matrix and Render settings.
- CORS and Socket.IO configuration.
- Restart behavior that never pretends to recover lost live state.
- Scoped cleanup.
- Enforced limits and useful diagnostics.
- HTTP and Socket.IO contracts.
- A Node multi-client runner demonstrating multiplayer without frontend changes.

## 2. Delivered

- `docs/DEPLOYMENT_HANDOFF.md` — operational runbook:
  release sequence, Render config, env matrix, CORS/socket, restart, cleanup,
  limits, diagnostics, contracts, runner, rollback, known limitations.
- `scripts/multiplayer-runner.mjs` + `npm run multiplayer:run`:
  creates a guest room, joins N-1 clients, starts, answers shared rounds or
  private score-race questions, prints reveals/standings, reads saved results and
  ends the room. Supports all four modes, 2–8 players, `--smoke`.
- `scripts/cleanup-records.mjs` + `npm run cleanup:records`:
  dry-run by default; `--apply` deletes only terminal sessions older than the
  retention window and their results.
- Socket limits:
  `SOCKET_MAX_CONNECTIONS_PER_IP` (default 40) and
  `SOCKET_MAX_EVENTS_PER_SECOND` (default 20), plus the existing 16 KiB socket
  message cap and HTTP body caps.
- Restart/expiry behavior documented and covered by existing tests:
  RUNNING/FINALIZING sessions cancelled on boot, LOBBY expiry sweep, graceful
  shutdown, no false recovery.
- HTTP contract (`docs/openapi.yaml`) and Socket.IO contract
  (`docs/SOCKET_CONTRACT.md`).
- README and `.env.example` updated.

## 3. Runner usage

```bash
# Local, default PVP_SPEED, 2 clients
npm run multiplayer:run -- --base http://localhost:3000

# Three clients, score race
npm run multiplayer:run -- --base http://localhost:3000 --players 3 --mode PVP_SCORE_RACE

# Render
npm run multiplayer:run -- --base https://higherorlower-api.onrender.com

# Transport smoke: stops after first reveal/answer
npm run multiplayer:run -- --base http://localhost:3000 --mode PVP_SCORE_RACE --smoke
```

The runner does not read the database or call providers. It prints no tokens.

## 4. Things that must NOT change

- Solo/creator/catalog behavior.
- Room lifecycle, secrecy, scoring and atomic finalization rules.
- Tokens remain hash-only server-side; no logs or payloads leak them.
- Migrations remain forward-only and controlled.
- Do not claim Render verification without a network-enabled run of
  `verify:deployed` and the runner.

## 5. Limits and diagnostics summary

| Area | Value |
| --- | --- |
| HTTP body | 32 KiB general / 128 KiB creator |
| Socket message | 16 KiB |
| Socket connections/IP | 20 default |
| Socket commands/sec | 20 default |
| Room players | 2–8 |
| Lobby TTL | 30 min |
| Shared presets | 5 rounds × 15s, 3s reveal/countdown |
| Score race | 5 min, 3s countdown, 500ms feedback |
| Guest token TTL | 7 days default |
| Health | `/api/v1/health`, `/api/v1/ready` |
| Build | `/api/v1/version` (`RENDER_GIT_COMMIT` preferred) |
| Logs | request id/method/path/status/latency; redacted auth/token/password |

## 6. Verification

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` | PASS — **151 passed**, 14 skipped (opt-in cloud/Supabase) |
| `npm run build` | PASS |
| Local `verify:deployed` | PASS — **30/30** |
| Runner smoke, PVP_SCORE_RACE (3 clients) | PASS |
| Runner smoke, PVP_SPEED (2 clients) | PASS |
| `cleanup:records` dry run | PASS — 0 older terminal rows |
| `npm audit --omit=dev` | 3 high accepted Prisma CLI/config chain; no new Socket.IO advisory |
| Render deploy + runner | **BLOCKED** — sandbox cannot reach Render |

## 7. Acceptance criteria

- [x] Controlled migration and release sequence.
- [x] Environment/Render/CORS/socket documentation.
- [x] Restart/expiry behavior documented and implemented.
- [x] Cleanup command with dry-run/apply.
- [x] Limits documented and enforced.
- [x] Diagnostics and safe logging documented.
- [x] HTTP and Socket.IO contracts.
- [x] Node multi-client runner implemented and smoke-tested.
- [ ] Render deployed proof from a network-enabled machine.
- [x] No new production dependency advisory from Socket.IO.
