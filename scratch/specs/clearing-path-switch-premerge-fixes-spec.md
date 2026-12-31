# Spec: clearing-path switch — pre-merge fixes (2027-01-01)

Operator ruling 01-01 ("keep ruling — fix + ship"): the amended P2 stands
(clear = delete the note→task link, no blank successor). Two parent-verified
defects in the built switch must be fixed before merge. Base:
`feat/clearing-path-switch` @ `f306334`. Governing design unchanged
(scratch/specs/clearing-path-switch-spec.md).

## Fix 1 — the edge gate must only trust relations READ FROM THE SERVER

File: `packages/appkit/src/session/note-clear.ts`, `edgeGateDisqualifies`.

As built: disqualifies when the uuid is `soil_`-prefixed, version ≥ 1, and
`relations?.some(edge)` is false — which is ALSO true when `relations` is
`undefined`. But a replica row carries `relations` only when a server answer
carried the field (appkit `replica.ts` `rowToRecord`; the api always attaches
an array). An optimistic row, and a row merely re-keyed by drain feedback,
have `relations: undefined` = "not read yet", NOT "no edge". Consequence as
built: a just-synced note hides until the next pull re-reads it, and an edit
inside that window re-mints v1 (deterministic-uuid collision).

Required: return `false` when `row.relations` is not an array. Order of
checks: `soil_` prefix → `Array.isArray(row.relations)` → version ≥ 1 → edge
absent. Amend the module doc's edge-gate bullet accordingly.

## Fix 2 — the re-add version must not depend on the cleared-list surviving

As built, a re-add with no head mints `postClearVersion(...) ?? 1`. If the
local cleared-list is lost (site data wiped) the rule yields v1, which
collides with the live, unlinked v1 (`<uid>::note`) — a silent mis-save.

Required, `note-clear.ts`: add `latestNoteRow(rows, uid): NoteClearRow |
null` — among rows matching the §6 idioms (edge `contained_by → core_<uid>`
OR `metadata.task_source_id === uid`), the highest `note_version` (ties break
on the larger `${updated_at ?? ''}${uuid}`), IGNORING both disqualifiers (a
cleared row stays live and pulled, so it is still in the replica). Add
optional `updated_at?: string | null` to `NoteClearRow`.

Deciders, the no-head + non-blank-notes branch:
- web `noteEffectsFor` (packages/web/src/lib/session-lane.ts): read the
  rows ONCE (`replica.all()`), head via `noteHeadRowFromRows(rows, uid)`;
  `version = Math.max(postClearVersion(noteClears, uid) ?? 1,
  noteVersionOf(latest) + 1)` when a latest row exists;
  `supersedes` = the cleared-list entry's `headRef` when an entry exists,
  else the latest row's `uuid` (the replica uuid IS the ref idiom on web).
- electron `onPut` (packages/electron/src/notes-lane.ts): same over
  `this.rows`; the supersedes fallback = `await this.globalRefOf(latest.uuid)`
  (read-through-remap).
Update both decider docstrings.

## Tests

appkit `packages/appkit/test/note-clear.test.ts`:
- gate: `relations` undefined → false even for a `soil_` v3 row (THE
  regression pin); walked row with `relations: []` → true; with the edge →
  false; walked v0 row with `[]` → false.
- `latestNoteRow`: highest version including an edge-less (cleared) row;
  ignores non-matching rows; null when none; the tie rule.

web: `packages/web/test/live-note-read.test.ts` — a feedback-only row
(`soil_` uuid, v1, no `relations` key) is still the head.
`packages/web/test/write-lane.test.ts` — re-add with an EMPTY cleared-list
after a server-side clear (walked row, `relations: []`, v2) mints v3 with
`supersedes` = that row's uuid.

electron `packages/electron/test/notes-lane.test.ts` — the same two shapes;
`supersedes` = the read-through-remap ref.

Reconcile: any existing test that models a server-cleared row WITHOUT a
`relations` array must now give it `relations: []`. List every such edit in
the report.

## Gates + records

- `npm test` exit 0; `npm run typecheck -w @tada/web`, `npm run build`,
  `npm run build:webapp` exit 0; report per-suite counts + the dist-webapp
  entry hash. node_modules already exists in this worktree — do not
  reinstall; if ever needed: `npm install --no-audit --no-fund`.
- Append "Pre-merge fixes (2027-01-01)" to
  `scratch/reports/clearing-path-switch-report.md` and an "01-01 amendments"
  section to `scratch/specs/clearing-path-switch-spec.md`.
- NO file deletions; `git add` explicit paths; commits on
  `feat/clearing-path-switch` only; no push, no merge, no branch/worktree ops.
