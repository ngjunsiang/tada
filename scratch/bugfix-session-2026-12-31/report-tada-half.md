# tada#10 tada half — RESUME report (reconcile + flake triage)

Session: bugfix-session-2026-12-31 · date 2026-12-31 · agent zcode (resume)
Worktree: `/home/kureshii/ngjunsiang/tada-wt-bugfix-core` (branch
`feat/done-window-prepend`) · implementation commit `1aa3311` (untouched)
Spec: `spec-tada-half-resume.md` (this session's slice spec, committed on
main — `41aa768`; kickoff inventory committed at `5f27deb` on this branch)

## Outcome

- The 6 legacy conversion-shape tests in `packages/web/test/write-lane.test.ts`
  reconciled — the prepend legitimately fires in all six (every fixture is the
  unflushed-window shape; no drained-row fixture is affected, so no detection
  bug). Full `npm test` from the worktree root: **48 test files, 606/606
  PASSED, 0 failed** (run after reconcile + build, 2026-12-31 ~01:52).
- Both non-conversion failures triaged (verdicts below); neither needed a
  code change.
- No src/ file touched. Commit (explicit paths): the test file + this report.

## What 1aa3311 contains (implementation summary, from the diff)

### The done-window prepend (`packages/web/src/lib/session-lane.ts`)

- `createEffectFor(item, template)` — the minted branch's create-effect
  builder, extracted verbatim: full-mirror `taskPayload`/`recurrencePayload`,
  `relationsOf(item)` (omitted when empty), the item's OWN client timestamps
  (`naiveToUtcIso` of createdAt/updatedAt in the item zone). It deliberately
  carries NO note half: the fact pair owns the note at done time
  (notes-carrier contract §7) — a duplicate note effect would risk a payload
  collision and a double Note fact.
- `conversionCreatePrependNeeded(uid)` — the discriminator, BOTH required:
  1. `addressOf` lands in the third (offline-create) branch: no refs-replay
     `replicaUuid` AND no importer-era `targetGlobalUuid` — i.e. the retire's
     target has NO drained replica row.
  2. `!(await sessionLane().outbox.hasCreateRecord(uid))` — the journal holds
     NO create for the uid in ANY state (see hasCreateRecord below).
  `mintedUids` is explicitly NOT the discriminator (per-call, always empty
  for done/cancel ops). Prepending only when no create exists at all keeps
  the outbox's `effect_already_settled` guard unreachable from this path
  (guard semantics preserved). Rationale per state: pending → the same-batch
  topo resolves the retire; applied → the server mapping exists and
  find_by_ref answers the retire on the wire; rejected/discarded → the
  settled dead letter is the truth of record (prepending would retry or
  resurrect it).
- `pushConversionCreate(uid)` — `itemOf(uid)` then `createEffectFor`;
  degrade-not-fabricate (no row → no effect).
- Wire-in points: `done` (when `result.item && !result.alreadyDone`) and
  `cancel` on a plain item — both BEFORE `pushFactPair()` +
  `pushRetireEffect()`, so the conversion wire shape becomes
  `[create?, pair, retarget?, retire]`: pair leads retire (the conversion
  ordering contract, task.yaml:153–156 / event.yaml:395–398) and create
  precedes retire on the wire (the create carries the item's own stamp,
  which sorts before the retire's conversion-moment stamp in the flush's
  topo tie-break).

### `hasCreateRecord` (`packages/appkit/src/session/outbox.ts`)

Scans EVERY journal entry (`listOutboxEntries()` — states `pending` / `sent`
/ `applied` / `rejected` / `discarded`) and returns true on the FIRST record
with `op === 'create' && record.internal_uuid === internalUuid` — an EXACT
uuid match: fact creates carry suffixed uuids (`<uid>::<day>`, `<uid>::note`)
so they never collide with the bare entity uid.

### Enqueue-failure surfacing (`packages/web/src/lib/sync-engine.ts`)

The translate+enqueue block is wrapped in try/catch: on failure it logs
`[write-lane] translate/enqueue failed: op=<op> mintedUids=[...]` plus the
error to the console (the device-visible diagnostic surface — the 12-30
create-lag family had no client-side trace), then RETHROWS: behavior
preserved, the mutation hooks' onError still routes the rejection to the
toast lane.

## The reconcile, per test

All six fixtures model an item that exists only in the TADA replica
(`makeItem` + `freshReplica({items:[item]})`, no journal create, no drained
replica row) → `conversionCreatePrependNeeded` legitimately returns true →
every expected effects array gains a leading `entity-create`. In each test
the original invariants were preserved verbatim (only indices shifted);
nothing was weakened.

1. **:361 'done: Event fact pair FIRST … + RETIRE LAST'** →
   `['entity-create', 'fact-pair', 'entity-retire']`; kept every pair/retire
   payload assertion; added create assertions (op=create, type=Task,
   internal_uuid=item.uid, payload.source_id=item.uid,
   client_created_at/client_updated_at strings). Tie-break comment extended:
   the unstamped facts still lead the wire ('' keys); the create now also
   carries a stamp — the item's own — and precedes the stamped retire.
