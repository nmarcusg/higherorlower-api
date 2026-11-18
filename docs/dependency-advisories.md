# Dependency Advisories

Recorded for branch `backend-implementation`. Commands were run from the
repository root after a clean `npm ci` (Prisma Client 6.19.3 generated via the
`postinstall` hook).

> **Re-verified 9 October 2026** after the Supabase provider-adjustment pass.
> Adding `@supabase/supabase-js` (9 packages) introduced **no new advisories**;
> the counts below are unchanged. These advisories are **release blockers**: they
> must be resolved or explicitly accepted before a production release.
>
> **Re-verified 10 October 2026** (deployed-render pass): a non-forced
> `npm audit fix` applied **no dependency changes** (`package-lock.json`
> unchanged). Counts remain **9 total (3 moderate / 4 high / 2 critical)**;
> **production-only: 3 high** (`deepmerge-ts` ← `@prisma/config` ← `prisma`).
> There is no non-major fix available, so this is an **accepted release blocker**
> for the current staging service rather than something resolvable with a focused
> update; it would require a Prisma major.
>
> **Re-verified 17 November 2026 (Pass 1 baseline).** The audit set changed:
> `body-parser`, `qs` and `zod` advisories were reported. Non-breaking fixes
> updated `body-parser` (1.20.9) and `qs` (6.16.2); `zod` was upgraded to 4.6.7
> (typecheck and all tests pass). The remaining production-reachable set is the
> same **3 high** `deepmerge-ts` chain. A Prisma 7.10.1 upgrade removes it but
> requires the Prisma 7 config/adapter migration; that was evaluated and
> deliberately reverted as out of scope for Pass 1. See the 17 November section
> at the end of this file.

## Summary

| Scope | Result |
| --- | --- |
| `npm audit` (all dependencies) | **9 vulnerabilities** — 3 moderate, 4 high, 2 critical |
| `npm audit --omit=dev` (production reachable) | **3 high** — all from the `deepmerge-ts` advisory |
| `npm audit fix` (non-forced) | **No tracked dependency-version change** — npm applied no upgrades; `deepmerge-ts` needs a Prisma **major** |

## `npm audit` (all dependencies)

```
# npm audit report

@vitest/mocker  <=4.1.10
Severity: moderate
Vitest: Path Traversal / Arbitrary File Read via @vitest/mocker Redirect Mock - https://github.com/advisories/GHSA-82fw-gwwq-j7x9
Depends on vulnerable versions of vite
fix available via `npm audit fix --force`
Will install vitest@5.0.3, which is a breaking change
node_modules/@vitest/mocker
  vitest  <=4.1.10
  Depends on vulnerable versions of @vitest/mocker
  Depends on vulnerable versions of tinypool
  Depends on vulnerable versions of vite
  Depends on vulnerable versions of vite-node
  node_modules/vitest

deepmerge-ts  <8.0.0
Severity: high
DeepmergeTS has stack exhaustion when merging recursive object graphs - https://github.com/advisories/GHSA-ggr8-5vv4-36mx
fix available via `npm audit fix`
node_modules/deepmerge-ts
  @prisma/config  6.13.0-dev.1 - 8.1.0-dev.4
  Depends on vulnerable versions of deepmerge-ts
  node_modules/@prisma/config
    prisma  6.13.0-dev.1 - 8.1.0-dev.4
    Depends on vulnerable versions of @prisma/config
    node_modules/prisma

esbuild  <=0.24.2
Severity: moderate
esbuild enables any website to send any requests to the development server and read the response - https://github.com/advisories/GHSA-67mh-4wv8-2f99
fix available via `npm audit fix --force`
Will install vitest@5.0.3, which is a breaking change
node_modules/vite/node_modules/esbuild
  vite  <=6.4.2
  Depends on vulnerable versions of esbuild
  node_modules/vite
    vite-node  <=2.2.0-beta.2
    Depends on vulnerable versions of vite
    node_modules/vite-node

tinypool  <=2.1.1
Severity: critical
Tinypool: Prototype Pollution gadget in worker options leads to Remote Code Execution - https://github.com/advisories/GHSA-5gmw-xhrv-c9v3
Tinypool: Prototype Pollution Gadget to RCE in run() options - https://github.com/advisories/GHSA-85c8-ppgw-ccpr
fix available via `npm audit fix --force`
Will install vitest@5.0.3, which is a breaking change
node_modules/tinypool

9 vulnerabilities (3 moderate, 4 high, 2 critical)
```

## `npm audit --omit=dev` (production reachable)

