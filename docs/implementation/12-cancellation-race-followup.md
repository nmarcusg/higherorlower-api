# Cancellation race follow-up

Base: `45ab373`. Scope: attachment ownership and the cancellation/finalization
boundary. No dependencies, migrations, scoring rules or provider adapters changed.

The existing correction revokes a departing host's socket/receipt authority and
projects retained cancellation as `CANCELLED`. Review found remaining races:

- An attachment can hold a stale RUNNING database view while cancellation wins.
  The runtime terminal marker now takes precedence before publishing the socket.
- An attachment that observes cancellation after initialization now uses the
  same safe terminal projection as other attach/resync paths.
- Concurrent reconnects now replace the current socket immediately before
  publication, disconnecting the displaced socket even when authorization reads
  complete out of order.
- Host leave/end may cancel a FINALIZING session. The finalizer locks the same
  session row as lifecycle mutations before reading status or saving results.
  Whichever transaction wins determines the outcome: cancellation preserves
  abandoned results; completed finalization preserves finalized scores.
- Ending an already FINISHED room no longer tells its runtime to cancel.

Regression coverage uses gated database reads for reconnect/cancellation overlap,
authorized guest initialization during host leave/end, cancellation from
FINALIZING, an HTTP end after FINISHED, and overlapping finalizer/end transactions.
Existing real Socket.IO tests cover immediate host revocation, retained guest
receipts, host-end access, terminal resync and cleanup.

All database verification must use a disposable local database with committed
migrations, never the shared development or hosted database. Deployment acceptance
is separate. No push or deployment is part of this correction.

Verification on 2026-11-18: typecheck and production build passed. All six
migrations applied to a newly created disposable local PostgreSQL database; the
full suite passed with **188 passed, 14 skipped**, including nine real Socket.IO
tests and eight new race/lifecycle regressions. The skipped suites are opt-in
cloud/Supabase checks. The disposable database was removed afterward. Hosted
verification, the standalone HTTP verifier and multiplayer runner were not run
in this follow-up.
