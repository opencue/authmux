# Changelog

## 0.1.28 - 2027-01-01

- `authmux parallel --run` no longer keeps Node in memory for the whole session: on Linux and macOS a small waiter of about 4 MB takes its place (`AUTHMUX_PARALLEL_LIGHT=0` goes back).
- Undo a Claude login that lands on another account than the profile's.
- Keep the profile's newer login when a session ends with an older one.
- Name the long-lived launcher process on Linux, so that an OOM guard can exclude it.

## 0.1.27 - 2026-08-27

- Correct npm package links to the canonical `opencue/authmux` repository.
- Add tokenless npm Trusted Publishing from GitHub Actions with provenance.
- Refresh vulnerable transitive dependencies to patched releases.