```
# npm audit report

deepmerge-ts  <8.0.0
Severity: high
DeepmergeTS has stack exhaustion when merging recursive object graphs - https://github.com/advisories/GHSA-ggr8-5vv4-36mx
fix available via `npm audit fix`
node_modules/deepmerge-ts
  @prisma/config  6.13.0-dev.1 - 8.1.0-dev.4
  Depends on vulnerable versions of deepmerge-ts
  node_modules/@prisma/config
    prisma  6.13.0-dev.1 - 8.1.0-dev.4
    Depends on vulnerable versions of @prisma/config
    node_modules/prisma

3 high severity vulnerabilities
```

The production-reachable set is smaller than the full set: `vitest` and its
transitive `@vitest/mocker`, `vite`, `vite-node`, `esbuild` and `tinypool`
packages are reachable only through the `vitest` devDependency and are therefore
absent from a dev-omitted install.

## Production vs development exposure

### Development only — not present in a `--omit=dev` install

- `tinypool` (critical, GHSA-5gmw-xhrv-c9v3 and GHSA-85c8-ppgw-ccpr)
- `@vitest/mocker` (moderate, GHSA-82fw-gwwq-j7x9)
- `esbuild` (moderate, GHSA-67mh-4wv8-2f99)

All three are pulled in by `vitest` (and its `vite`/`vite-node` toolchain), which
is a `devDependency`. They run only while the test suite executes locally or in
CI, never in the deployed HTTP service. They are not exploitable through the API
surface.

### `deepmerge-ts` (high, GHSA-ggr8-5vv4-36mx) — production-reachable by peer edge

Dependency path (as reported by npm):

```
deepmerge-ts@7.1.5
  <- @prisma/config@6.19.3
    <- prisma@6.19.3
      <- (peer of) @prisma/client@6.19.3
```

`prisma` is declared under `devDependencies`, but `@prisma/client` — a
production dependency — declares `prisma` as a **peer dependency**
(`peerDependencies: { "prisma": "*" }`). npm therefore treats the `prisma` CLI
tree as production-reachable, which is why `npm audit --omit=dev` still reports
the 3-node `deepmerge-ts → @prisma/config → prisma` chain as high severity.

Practical runtime exposure is negligible: the deployed process runs
`node dist/server.js`, which loads the generated `@prisma/client` only. The
vulnerable `deepmerge-ts` function is invoked by `@prisma/config` when the Prisma
**CLI** loads/merges a `prisma.config` file (or during `prisma generate` at
install/build time), not by the query runtime and not on any request path. The
advisory (stack exhaustion when merging recursive object graphs) requires an
attacker to control a deeply recursive config object passed to the Prisma config
loader, which this service never does.

## `npm audit fix` outcome (reconciled)

The npm report annotates the `deepmerge-ts` advisory with
`fix available via npm audit fix`, which implies a non-breaking fix exists inside
the current ranges. That annotation is a heuristic and, in this environment, it is
misleading. Running the non-forced fix produced **no change**:

```
$ npm audit fix
up to date, audited 191 packages in 18s
...
9 vulnerabilities (3 moderate, 4 high, 2 critical)
```

The non-forced fix applied **no tracked dependency-version changes**: no package
pinned in `package.json` or `package-lock.json` was upgraded. (A
`npm audit fix --dry-run` probe did list pending *optional* platform additions
such as `fsevents` and `@rollup/rollup-*`; the lockfile is therefore not
byte-for-byte immutable in principle, but no already-tracked dependency changed
version.) Reason: the vulnerable range for `@prisma/config` is
`6.13.0-dev.1 - 8.1.0-dev.4`; the only non-vulnerable releases are outside that
window (i.e. `>= 8.1.0-dev.5`, a major version). `package.json` pins `prisma` to
`^6.2.1`, so no in-range 6.x release resolves the advisory, and npm correctly
applies nothing without `--force`; the `deepmerge-ts` advisory therefore requires
a Prisma **major** upgrade.
A non-forced fix is therefore **not applicable**; leaving the advisory in place is
the accurate outcome, not an omission. The earlier report's implication that the
`deepmerge-ts` chain had no available fix was directionally correct but the npm
"fix available via `npm audit fix`" label can be read as contradicting it — the
label refers to a major-version path that `--force` (breaking) would be required
to take.

## Residual risk and deferred remediation

- `deepmerge-ts` / `@prisma/config` / `prisma` (high): deferred. Remediation
  requires a **major** Prisma upgrade (`>= 8.1.0-dev.5`) outside `^6.2.1`, which
  is out of scope for this pass and would be a breaking change. It is reachable
  only through the CLI/config loader, not the request runtime.
