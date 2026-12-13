# RestoPOS — contributor rules

## Versioning — REQUIRED on every update, forever

Every change that ships (any commit that reaches `main`) MUST bump the app version
and add a changelog entry. No exceptions — a release without a version bump is a bug.

Both live in `src/App.jsx`:

1. **Bump the version** — `APP_VERSION` and `APP_VERSION_FULL` (keep them identical).
   - Format: `v<major>.<minor>.<patch>` (current scheme, e.g. `v29.14.23`).
   - Normal change → bump the patch (`…23` → `…24`). Larger feature/behaviour change → bump the minor.
2. **Add a changelog entry** at the TOP of the `CHANGELOG` array (newest first):
   - `version` matches `APP_VERSION`, `date` is the release date (e.g. `13 Dec 2026`).
   - Give the newest entry `badge:"Latest"` / `badgeColor:"#10b981"`, and set the
     previously-latest entry's `badge` to `""` so only one entry shows "Latest".
   - `notes` are **user-facing** (shop owners read these in the Update tab) — plain
     language, not developer jargon.

The version shows to users and drives "What's new" — treat it as part of the change,
not an afterthought.

## Before pushing
- `npm test` (all pass) and `npm run build` (clean) before any push.
