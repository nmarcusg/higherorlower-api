# Pass 4 — Completed Custom-Playset API

**Status:** verification/closure pass. The owner-scoped creator API already
existed in `main`; this pass proves it end to end and updates the client handoff.
No schema or ownership rule was changed.

## 1. Required behavior

- Creators require a verified Supabase account.
- Owner-only draft CRUD, optimistic revision, publish, unpublish and soft archive.
- Public catalog only exposes PUBLISHED + PUBLIC/UNLISTED sets.
- Guests can play any eligible published set without an account.
- Full numeric editor content remains owner-only.
- Active sessions keep a frozen snapshot when the set changes.
- OpenAPI and Postman examples match the implemented routes.
- Images remain a separate deliverable.

## 2. Implemented routes

| Method | Path | Guard |
| --- | --- | --- |
| GET | `/api/v1/me/playsets` | verified creator; own rows only |
| POST | `/api/v1/me/playsets` | verified creator; creates a PRIVATE DRAFT |
| GET | `/api/v1/me/playsets/:id` | verified creator; owner detail with values |
| PUT | `/api/v1/me/playsets/:id` | verified creator; full replacement + `expectedRevision`; reverts to DRAFT |
| POST | `/api/v1/me/playsets/:id/publish` | verified creator; PUBLIC/UNLISTED, 5–200 items, ≥2 distinct values |
| POST | `/api/v1/me/playsets/:id/unpublish` | verified creator; returns to DRAFT |
| POST | `/api/v1/me/playsets/:id/archive` | verified creator; soft archive, idempotent |
| GET | `/api/v1/playsets` | public; published PUBLIC only |
| GET | `/api/v1/playsets/:id` | public; PUBLISHED PUBLIC or direct-link UNLISTED |
| POST | `/api/v1/sessions` | guest; published PUBLIC/UNLISTED content only |

## 3. Verification added in this pass

- New integration test: a guest can read and start a Classic session from a
  creator-published PUBLIC set.
- Same test proves a creator's DRAFT is not playable by a guest.
- Existing tests already cover ownership isolation, stale revision 409,
  concurrent same-revision updates, payload caps, image retention, publish
  validation, archive idempotency, frozen snapshots, and UNLISTED guest play.
- Postman collection gained a `Guest Play of Published Set` folder:
  create PUBLIC → publish → guest preview → guest solo session.
- OpenAPI request examples were added for create/update revision flows.

## 4. Things that must NOT change

- Creator ownership is always derived from the verified Supabase `user.id`.
- A foreign or missing set is reported as 404 (ownership is not disclosed).
- Numeric values never appear on public playset/session payloads.
- Editing published content reverts it to DRAFT; active snapshots are unaffected.
- Archive does not delete rows and blocks new sessions.
- System sets cannot be claimed or edited through creator routes.

## 5. Edge cases already covered

- Stale `expectedRevision` → 409 `REVISION_CONFLICT`.
- Two concurrent same-revision updates → exactly one wins.
- `SET_ARCHIVED` blocks edit/publish/unpublish.
- PRIVATE set publish → 400 `PUBLISH_VISIBILITY_REQUIRED`.
- Fewer than five items → 400 `PUBLISH_ITEMS_OUT_OF_RANGE`.
- Values that collapse to the same stored Number → `PUBLISH_DISTINCT_VALUES_REQUIRED`.
- Duplicate/foreign item IDs on update → 400.
- A published set edited later does not mutate an active session snapshot.
- Unknown creator token → 401; unconfigured auth → 503; upstream rate limit → 429.

## 6. Acceptance criteria

- [x] Owner/revision/draft/publish/unpublish/archive verified end to end.
- [x] Accounts required only for creator operations.
- [x] Guests can read and play eligible published sets.
- [x] Guest cannot play a DRAFT/PRIVATE/ARCHIVED set.
- [x] OpenAPI and Postman examples updated.
- [x] No numeric-value leak on public payloads.
- [x] Existing solo/creator tests remain green.
- [ ] Guest **hosting** of an eligible set is proven in Pass 5, when rooms exist.
- [x] Images remain out of scope.