- `vitest` toolchain (`tinypool` critical, `esbuild`/`@vitest/mocker` moderate):
  deferred. Remediation requires `vitest@5` / `vite@6` major upgrades; dev-only,
  no production exposure.
- No `overrides` were added. Introducing lockfile `overrides` would require
  re-running the full check suite (typecheck, build, tests with and without the
  database) and is intentionally deferred to keep this cleanup pass minimal.

Re-run `npm audit` and `npm audit --omit=dev` after any future dependency bump to
refresh this record.

## Re-verification — 17 November 2026 (Pass 1)

Commands, from a clean install:

```bash
npm ci
npm audit
npm audit --omit=dev
```

### Initial result

```text
npm audit:            12 vulnerabilities (4 moderate, 6 high, 2 critical)
npm audit --omit=dev:  6 vulnerabilities (1 moderate, 5 high)
```

New production-reachable findings compared with the 10 October record:

- `body-parser < 1.20.9` — high, compressed-request trailing-bytes DoS.
- `qs 6.7.0 - 6.16.0` — moderate, `arrayFormat: comma` TypeError DoS.
- `zod < 4.6.6` — high, memory exhaustion on oversized constrained collections.

### Fixes applied

- Non-forced `npm audit fix` updated `body-parser` **1.20.8 → 1.20.9** and
  `qs` **6.16.0 → 6.16.2**.
- `zod` upgraded **3.24.x → 4.6.7**. `npm run typecheck`, the full database-backed
  test suite, the pure suite, and `npm run build` all pass. No schema or
  validation behavior changed.
- No `overrides` were added.

### Remaining result

```text
npm audit:            9 vulnerabilities (3 moderate, 4 high, 2 critical)
npm audit --omit=dev: 3 high
```

The production-reachable set is still only:

```text
deepmerge-ts < 8.0.0
  <- @prisma/config@6.x
    <- prisma@6.x (peer of @prisma/client)
```

`@prisma/client` remains on `^6.2.1` and `prisma` remains on `^6.2.1`.

### Prisma 7 evaluation

`prisma`/`@prisma/client` 7.10.1 are outside the advisory's vulnerable range and
would remove the remaining production high. They were installed and evaluated,
then reverted because Prisma 7 rejects datasource `url`/`directUrl` in
`schema.prisma` and requires:

- a `prisma.config.ts` for Migrate URLs, and
- a client adapter or Accelerate URL passed to `PrismaClient`.

That is a connection/configuration migration, not a dependency bump. It is
deferred until a dedicated pass can update `prisma.config.ts`, the runtime client
construction, migration commands, and the Supabase/Render connection docs
together. Reverting restored the tested Prisma 6 client.

### Accepted risk

- **Advisory:** `deepmerge-ts` stack exhaustion (GHSA-ggr8-5vv4-36mx).
- **Production reachability:** through the Prisma CLI/config loader, not the
  request runtime. The deployed process runs `node dist/server.js` and loads the
  generated client; no request path merges user-controlled Prisma config.
- **Compensating controls:** no user-supplied Prisma configuration, no
  `prisma.config` parsing on the request path, migrations run only as a
  controlled release step, and request bodies remain bounded (32 KiB general /
  128 KiB creator).
- **Review date:** re-check when Prisma 7 is adopted, or no later than the
  deployment/handoff pass. Do not claim the production audit is clean.

### Deferred dev-only findings

`vitest` and its `vite`/`tinypool`/`esbuild`/`@vitest/mocker` chain remain
dev-only. A fix requires `vitest@5`/`vite@6+`, a major test-toolchain change.
They are not reachable from the deployed HTTP service.

### Release readiness re-check — 18 November 2026

`npm audit --omit=dev --json` still reports three high findings, all in the
accepted `deepmerge-ts -> @prisma/config -> prisma` CLI/config chain. It reports
zero production moderate or critical findings and no new Socket.IO finding. No
dependency versions or overrides changed during this readiness pass; the
dedicated Prisma configuration/adapter migration remains deferred.

### Pass 8 re-check (Socket.IO included)

Adding `socket.io`/`socket.io-client` 4.8.4 did not add a production advisory.
`npm audit --omit=dev` remains **3 high** from the accepted
`deepmerge-ts → @prisma/config → prisma` chain. Dev-only vitest findings are
unchanged. No new accepted risk was introduced for multiplayer.
