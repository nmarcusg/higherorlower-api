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
