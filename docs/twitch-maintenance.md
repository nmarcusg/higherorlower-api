# Twitch follower refresh maintenance

The hosted `twitch-followers` category was refreshed on 2026-11-22 from the
first 50 owner-approved identities in the dated TwitchMetrics most-followed
roster. DecAPI supplied 50 follower counts; all 50 stored items have the
`DecAPI Twitch followers` source label and are playable. The source is public
and requires no Twitch credentials. The roster itself is reviewed seed data,
not a continuously updated global ranking.

## Keep the category playable

The category freshness limit is 14 days, measured conservatively from the
oldest request time minus 240 seconds for DecAPI's cache layers. The optional workstation maintenance timer refreshes this
category daily; see `catalog-maintenance-systemd.md`. It runs only while the
workstation and user systemd manager are active. If unavailable for an
extended period, use the manual refresh below.

From the repository root, run only the Twitch category refresh against the
intended hosted database:

```bash
ENV_FILE=.env.cloud npm run catalog:refresh -- --category twitch-followers --force
```

The command makes at most 50 sequential public requests, uses the 50-entry
reviewed roster, and replaces only the Twitch playset after all responses pass
validation. A failed refresh preserves the current items and records failure
status. Confirm the command reports `created` or `updated` with 50 items, then
check `/api/v1/categories` and confirm Twitch is `SUPPORTED` before the
freshness deadline. Do not run `--all` for routine Twitch maintenance.

To keep the identities aligned with the most-followed leaderboard, review the
source roster notes in `src/catalog/data/README.md` and update the reviewed
roster separately. A follower-count refresh does not discover or add accounts.