2. **:434 'cancel on a plain item'** → same 3-effect shape + create
   op/identity assertions; the cancelled-pair metadata (status 'cancelled')
   and retire assertions kept (indices 1/2).
3. **:528 'the done batch … on the WIRE'** — actual wire order READ FROM A
   RUN (not assumed): `['Event:create', 'Note:create', 'Task:create',
   'Task:retire']`. Title updated accordingly. Invariants kept and
   strengthened: facts lead the retire (unstamped), create precedes retire,
   records[2] asserted as the create (op/uuid/stamp) and records[3] as the
   retire (uuid/stamp).
4. **:1007 'done with a non-blank live head'** →
   `['entity-create', 'fact-pair', 'fact-op', 'entity-retire']`; the
   retarget's effect kind verified from the code (`buildRetargetEffect`
   returns `kind: 'fact-op'` — a fact-lane record); every retarget field
   assertion kept (type Relation, op retarget, the
   `<uid>::<day>::note::retarget` uuid, payload source/from_target/to_target).
5. **:1037 'done with a blank head'** →
   `['entity-create', 'fact-pair', 'entity-retire']`; P2 kept — the pair
   still carries Event + Note ('snapshot notes'), the no-Relation-record
   invariant kept.
6. **:1064 'the conversion batch on the WIRE'** — journal assertion gained
   the prepended create entry between the note mint and the Event (read
   from the actual failure output), wire assertion updated to the ACTUAL
   run order: `['Task:amend', 'Event:create', 'Note:create',
   'Relation:retarget', 'Task:create', 'Task:retire']`. Mechanics (for the
   record): unstamped records sort first by internal_uuid (amend `uid` <
   Event `uid::<day>` < note `uid::note`), the retarget is dependency-held
   on its `source` (the mint) and `to_target` (the Event), and the stamped
   records sort by client_created_at — the create's item stamp
   (2026-10-13) precedes the retire's conversion-moment stamp. Mint
   precedes retarget ✓, retire LAST ✓, create precedes retire ✓.

## Flake verdicts (Task 2)

- **`sw-done-action.test.ts` M5** ("a built dist/sw.js ends with a hash
  matching sha256(dist/precache-manifest.json)") — **NOT a load flake;
  environment-conditional.** It fails in isolation too when
  `packages/web/dist/` is absent, and this fresh worktree had NO dist at all
  (build artifacts are gitignored; the main checkout's dist doesn't carry
  over). The test has NO ensure-built step — it reads `dist/sw.js` +
  `dist/precache-manifest.json` directly, and its own failure message
  instructs `npm run build -w @tada/web first`. Resolution within this
  slice's pins: ran the build in the WORKTREE only (gitignored artifacts;
  no vite/sw code touched). Passes 2/2 in isolation post-build and in the
  final full chain. Finding for a future slice: any fresh clone/worktree
  fails this test until a build runs — if that matters for CI, an
  ensure-built precondition or a skip-when-absent guard is the fix (not
  done here; vite/sw code pinned this slice).
- **`float-suppression.test.tsx`** ("a stack modal retires the pill; closing
  the card returns it", 6s UI-timing) — **load flake.** Passes 2/2 in
  isolation on a quiet box; also passed in the final full chain. The
  kickoff failure coincided with the concurrent api-suite load noted in the
  kickoff spec.

## Full chain (Task 3)

`npm test` from the worktree root (core → adapters → appkit →
electron-shell-template → electron → web): **48 files, 606/606 passed, 0
failed** — green outright, no documented-flake caveat needed.

## Deviations from the spec

- None on Task 1: all six shapes exactly as specified; both WIRE orders
  verified empirically per the spec's "do NOT assume" instruction.
- Task 2, M5 branch: the spec's "if it persists in isolation, inspect the
  ensure-built/dist ordering in the WORKTREE only" path was taken; the
  inspection concluded "no build exists" and the worktree-scoped `npm run
  build -w @tada/web` resolved it (gitignored artifacts only — within
  pins; no vite/sw modification).
- Concurrent-work note (FYI, no action taken): an e2e lane worked in this
  worktree concurrently — mid-session (~01:52) `scratch/e2e/drain-notes-carrier-e2e.py`
  acquired a 301-insertion uncommitted modification (not this session's),
  and at 01:55 that lane committed its own scratch work ON THIS BRANCH as
  `4582897` (report-e2e.md + the .py), directly beneath this session's
  commit. Left untouched per the explicit-paths discipline. Consequence for
  the parent: the push range `1aa3311..feat/done-window-prepend` now
  contains TWO commits — the foreign `4582897` (scratch-only, another
  lane's deliberate work; never pushed by this session) and this session's
  `54671d1` (test reconcile + this report). The api-half lane
  (`feat/drain-defer-unmapped`, in the memogarden-api worktree) is also
  registered in parallel and its `2e867fc` is what the e2e scenarios ran
  against.

## Pins honored

No src changes (implementation commit untouched: `git diff 1aa3311` shows
only the test file + this report + the foreign scratch modification). No
push (parent pushes after review). No deploy. Main checkout read-only (only
read for dist/gitignore comparison). No deletions. Shell discipline: no
kills needed (nothing to kill); piped runs checked via PIPESTATUS; build +
commits explicit-path only.
