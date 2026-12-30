# Slice spec — tada#10 tada half RESUME: reconcile 6 legacy conversion tests + flake triage

Context: the original implementer hit the 5-hour usage limit mid-task. Its
implementation is COMMITTED on `feat/done-window-prepend` (1aa3311) and the
NEW prepend matrix is green (7/7, including appkit's hasCreateRecord tests).
What remains: test reconciliation and flake triage. **THE CODE IS DONE — do
not change src/ files.** If you believe a code change is required, STOP and
report instead.

Worktree: `/home/kureshii/ngjunsiang/tada-wt-bugfix-core` (branch
`feat/done-window-prepend`, node_modules installed). The main checkout is
READ-ONLY. Explicit-path commits; NO push (parent pushes after review).

## Full-chain state (observed 01:14, log /tmp/tada-full-chain.log)

- `test/write-lane.test.ts`: 6 failed — ALL in legacy conversion tests
  whose fixtures are the UNFLUSHED-WINDOW shape (`makeItem` +
  `freshReplica({items:[item]})`, no journal create, no drained replica
  row): the prepend legitimately fires there, so their expected effects
  arrays gain a leading `entity-create`.
- `test/sw-done-action.test.ts`: 1 failed — "a built dist/sw.js ends with a
  hash matching sha256(dist/precache-manifest.json)" (M5). Build-artifact
  test; no session-lane involvement. Likely a worktree ensure-built
  ordering artifact or load (the api suite ran concurrently).
- `test/float-suppression.test.tsx`: 1 failed — "a stack modal retires the
  pill; closing the card returns it" (6s UI-timing test). No session-lane
  involvement. Likely load flake.
- Everything else green (598 passed).

## Task 1 — reconcile the 6 legacy tests (packages/web/test/write-lane.test.ts)

For EACH: the fixture models an unflushed-window item → the prepend fires →
update the expected shape. PRESERVE each test's intent (the conversion
ordering contract: pair leads retire; Event/Note payload shapes; retire
LAST; the wire-order invariants). The new shapes:

1. `:361` 'done: Event fact pair FIRST + RETIRE LAST' →
   `['entity-create', 'fact-pair', 'entity-retire']`; keep every
   pair/retire payload assertion; add create assertions (op=create,
   type=Task, internal_uuid=item.uid, payload.source_id=item.uid,
   client_created_at/client_updated_at strings). Adjust the tie-break
   comment: the unstamped facts still lead the wire; the create now also
   carries a stamp and precedes the stamped retire.
2. `:434` 'cancel on a plain item' → same 3-effect shape; keep the
   cancelled pair + retire assertions.
3. `:528` 'the done batch drains fact-first on the WIRE: [Event, Note,
   retire] per done' → the wire order now includes the create. Do NOT
   assume its position: run the test, read the actual wire order, and
   assert what the code does — the invariants to keep are facts-lead-the-
   retire and create-precedes-retire. Update the test title's shape list
   to match.
4. `:1007` 'done with a non-blank live head: Event half ONLY + retarget +
   retire' → `['entity-create', 'fact-pair'(Event-only), <retarget
   effect>, 'entity-retire']` — verify the retarget's effect kind from the
   code (buildRetargetEffect) and keep the old retarget field assertions.
5. `:1037` 'done with a blank head' → same but the pair carries no Note
   half; keep the P2 assertions.
6. `:1064` 'the conversion batch on the WIRE: the pending note mint
   precedes its retarget; the retire stays LAST' → update the wire order
   to include the create (before the retire); keep the
   mint-precedes-retarget and retire-last invariants.

Rules: assert what the code DOES after confirming the invariant holds —
never weaken an invariant to make a test pass. If any fixture reveals the
prepend firing where it should NOT (e.g. a drained-row fixture — none are
known, but check while editing), STOP and report: that would be a
detection bug, not a test problem.

## Task 2 — the 2 non-conversion failures

Re-run each in isolation on a quiet box (no concurrent suites), using the
package's own test script invocation:

- `test/sw-done-action.test.ts`
- `test/float-suppression.test.tsx`

- Pass in isolation twice → classify as load flakes; note in the report;
  move on. (M5 sw-hash: if it persists in isolation, inspect the
  ensure-built/dist ordering in the WORKTREE only — do NOT modify
  vite/sw code in this slice; report findings.)
- float-suppression persists → capture the failure detail, diagnose the
  timing, do NOT fix UI code here — report.

## Task 3 — full chain green

`npm test` from the worktree root must be green (green modulo documented
flakes that pass in isolation). Commit the test updates (explicit path)
with a message noting the reconcile.

## Report

CREATE
`/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/bugfix-session-2026-12-31/report-tada-half.md`
(the original implementer died before writing it): what implementation
commit 1aa3311 contains (summarize from the diff: the prepend design,
hasCreateRecord scan semantics incl. the any-state + exact-uuid rules, the
instrumentation console.error+rethrow), the reconcile per test, flake
verdicts, deviations from either spec.

## Pins

- Do NOT change src/ files. Test files + report only.
- No push, no deploy, no main-checkout edits, no deletions, no
  `~/memogarden/**` access.
- Shell discipline (hooks ABSENT in subagents): kill/pkill in their OWN
  invocation; kill by explicit pid captured in a prior command; verify via
  `/proc/<pid>`; rm absolute literal paths only; PIPESTATUS for piped runs.
