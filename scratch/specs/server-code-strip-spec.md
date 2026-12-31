# Spec: tada server-code strip (feat/server-code-strip)

GO'd 12-30 recon (provisional-sunday-queue, pending item 1) + 12-17 ruling
(p4p8 memory: "strip as its own slice AFTER the SSE lane"). Base: main
`fe37032`. The retired tada serve backend (retired 12-17, `f0c38d6`) left
launcher-less server code in the repo; this slice removes exactly the GO'd
set and nothing else.

## Inventory (parent-verified against the code 12-31)

DELETE (files, 7):
1. `packages/adapters/src/serve.ts` (535L; only importer = adapters
   `index.ts:5` export; imports trigger.ts internally)
2. `packages/adapters/src/trigger.ts` (119L; only importer = serve.ts)
3. `packages/adapters/test/serve.test.ts` (15 tests)
4. `packages/adapters/test/serve-offline.test.ts` (6 tests)
5. `packages/adapters/test/trigger.test.ts` (7 tests) — 15+6+7 = 28 tests
6. `packages/web/src/lib/push.ts` (141L; "is tada serve up to date?"
   string at :59; consumers = PushButton.tsx only)
7. `packages/web/src/components/PushButton.tsx` (76L; only importer =
   App.tsx)

DELETE (tests cascading with the push chain, 2 files):
8. `packages/web/test/push-button.test.tsx` (5 tests)
9. `packages/web/test/push-lib.test.ts` (8 tests)

## Edits (3 files)

E1. `packages/adapters/src/index.ts` — remove the serve export line
    (`export { startServe, DEFAULT_PORT, ... } from './serve.js'`).
E2. `packages/web/src/App.tsx` — remove the PushButton import + the
    `{!webapp && <PushButton onToast={showToast} />}` render line only.
    Do NOT touch other `!webapp` branches (SyncButton, banners, authDead).
E3. `packages/web/vite.config.ts` — collapse the `server.proxy` ternary to
    the webapp branch only (`{...(devApi ? {'/mg': devApi, '/auth': devApi}
    : {})}`); rewrite the comment block dropping the legacy serve sentences,
    KEEPING the load-bearing webapp notes (TADA_DEV_API scratch-platform
    guidance + the changeOrigin/Host-preservation warning).

## Out of scope (leave untouched)

- `packages/web/src/lib/sync-engine.ts`, `session.ts`, `live.ts`,
  `SyncButton` + its tests, ALL other App.tsx `!webapp` branches — the
  legacy runtime engine is NOT in the GO'd strip.
- `packages/adapters/src/file-store.ts` (live consumers: core store.ts,
  electron test helpers, scripts/backfill-*.mjs, sync-ticktick.mjs),
  `cached-store.ts`, `applied-ops.ts` (electron controller/main),
  `notify.ts` (electron notifications.ts), `version.ts`.
- `packages/adapters/test/sync-pull.test.ts` (tests CachedStore),
  `sync-reconcile.test.ts` (tests scripts/sync-ticktick.mjs).
- `packages/electron/test/trigger-dispatch.test.ts` (tests electron's own
  trigger dispatch, not adapters DrainTrigger).
- `scripts/systemd/` mirror + `scripts/*.mjs` (12-17 ruling: history,
  keep). electron `cli.js` inertness — untouched until next rebuild.

## Gates

G1. `npm install` at the worktree root first (fresh worktree). If it fails
    mid-extraction with a truncated log → `npm cache verify`, retry with
    `npm install` (poisoned-cache gotcha, tada#8 report §4).
G2. Full chain `npm test` from the worktree root: green, exit 0.
G3. Suite deltas: adapters 76→48; web 606→593; core 90 / appkit 174 /
    shell-template 46 / electron 145 unchanged.
G4. `npm run typecheck -w @tada/web` exit 0; `npm run build` and
    `npm run build:webapp` both clean.
G5. Report both bundle entry hashes from `build:webapp` output
    (dist-webapp/assets/index-*.js) — the strip should be bundle-neutral
    (web has no adapters dep; proxy was dev-only; push.ts never bundled);
    the parent runs the deploy-side identity check separately.

## Discipline (subagent shell rules — hooks are ABSENT in subagents)

D1. Deletions: ONLY the 9 files listed above, via `git rm` with the exact
    repo-relative paths from the worktree root. NO `rm -rf` on any
    directory; NO deletion or overwrite of any file not listed; if an
    edit seems to require touching another file, STOP and report instead.
D2. `git add` with EXPLICIT paths only, never `-A`.
D3. Commits on `feat/server-code-strip` only; no merge, no push, no
    branch switches, no worktree operations.
D4. Long writes: keep each Write/Edit small; the parent diff-verifies
    everything.

## Report

Write `scratch/reports/server-code-strip-report.md` (commits, gate
outputs incl. the per-suite counts, deviations, bundle hashes) and commit
it. The parent reviews the full diff and re-runs the gates before merge.

