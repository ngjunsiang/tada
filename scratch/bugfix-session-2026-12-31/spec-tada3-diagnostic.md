# Slice spec — tada#3 (diagnostic only): main-thread contention profile + proposal

Governing docs: kickoff spec (5f27deb) §Scope item 4; tada#3
(`gh issue view 3 --repo ngjunsiang/tada`) — note its suspect map still
lists #2 as open, stale since 12-30.

Deliverable: **a profile + proposal, NOT a fix** (unless the #10 work
already closes the not_found half — the #10 defer/prepend family is the
suspected shared root; check whether tada#3's not_found half is plausibly
the same unflushed-window family and say so in the report).

Named suspect commit set (the perf regression window):
470a7fd, b569cc3, 8b19de2, 20cb496, 5bbfd4b, 62512b7.

Worktree: `/home/kureshii/ngjunsiang/tada-wt-bugfix-core` (main checkout
READ-ONLY). This slice may run the built webapp (build:webapp / web:dev)
and measure; NO production services are touched.

## Method (open — pick what produces signal, document what you chose)

Candidates, cheapest first:
1. **Source-level analysis** of the six commits: what runs on the main
   thread per interaction now vs before (new observers, sync work on hot
   paths, unbatched DOM/store writes, sync-store read amplification).
2. **Micro-benchmarks** of the suspected hot paths in vitest/node
   (replica reads, snapshot rebuilds, fact projection) — before/after the
   suspect set via git stash/checkout of individual commits IN THE
   WORKTREE ONLY (never the main checkout).
3. **A built-bundle trace** if (1)+(2) do not isolate: build:webapp, load
   in headless Chromium (Playwright is available on this box), trace a
   representative interaction (capture + done + timeline scroll), read the
   long tasks.

## Deliverable

`/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/bugfix-session-2026-12-31/report-tada3-perf.md`
— the profile (what the measurements say, with numbers), the contention
attribution (which commits / which paths), and a proposal (ranked, with
effort estimates per agent-time norms). Commit it (explicit path). Also
post a condensed version as a comment on tada#3 (gh issue comment — the
parent handles issue state).

## Pins

- NO fixes to src/ in this slice. NO push (parent). NO deletions. Main
  checkout READ-ONLY.
- Headless browsers only; never the operator's live sessions; if Playwright
  is used, own the browser lifecycle (launch/exit by explicit pid, /proc
  verification).
- Shell discipline (hooks ABSENT in subagents): kill/pkill in their OWN
  invocation; kill by explicit pid captured in a prior command; verify via
  `/proc/<pid>`; rm absolute literal paths only; PIPESTATUS for piped
  runs; never read a piped run's success off the pipe.
