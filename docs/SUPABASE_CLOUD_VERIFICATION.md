# Hosted Supabase verification

Backend-only checks for the **hosted** Supabase project, driven from `.env.cloud`.
This never touches your local `.env`, never weakens the local Supabase test guard
(`scripts/supabase-test.mjs` still refuses non-loopback targets), and never
pushes or deploys.

## Selecting the env file (`ENV_FILE`)

Entry points (`src/server.ts`, `prisma/seed.ts`, `src/playsets/imports.ts`) load
`process.env.ENV_FILE || '.env'` **before** importing `@prisma/client`, so a
different file can be used without editing `.env`:

```bash
ENV_FILE=.env.cloud npm run seed:fixtures     # seed the hosted DB (synthetic, idempotent)
ENV_FILE=.env.cloud npm run dev               # run the API against the hosted DB locally
```

The env file is loaded before Prisma's own `.env` load, and because
`process.loadEnvFile()` does not override already-set variables, the chosen file
wins. The local Supabase test guard (`scripts/supabase-test.mjs`) still refuses
non-loopback targets, so this cannot weaken it.

## Prerequisites

`.env.cloud` (git-ignored) with:

```
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_ANON_KEY=sb_publishable_…         # publishable key only
DATABASE_URL=postgresql://…                # direct, or session pooler for IPv4 hosts
DIRECT_URL=postgresql://…                  # direct/session (used by migrations)
# Optional, for the valid-identity check:
# CLOUD_TEST_EMAIL=…
# CLOUD_TEST_PASSWORD=…
```

## Commands

| Command | Purpose |
| --- | --- |
| `npm run cloud:check` | **Read-only.** Loads `.env.cloud`, confirms all three targets are the same project ref, probes the Auth endpoint, and inspects tables / `_prisma_migrations` / RLS / grants. No migrations, no writes. |
| `npm run test:cloud` | Full run: read-only inspection → `prisma migrate deploy` (if the project is fresh/consistent) → hosted auth + persistence tests. |
| `npm run cloud:migrate` | Same, but also allows `migrate deploy` when a schema-history conflict was detected (after you have reviewed the report). |
| `npm run cloud:auth` | **Auth-only.** Skips the database and runs just the hosted Auth/separation checks — use when the direct connection is IPv6-only and unreachable from this host. |

Only `prisma migrate deploy` is ever used — never `migrate dev`, `db push` or any
reset. If application tables exist **without** Prisma migration history, the run
stops and reports the conflict before changing anything.

## What is verified

1. **Same project**: `SUPABASE_URL`, `DATABASE_URL` and `DIRECT_URL` all resolve
   to the same project ref (direct `db.<ref>.supabase.co`, or pooler
   `postgres.<ref>@…pooler.supabase.com`).
2. **Auth reachable**: `GET /auth/v1/settings` responds with the publishable key.
3. **Schema**: the application tables (`categories`, `playsets`, `playset_items`,
   `game_sessions`, `game_results`) exist and `_prisma_migrations` contains the
   committed migrations.
4. **RLS / grants**: reports `relrowsecurity` for those tables and the
   `role_table_grants` rows. **Do not assume either way — check.** On this project
   the read-only check found **RLS enabled on all application tables**
   (`relrowsecurity=true`, not forced), because the project enables RLS on new
   tables. Prisma connects as the table owner and is unaffected; with the Data API
   disabled this is fine. If the Data API is enabled later, verify/add RLS
   **policies** explicitly (enabled RLS with no policies denies the Data API).
5. **Writer/cleanup**: creates a uniquely-identified `playsets` row (`cloud-verify-…`)
   with two items, verifies cascade delete, and removes it. Synthetic fixtures are
   never seeded.
6. **Auth through the test harness** (test-only route, never in the production app):
   missing/malformed/invalid tokens → `401`; a 64-hex guest token cannot
   authenticate as a creator; a Supabase-shaped token cannot authenticate a guest
   session route. With a designated account configured, a real login token yields
   `creatorId === user.id` and cannot be overridden by body/query fields.

The valid-identity test is **skipped** when no designated account is configured;
the run prints that the check was skipped rather than faking it.

## Providing a test account securely

Create (or designate) a dedicated user in the hosted project, then add to
`.env.cloud`:

```
CLOUD_TEST_EMAIL=cloud-verify@your-domain.example
CLOUD_TEST_PASSWORD=<a throwaway password>
```

**Option A — designated account (least privilege, preferred).** Create and
*confirm* one throwaway user in the dashboard, then set:

- `CLOUD_TEST_EMAIL` / `CLOUD_TEST_PASSWORD`

Identity verification uses only the publishable key via
`auth.signInWithPassword`. The tests never delete this account.

**Option B — disposable auto-create (opt-in).** Add `SUPABASE_SERVICE_ROLE_KEY`
(or `SUPABASE_SECRET_KEY`) to `.env.cloud`. The suite then creates an
already-confirmed disposable user with **generated** credentials
(`admin.createUser({ email_confirm: true })`), signs in with the publishable key,
asserts `creatorId === user.id` and override-proofing, and **deletes the user**
in `finally`/`afterAll`. The privileged key is used **only** for that
create/delete — never for application identity verification.

Notes:
- This project has `mailer_autoconfirm=false`, so a plain sign-up returns no
  session. Do **not** change project-wide email-confirmation settings to work
  around this; satisfy confirmation instead (dashboard-confirm, or Option B).
- If neither Option A nor Option B is configured, the valid-identity test is
  **skipped** and the run says so — it is never faked. Required access is exactly
  one of: a confirmed designated account, or a service-role/secret key.
- Generated and designated credentials are never printed, logged, or committed.

## Safety

- No secrets are printed: output contains only the project ref, host kinds, table
  names, booleans and counts.
- Writes are limited to the uniquely-identified temporary record created and
  deleted by the run.
- Supabase-managed `auth`/`storage` schemas are never modified.

## Connectivity: direct connection vs Session pooler (IPv6)

Supabase's **direct** connection (`db.<ref>.supabase.co`) resolves to an **IPv6-only**
address unless the project has the IPv4 add-on. Some hosts (including this
workspace, verified: AAAA-only DNS, IPv6 egress failed while IPv4 succeeded) have
no IPv6 route, so `db.<ref>.supabase.co:5432` is unreachable from them even though
the project is healthy.

In that case set **both** `DATABASE_URL` and `DIRECT_URL` in `.env.cloud` to the
**Session pooler** string (IPv4, port 5432; the ref is in the username
`postgres.<ref>`), then re-run `npm run test:cloud`. Alternatively run
`npm run test:cloud` from an IPv6-capable host (for example the Render service
itself). `npm run cloud:auth` verifies Auth without any database connection.

## Troubleshooting

- **`Could not inspect the hosted database`** — the direct connection
  `db.<ref>.supabase.co` is IPv6-only unless the project has the IPv4 add-on. On an
  IPv4-only host, set `DATABASE_URL`/`DIRECT_URL` to the **Session pooler**
  (`…pooler.supabase.com:5432`).
- **`different project ref`** — the DB strings belong to another project; re-copy
  them from the same project's Connect panel.
- **RLS all `false`** — expected for Prisma-created tables; it only matters if you
  expose the tables through the Data API.
