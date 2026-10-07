# Frontend Reference (read-only)

This backend repository is standalone. The existing Next.js frontend is **not**
part of this repository and must not be imported, copied, or moved into it. It is
referenced only as a read-only gameplay reference for intended behavior.

- Repository: <https://github.com/tjbriza/HigherLower>
- Reference commit: `c7e29dcafc2bd53e687cbb9a31381a53e2d4c667`
- Recorded on: 2026-10-07

## Notes

- No frontend files, tags, or branches are created in this repository.
- The gameplay rules in [`docs/higher_lower_platform_implementation_plan.md`](higher_lower_platform_implementation_plan.md)
  are authoritative for this backend. Known implementation defects in the frontend
  are intentionally **not** reproduced here.
- Until the separate frontend migration pass, the deployed Next.js client still
  fetches full item pools and computes results locally. Server authority and answer
  exposure are therefore unresolved in the deployed UI. See [`README.md`](../README.md).
