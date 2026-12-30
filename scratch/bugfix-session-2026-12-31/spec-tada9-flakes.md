# Slice spec — tada#9: the two named test flakes

Governing docs: kickoff spec (committed 5f27deb) §Scope item 2; tada#9
(`gh issue view 9 --repo ngjunsiang/tada`).

Worktree: `/home/kureshii/ngjunsiang/tada-wt-bugfix-core`, branch
`feat/done-window-prepend` (base includes the #10 tada-half commits — #9's
fixes are orthogonal: appkit + web test files). Main checkout READ-ONLY.
Explicit-path commits (messages reference tada#9); NO push (parent).

## Fix 1 — packages/appkit/test/drain.test.ts (~:675)
'periodic trigger drains on interval; registration overlap-guarded;
stopPeriodic stops'

Flake mechanism: real-timer race — `stopPeriodic()` while a periodic run is
IN FLIGHT; the in-flight run's completion callback lands after the
quiescence snapshot (postsAtStop/completionsAtStop) was taken → the
'no drains after stopPeriodic' assertion flaks under load.

Fix (settle wait, NOT fake timers — this is node:test, not vitest): before
reading postsAtStop/completionsAtStop, wait for the in-flight run to
settle — e.g. poll until `h.state.drainPostCount` stops changing for ~2
interval periods, or await the in-flight run if the client exposes a
handle. KEEP the assertion strength: after quiescence, a fresh putEntity
(p-3) + wait must still show zero drains.

## Fix 2 — packages/web/test/electron-bridge.test.ts
The PlatformPanel block — text asserted before paint (render settle).

Fix: await the render settle before the text assertion, using the pattern
the file's sibling tests already use (read the file; if the harness has a
wait/flush helper, use it). Keep assertion strength unchanged.

## Gate

- Each fixed test: 20 consecutive runs green via the owning package's test
  script (`npm run test -w @memogarden/appkit` /
  `npm run test -w @tada/web`).
- Full `npm test` chain from the worktree root ×3, all green.

## Report

`/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/bugfix-session-2026-12-31/report-tada9.md`:
root cause per flake, the fix, the run counts, deviations. Commit test
fixes + report (explicit paths).

## Pins

- Test files only. A src change is OUT OF SCOPE unless the settle genuinely
  requires a tiny client hook — if so, flag it in the report as a
  deviation (ratify-by-diff); never silently.
- No push, no deploy, no main-checkout edits, no deletions, no
  `~/memogarden/**` access.
- Shell discipline (hooks ABSENT in subagents): kill/pkill in their OWN
  invocation; kill by explicit pid captured in a prior command; verify via
  `/proc/<pid>`; rm absolute literal paths only; PIPESTATUS for piped runs;
  never read a piped run's success off the pipe.
