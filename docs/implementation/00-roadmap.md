# Higher or Lower Backend — Delivery Roadmap

**Status:** all eight passes implemented and locally verified, then hardened by
the focused correction pass on 17 November 2026. Hosted acceptance remains open:
Render was unreachable from the implementation environment. See
[`09-correction-pass-de96197.md`](09-correction-pass-de96197.md).

This roadmap replaces the delivery ordering in
[`higher_lower_backend_implementation_plan_v4.md`](../higher_lower_backend_implementation_plan_v4.md)
where the two disagree. The existing solo API and creator CRUD are treated as a
regression baseline, not as work to rewrite.

## Verified starting point

- Repository: `/home/nico/repos/higher_or_lower_api`, branch `main`.
- Local `main`: `9f04eb2` (`fix(creator): allow empty create drafts and align review findings`).
- `origin/main`: `5893c56` — local `main` is **2 commits ahead** and contains the
  owner-scoped creator CRUD work.
- `origin/backend-implementation`: `88d0449` — older, divergent branch. It is not
  the deployment branch and must not be merged wholesale.
- `npm run typecheck`: passes.
- Pure suites (`engine`, `runtime`, `rate-limit`): **43/43 pass** with
  `DATABASE_URL=` unset.
- Database-backed suites were not run in this planning session because no
  database was provided.
- No Socket.IO dependency, room routes, catalog table/endpoints, or build-version
  endpoint exists yet.
- The 11-category shape comes from the 21 September 2026 group-chat export:
  movie rating/release date/gross revenue, game rating/player count/release date,
  YouTube subscribers, Twitch followers, album count/monthly listeners/release
  date. Two categories were reported as still key-gated on the deployed frontend.
- Dependency findings remain as recorded in
  [`dependency-advisories.md`](../dependency-advisories.md): 9 total advisories,
  3 high production-reachable through the Prisma CLI/config chain. This must be
  re-checked, not assumed unchanged.

## Pass ordering and gates

| Pass | Deliverable | Depends on | Acceptance gate |
| --- | --- | --- | --- |
| 1 | Verified backend baseline | none | Local and remote SHAs reconciled; creator CRUD proven; dependency decision recorded; Render verified after cold start; `/version` exposes safe build info; all solo tests green. **Contract: [`01-verified-baseline.md`](01-verified-baseline.md).** |
| 2 | Backend-owned category catalog | 1 | Stable IDs, metric/provider/provenance/freshness/availability for all 11 categories; public catalog and safe previews; explicit supported/unavailable status. |
| 3 | Reliable content ingestion | 2 | Repeatable per-category refresh; validation, dedupe, truthful dates, overwrite protection; no provider calls in scoring; sessions freeze one revision. |
| 4 | Completed custom-playset API | 1, 2 | Owner/revision/draft/publish/archive proven end to end; accounts required only for creators; guests play eligible published sets; OpenAPI and Postman updated. |
| 5 | Guest room lifecycle | 4 | Create/join/code/nickname/host/capacity/start/leave/kick/cancel/expiry; reconnect restores the same actor; concurrent join/start cannot corrupt membership. |
| 6 | First multiplayer mode | 5 | Socket.IO transport; shared rounds/deadlines; one answer per actor; private acceptance acknowledgements; synchronized reveal; standings; atomic saved results. |
| 7 | Additional multiplayer presets | 6 | Fixed-time score race, then approved streak/HP variants; separate mode IDs and rule versions; per-preset scoring/timing tests; Classic/Time Attack unchanged. |
| 8 | Deployment and backend handoff | 1–7 | Controlled migration; environment/CORS/socket/restart/cleanup/limit/diagnostics docs; HTTP and socket contracts; Node multi-client runner. |

## Cross-cutting rules

- Preserve Classic and Time Attack solo exactly: rules, timings, hidden answers,
  idempotent retries, cancellation/finalization, and error envelope.
- Keep one Express/Socket.IO service, Prisma, pure engines, and one command queue
  per live session/room. No Redis, microservices, or mode-plugin framework.
- Server time at queue processing is authoritative for deadlines and scoring.
  Client timestamps are diagnostic only.
- Store only hashes of opaque game tokens. Never log or serialize raw tokens.
- Never call a provider during session creation, answer processing, or scoring.
- Freeze content, mode, rules version, and settings before a live match starts.
- Provider credentials and database URLs stay backend-only.
- Synthetic fixtures must never be presented as real provider data. Catalog
  availability must say `DEGRADED` when only synthetic content exists.
- Every new public endpoint needs an OpenAPI entry and at least one safe-error
  test. Every live socket path needs a reconnect and authorization test.
- Migrations are forward-only and applied with `prisma migrate deploy` as a
  controlled release step. Never `migrate dev`, `db push`, or destructive resets
  against hosted data.

## Decisions that must be frozen before Pass 6

Pass 1 does not need these, but Pass 6 cannot start without them:

1. Speed preset: round count, round duration, reveal duration, and the exact
   integer point formula.
2. Score race: independent progression (recommended) versus shared rounds, fixed
   match duration, and equal feedback delay.
3. Streak: multiplier thresholds, cap, rounding, and timeout reset.
4. HP: starting health, wrong/timeout damage, healing, and zero-HP eligibility.
5. Tie handling, all-eliminated/one-survivor behavior, disconnect treatment.
6. Room capacity, minimum players, host reconnect grace, and unstarted expiry.

Pass 6/7 froze these defaults and tests:
PVP_SPEED 5×15s / speed formula; PVP_SCORE_RACE 5 min / +1 / private progression;
PVP_SPEED_STREAK ×1.25/×1.5 at 3/5 (rules 1.0.1; unreachable ×2/streak-8 tier removed); PVP_SPEED_HP 100 HP / 25 damage / no heal. The later 1.0.1 decision adds 10 HP per correct answer, capped at 100.

## Document map

- [`01-verified-baseline.md`](01-verified-baseline.md)
- [`02-category-catalog.md`](02-category-catalog.md)
- [`03-content-ingestion.md`](03-content-ingestion.md)
- [`04-custom-playset-api.md`](04-custom-playset-api.md)
- [`05-guest-room-lifecycle.md`](05-guest-room-lifecycle.md)
- [`06-multiplayer-speed.md`](06-multiplayer-speed.md)
- [`07-multiplayer-presets.md`](07-multiplayer-presets.md)
- [`08-deployment-handoff.md`](08-deployment-handoff.md)
- Matching `*-review.md` files record the verification evidence.
