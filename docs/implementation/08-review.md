# Pass 8 Review — Deployment and Backend Handoff

**Review date:** 17 November 2026

> **Correction (post-review):** room runtime initialization, queue-time scoring,
> mode identity, streak rules, and start-time snapshot validation were hardened.
> Current evidence is in
> [`09-correction-pass-de96197.md`](09-correction-pass-de96197.md). Hosted
> acceptance remains unverified.

## Result

Pass 8 is **complete locally**. The deployment runbook, contracts, cleanup,
limits, diagnostics and multi-client runner are in place and locally exercised.
Render remains unreachable from this sandbox.

## What changed

- Added `docs/DEPLOYMENT_HANDOFF.md`.
- Added `scripts/multiplayer-runner.mjs` and `multiplayer:run`.
- Added `scripts/cleanup-records.mjs` and `cleanup:records`.
- Added per-IP/per-socket Socket.IO limits and env configuration.
- Updated README, `.env.example`, Socket.IO contract, deployed-verification docs
  and dependency record.
- No gameplay, creator, catalog or schema behavior changed in this pass.

## Verified checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | PASS |
| `npm test` | PASS — **151 passed**, 14 skipped (opt-in cloud/Supabase) |
| `npm run build` | PASS |
| Local HTTP verifier | PASS — **30/30** |
| Runner smoke: PVP_SCORE_RACE, 3 clients | PASS |
| Runner smoke: PVP_SPEED, 2 clients | PASS |
| Runner reads saved HTTP results | PASS (CANCELLED after smoke end) |
| Cleanup dry-run | PASS — no rows older than 30 days in local DB |
| Socket connection/event limits | Implemented; defaults 20/IP and 20/sec |
| Production audit | 3 high accepted Prisma CLI/config chain; Socket.IO added none |
| Render deploy + runner | **BLOCKED** |

## Reviewer acceptance checklist

- [x] Release sequence uses `prisma migrate deploy` only.
- [x] Environment matrix and Render settings documented.
- [x] CORS and Socket.IO allowlist/config documented.
- [x] Restart behavior documented (RUNNING/FINALIZING cancelled; no recovery).
- [x] Cleanup command scoped to terminal records, dry-run by default.
- [x] HTTP/socket/body/room/socket limits documented and enforced.
- [x] Diagnostics/health/ready/version/log redaction documented.
- [x] HTTP OpenAPI and Socket.IO contract available.
- [x] Runner demonstrates room creation, joins, socket attach, start, answers,
      reveal/standings, results and end without a frontend.
- [ ] Render deployed verification and runner from a network-enabled machine.

## Residual risks

- Single process only; no Redis adapter or multi-instance room coordination.
- Live matches are not recovered after restart (cancelled).
- Remaining Prisma advisory accepted; see dependency docs.
- Provider adapters for RAWG/YouTube/Twitch/Spotify are still not implemented.
- Images/uploads remain out of scope.

## Final state

All eight deliverables have local implementation and tests. The only open item is
external deployment proof against Render, which requires network access from the
operator's machine:

```bash
npm run verify:deployed -- \
  --base https://higherorlower-api.onrender.com \
  --cold-start-timeout-ms 120000 \
  --expect-commit <deployed-sha>
npm run multiplayer:run -- --base https://higherorlower-api.onrender.com
```
