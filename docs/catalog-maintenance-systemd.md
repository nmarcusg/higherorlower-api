# Workstation catalog maintenance

This is an optional user-level systemd schedule for the local checkout at
`/home/nico/repos/higher_or_lower_api`. It runs only while that workstation is
on and the user systemd manager is active. It does not provide hosted
availability and does not use a paid scheduler.

## Refresh schedule

The daily job refreshes `game-rating`, `game-player-count`, and
`twitch-followers`, with minimum complete-set sizes of 90, 90, and 45 items,
respectively. The weekly job refreshes the three TMDB categories,
`game-release-date` through IGDB, and `youtube-subscribers` when their required
provider keys are configured, requesting up to 200 items with a minimum of 180
for each. Missing weekly provider keys cause that category to be logged as
skipped.

The monthly job refreshes `music-monthly-listeners` on the first day of the
month, shortly after Metrika's free-tier quota reset. It requests 200 items in
twenty batches of ten and requires at least 180 valid, freshly collected items
before it can replace the prior set.

This is workstation maintenance: the computer must be powered on, connected to
the network, and running the user's systemd manager at the scheduled time. The
user timer does not run while the user manager is stopped. No linger setting is
changed by this setup. Both timers use the explicit `Asia/Manila` timezone,
independent of the workstation's PST clock configuration.

Each category is refreshed in a separate importer process with exactly one
`--category <id> --force` pair. That `--force` can replace only that category's
system playset. The matching `--min-items` floor is validated after provider
normalization and before any transaction; an underfilled response cannot
replace a larger last-good set. The runner never uses `--all`, never runs
Spotify or MusicBrainz-backed categories, and continues to later categories if
one refresh fails. A failed category keeps its existing items; the importer
records a failed refresh status without changing the last successful refresh
timestamp.

The default `.env.cloud` at the repository root is the authoritative database
configuration. Optional provider credentials may be placed in
`~/.config/higher-or-lower/providers.env`; only `TMDB_API_KEY`,
`TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `YOUTUBE_API_KEY`, and
`METRIKA_API_TOKEN` are read from
that file. It must be outside the repository, owned by the current user, and
mode `0600`. The private file cannot override database settings. Do not put
credentials in the unit files.

The runner serializes concurrent invocations with a per-user lock file in the
system temporary directory. A lock left by a killed process is not removed
automatically; inspect the PID and remove the stale lock manually before
retrying. Provider refreshes are bounded to 20 minutes per category, and the
systemd service has a three-hour overall limit.

## Review the plan without connecting

From the repository root:

```bash
node scripts/catalog-maintenance.mjs --plan-only --date 2026-11-23
node scripts/catalog-maintenance.mjs --plan-only --weekly-only
```

`--plan-only` reads configuration and prints the planned category IDs, but
does not connect to the database or contact providers. The date override is
available only in this mode. A normal `--dry-run` still contacts configured
providers and reads the database; it performs no database writes, but provider
quotas or request limits may apply.

## Install the user units

Review the unit examples under `systemd/user/`. Adjust `WorkingDirectory`,
`ExecStart` to the workstation's absolute Node.js 22+ path, and the provider
env path if needed. Then install the reviewed files:

```bash
mkdir -p ~/.config/systemd/user ~/.config/higher-or-lower
chmod 700 ~/.config/higher-or-lower
install -m 600 /home/nico/repos/higher_or_lower_api/systemd/user/higher-or-lower-catalog@.service.example ~/.config/systemd/user/higher-or-lower-catalog@.service
install -m 600 /home/nico/repos/higher_or_lower_api/systemd/user/higher-or-lower-catalog-daily.timer.example ~/.config/systemd/user/higher-or-lower-catalog-daily.timer
install -m 600 /home/nico/repos/higher_or_lower_api/systemd/user/higher-or-lower-catalog-weekly.timer.example ~/.config/systemd/user/higher-or-lower-catalog-weekly.timer
install -m 600 /home/nico/repos/higher_or_lower_api/systemd/user/higher-or-lower-catalog-monthly.timer.example ~/.config/systemd/user/higher-or-lower-catalog-monthly.timer
```

Create the optional provider file only if those categories should be refreshed;
keep its values private and set `chmod 600` on it. This runbook does not install,
enable, or start the timer.

When ready, reload and enable the timers explicitly:

```bash
systemctl --user daemon-reload
systemctl --user enable --now higher-or-lower-catalog-daily.timer higher-or-lower-catalog-weekly.timer higher-or-lower-catalog-monthly.timer
```

Inspect activity and logs with:

```bash
systemctl --user list-timers 'higher-or-lower-catalog-*'
systemctl --user status higher-or-lower-catalog@daily.service higher-or-lower-catalog@weekly.service higher-or-lower-catalog@monthly.service
journalctl --user -u higher-or-lower-catalog@daily.service -u higher-or-lower-catalog@weekly.service -u higher-or-lower-catalog@monthly.service --since today
```

To stop or remove the schedule:

```bash
systemctl --user disable --now higher-or-lower-catalog-daily.timer higher-or-lower-catalog-weekly.timer higher-or-lower-catalog-monthly.timer
```

## Status and failure handling

Logs include category IDs, item counts, and sanitized refresh outcomes. They do
not include environment values or provider response bodies. A nonzero service
exit means at least one selected refresh failed; review that category's log and
the database refresh status, then retry only that category with the runner's
manual `--dry-run` or the existing catalog CLI. Do not use `--all --force` for
maintenance.
