# Slice spec — tada#10 tada half: done-window prepend + instrumentation

Session: tada bugfix session 2026-12-31 (parent = orchestrating session; this
file is committed to tada main as the durable spec — H1 spec-stands-alone).

Governing docs (read these first; every task point traces to one of them):

- Kickoff spec (committed 5f27deb):
  `/home/kureshii/ngjunsiang/tada/scratch/bugfix-kickoff-2026-12-31.md`
- tada#10 (timeline + root causes):
  `gh issue view 10 --repo ngjunsiang/tada`
- Notes-carrier contract (governs the notes half at done time):
  `/home/kureshii/ngjunsiang/tada/scratch/specs/notes-carrier-contract.md`
  (§6/§7)

## Worktree + branch

- Worktree: `/home/kureshii/ngjunsiang/tada-wt-bugfix-core`
  (branch `feat/done-window-prepend`, base 5f27deb = tada main).
- ALL code edits in this worktree. The main checkout `~/ngjunsiang/tada` is
  READ-ONLY for this slice (the parent commits session records there).
- Commit on the branch with EXPLICIT paths only, never `add -A`. NO push
  (parent pushes after review).
- First setup step: `npm ci` in the worktree ROOT (real dir; never symlink
  node_modules; NEVER npm ci in the main checkout).

## Task

### 1. #10 tada half: prepend the create into the done/cancel conversion batch

Sites (session-lane.ts): `addressOf` (:283 — its third branch comment carries
the false premise), done branch (:385-389), plain-cancel branch (:397-401),
`pushEntityEffect` (:299-325, the minted branch :306-316 is the create
builder to reuse), `pushRetireEffect` (:336-346), `pushFactPair` (:356-383).

Semantic invariant to implement — **a done/cancel conversion must never emit
a retire whose target would drain unmapped**:

- Prepend the entity create effect when BOTH:
  1. The retire's target has no drained replica row (`addressOf` third
     branch — no replicaUuid with a drained row; use whatever the code's
     actual detection comes to, but the semantic is: no byRef hit, no
     importer-era global-uuid row).
  2. The outbox journal holds NO create effect for that internal uuid in ANY
     state (pending / applied / rejected / discarded):
     - pending → topo resolves (same-batch or earlier-seq) — no prepend.
     - applied → the server mapping exists; the retire resolves via
       find_by_ref on the wire — no prepend.
     - rejected/discarded → the dead letter is the truth of record;
       prepending would retry or resurrect a settled change. No prepend.
     (Rule: prepend ONLY when the journal holds no create for the uid at
     all. This also keeps the outbox guard `effect_already_settled`
     (outbox.ts:630) impossible to trip from this path — guard semantics
     preserved, tada#10 fix candidate (d) NOT in scope.)
- mintedUids is NOT the discriminator (it is per-call and empty for
  done/cancel ops) — the journal check is.
- If prepend fires: push the create EXACTLY as pushEntityEffect's minted
  branch builds it (taskPayload/recurrencePayload + relations + the item's
  client timestamps) but WITHOUT the `noteEffectsFor` call — the fact pair
  owns the note half at done time (contract §7); a duplicate note effect
  risks payload collision and a double Note fact.
- Effects order: create first, then pair, then retarget (if a live head),
  then retire. Constraints: pair leads retire (conversion ordering contract,
  task.yaml:153-156 / event.yaml:395-398); create precedes retire on the
  wire (the create carries the item's own client timestamps; the retire
  carries the conversion-moment stamp which sorts last — the tie-break
  comment at session-lane.ts:331-335). Do not break the documented flush
  topo tie-break.
- Cancel conversions (op === 'cancel', plain item): identical treatment.
- Unchanged: the `alreadyDone` guard (`if (result.item && !result.alreadyDone)`),
  the template-cancel stamp path (pushEntityEffect already handles minted
  uids there), templates never retire.

### 2. Journal query (appkit)

The detection needs "does the journal hold any create effect carrying
internal_uuid == uid (any state)". Prefer an existing storage/outbox query;
if none exists, add the minimal appkit addition (e.g. a scan helper on the
outbox or storage). Keep the appkit surface minimal; unit-test the helper in
appkit. session-lane reads it via `sessionLane().outbox`.

### 3. Instrumentation: surface enqueue-side failures

In `runWebappLaneMutation` (sync-engine.ts :284-307): wrap the
translate+enqueue sequence in try/catch. On failure: `console.error` naming
op + mintedUids + the error; rethrow (behavior preserved). If the webapp has
an existing client-visible diagnostic surface (debug log/ring buffer), route
there too. MINIMAL — no UI redesign, no toast system. Purpose: the next
occurrence of the 12-30 create-lag family (create missing from the journal
at capture, appearing ~28s later — tada#10 timeline) names the item + op +
error instead of being device-journal-only.

### 4. Tests (TDD order)

1. First write a FAILING test reproducing the #10 wire shape: done on a
   locally-created-never-drained item with an empty journal → today's
   effects are `[pair, retire]` with unmapped addressing; assert the effects
   array and each effect's addressing. This failing test pins the bug.
2. Then the fix; the same test then asserts `[create, pair, retire]` with
   the create bare (no note effect), pair leading retire, retire addressed
   by clientRef=uid.
3. Matrix (web package, session-lane translation tests — find the existing
   test file and follow its patterns):
   - journal PENDING create → no prepend ([pair, retire]).
   - journal APPLIED create → no prepend.
   - journal REJECTED/DISCARDED create → no prepend (dead letter respected).
   - cancel conversion: no-create → prepend; pending → no prepend.
   - Existing session-lane tests stay green.
4. appkit: helper tests; existing guard tests (outbox.ts:630) unchanged.

Gate: full `npm test` (all 6 packages) green from the worktree root. Iterate
per-package (`npm run test -w @tada/web`, `-w @memogarden/appkit`) while
working; full chain before declaring done.

### 5. Report

Write
`/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/bugfix-session-2026-12-31/report-tada-half.md`
(create the dir): what changed (files+lines), the detection rule as
implemented, the journal-query design chosen, test matrix + counts, any
deviation from this spec (scope drift gets ratify-by-diff, never silent
acceptance). Commit code + report in the worktree with explicit paths.

## Pins (subagent hooks are ABSENT in ZCode — these rules bind)

- Shell: kill/pkill in their OWN invocation; kill by explicit pid captured
  in a prior command; verify kills via `/proc/<pid>` (never pgrep liveness).
  rm: absolute literal paths, worktree-scoped only. Piped commands: check
  PIPESTATUS, never read success off a pipe.
- Never: push, deploy (package:app), restart memogarden.service, edit the
  main tada checkout (fully read-only — the report also lives in the
  worktree), touch `~/memogarden/**` (different lane, concurrent api#117
  hazard), delete files, `rm -rf` anything, disable tests instead of fixing
  them.
- npm ci only in the worktree root; concurrent `npm test` runs from other
  worktrees may exist — read-only coexistence is fine.
