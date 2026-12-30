# Slice spec — tada#8: desktop notes parity (after the appkit clearing-path switch)

Governing docs (read first, in this order):

- tada#8 (`gh issue view 8 --repo ngjunsiang/tada`) — the desktop
  non-durability report.
- **Notes-carrier contract (RATIFIED 2026-12-30, P2 AMENDED)**:
  `/home/kureshii/ngjunsiang/tada/scratch/specs/notes-carrier-contract.md`
  — the header (P2 amendment + P7 + the OWED follow-up) and pins
  P1–P7 are binding. The P2 amendment: clearing a note on an UNCOMPLETED
  task = **delete the note→task relation** (edge removal); NO empty
  successor is minted; the Note fact stays in soil history unlinked.
  Post-completion the note is part of the immutable Event record.
- Kickoff spec (5f27deb) §Scope item 3.
- The webapp's reference implementation: `packages/web/src/lib/session-lane.ts`
  (noteEffectsFor — the mint/supersede decider; pushFactPair + the
  retarget for the live-head conversion) and the fact-feeder
  (`translateSnapshotEntry` mints pairs).
- Server surface ALREADY live (api `38759f5`, drain fact relation ops) —
  NO api changes in this slice.

Worktree: `/home/kureshii/ngjunsiang/tada-wt-bugfix-core`, branch
`feat/done-window-prepend` (rides after the #10 + #9 commits). Main
checkout READ-ONLY. Explicit-path commits (reference tada#8); NO push.

## Part 1 — the appkit clearing-path switch (the OWED prerequisite)

The contract header names the debt: the appkit clearing path
(`store.ts`/`drain.ts`) still implements supersede + empty-successor.
Switch it to the P2-amended semantics: clearing mints NO empty successor —
it removes the note→task relation (the wire grammar the retarget uses:
delete-edge; the api fact lane already accepts relation ops).

- Find the clearing site(s): grep appkit for the empty-successor mint
  (the decider that pushes an empty v(N+1) when notes are cleared).
- Change the decider: head exists + notes cleared → emit the
  relation-removal op (NOT an empty successor). Everything else
  (mint v1, supersede vN → v(N+1) on text change) unchanged.
- Update/extend appkit unit tests: clearing → relation-removal op, no
  empty successor mint; supersede-on-change unchanged; mint-on-first
  unchanged.
- Check `scratch/e2e/drain-notes-carrier-e2e.py` for clearing expectations
  that assert the OLD empty-successor shape — update them per the
  amendment (flag in the report).

## Part 2 — desktop parity (tada#8 proper)

`packages/electron/src/mapping.ts` `itemToTaskPayload` (:101): mirror the
webapp's carrier — the note FIELD is app-side only, so:

- The desktop payload/notes read must resolve notes through the live-note
  head (the same decider the webapp uses — reference
  `packages/appkit/src/fact-feeder.ts` `translateSnapshotEntry` which
  already mints pairs; and the webapp's `notesHeadFor`/`withFactNotes`
  idioms). No note prose in task-entity payloads.
- The desktop write path (notes edits on desktop) must produce the same
  effects the webapp lane produces (mint/supersede/relation-removal per
  decider + the fact pair + retarget on done/cancel). If the desktop
  currently routes notes edits through a different lane (IPC →
  main-process store), find where and give it the same translation.
  Scope: make desktop notes DURABLE (drain to Note facts) — UI parity
  beyond durability is out of scope.

## Tests + gates

- appkit: decider tests updated (Part 1) + any desktop-lane tests.
- electron: mapping/bridge tests for the payload-notes read + the notes
  write path.
- Full `npm test` chain green from the worktree root.
- If the scratch E2E covers desktop shapes, extend; otherwise note the
  gap in the report (a desktop E2E is NOT required by this slice).

## Report

`/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/bugfix-session-2026-12-31/report-tada8.md`:
the clearing-path change (before/after semantics), the desktop changes,
test counts, deviations. Commit code + report (explicit paths).

## Pins

- NO api changes (server surface is live). NO push/deploy. Main checkout
  READ-ONLY. No deletions.
- The P2 amendment is RATIFIED operator semantics — do not re-litigate;
  if you find the amendment unimplementable as specified, STOP and report.
- Shell discipline (hooks ABSENT in subagents): kill/pkill in their OWN
  invocation; kill by explicit pid captured in a prior command; verify via
  `/proc/<pid>`; rm absolute literal paths only; PIPESTATUS for piped
  runs; never read a piped run's success off the pipe.
