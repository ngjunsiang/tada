# tada#3 diagnostic slice — post-F1-F4 residual main-thread contention profile

**Date:** 2026-12-31 · **Branch:** `scratch/tada3-perf-profile` (worktree
`/home/kureshii/ngjunsiang/tada-wt-bugfix-core`, off tada main `aa2547f`)
· **Spec:** `spec-tada3-diagnostic.md` (83eab08) · **Deliverable:** profile
+ proposal, no src changes.

## 0. Method chosen (spec §Method, cheapest-first)

**Source-level analysis + micro-benchmarks. The built-bundle trace (method 3)
was not run** — (1)+(2) isolated the residual mechanisms decisively
(attribution below is function-and-line precise, and the measurements put
numbers on each). A trace would re-derive the same attribution at much
higher cost.

- Source: the six suspect commits read in full (`470a7fd`, `b569cc3` +
  merge `8b19de2`, `20cb496`, `5bbfd4b` + merge `62512b7` — the two merges
  are content-identical to their fixes), then the **current** main state of
  every touched hot path, including the tada#3 fixes that already landed
  (below) and the tada#10 prepend (`0fa6fb6`).
- Benchmarks: `tada3-bench.test.ts` (committed beside this report) drives
  the REAL `snapshotsFromFacts` / `dayView` / `notesHeadFromRows` under the
  web package's vitest (jsdom), on this desktop box. Phone numbers use the
  12-27 sweep's established ×3-5 scaling convention (its 53ms desktop sweep
  ≈ 160-260ms phone).

### State of the issue at slice time (material)

The 12-27 diagnosis (issue comment 1) produced fix slices F1-F5, and
**F1-F4 merged + deployed 2026-12-28 (`a423085`, in this branch's
ancestry)**: F1 walk-scoped emit/invalidate coalescing (≤4 Hz), F2 push-pull
debounce (3 s trailing window), F3 atomic full-replace swap, F4 debounced
draft write. F5 (dayView memoization, SW cache pruning) is parked. The
issue stays open pending the operator's phone feel-confirmation. **This
slice is therefore the residual profile: what the six-commit regression
window still costs after F1-F4.** Tonight's #10 work (prepend `0fa6fb6` on
tada, drain-defer `882027a` on api — deployed 12-31) is assessed for the
not_found half in §3.

## 1. Suspect-commit attribution on current main

| Commit | Mechanism introduced | Post-F1-F4 status |
|---|---|---|
| `470a7fd` progressive per-chunk UI apply | Each durable chunk applies to the visible store mid-walk. Two costs: (a) emit/invalidate **per chunk** — **CLOSED by F1** (coalesced ≤4 Hz, guaranteed final flush); (b) each fact chunk **re-projects the ACCUMULATED fact set** (`projectAndApplyFacts`, session-lane.ts:1111-1178) — **RESIDUAL, dominant (R1)**. | (a) fixed · (b) open |
| `b569cc3`/`8b19de2` entity-change SSE | Every server write (global fan-out, own echoes included) triggered a pull — single-flight-only coalescing. **CLOSED by F2** (first event arms one trailing pull 3 s out; a storm cannot starve convergence). Residual: the per-pull probe fan-out itself (R3). | fixed (residual R3) |
| `20cb496` mobile pull triggers | Background-sync wakes + gated interval. Additive triggers, no per-interaction cost. Interval ticks are gated; `background-sync` pulls are ungated but rare. No residual. | no residual |
| `5bbfd4b`/`62512b7` per-type delta probes | Quiet tick = `(entityTypes+1)` = **3 sequential count-1 round-trips** (+1 health for the flip flag = 4 sequential RTTs per pull cycle) — correct (tada#2) but a latency/radio cost on mobile (R3). | open (minor) |

## 2. Measurements (desktop box; phone ≈ ×3-5)

Fixture: 279 items / 47 weekly templates / 18 mounted days (the 12-27
sweep's shape); fact journals of 1k-50k Event/Note rows newest-first,
chunk = 1000 rows (page 100 × `factPersistPages` 10 — the web lane's
actuals, session-lane.ts:75-82, replica.ts:167-172). Journal-size datum for
the operator's real store: the P2 chunking comment in replica.ts records
the fact journal as **~114 pages ≈ 11,400 rows** (desktop companion,
mid-December).

**B — full-walk per-chunk projection over ACCUMULATED facts (R1, the
residual dominant; `projectAndApplyFacts` per chunk, exactly as shipped):**

| journal | chunks | total projection+signatures | first chunk | last chunk |
|---|---|---|---|---|
| 1,000 | 1 | 203ms | 203ms | — |
| 5,000 | 5 | 2.47s | 181ms | 863ms |
| 10,000 | 10 | 9.95s | 147ms | 2.0s |
| 20,000 | 20 | 38.2s | 158ms | 4.2s |
| 50,000 | 50 | **371s (~6.2 min)** | 434ms | **13.3s** |

Growth is quadratic in journal size (4× per input doubling). The **last
chunk alone is one multi-second main-thread block** (13.3s at 50k on
desktop ⇒ ~40-65s phone). The zod re-parse of changed days is minor
(13-519ms totals). At the operator's ~11.4k journal: **~10s desktop /
30-50s phone of projection spread across one full walk, with ~2s desktop /
6-10s phone blocks per late chunk.**

**D — delta per-chunk projection (delta mode projects the WHOLE replica
journal per fact chunk, session-lane.ts:1119-1120):** one whole-journal
projection at 20k = **4.54s**; a 3-fact-chunk delta pays 3× ≈ **13.6s**,
10 chunks ≈ 45.4s (each chunk also does a full `replica.all()` IDB read).
At ~11.4k: ~1.5s desktop / 4.5-7.5s phone **per fact chunk** of any delta
that touches facts.

**A — the invalidation sweep (R2; 18 × dayView, post-F1 flush wave):**
**24.6ms** median per sweep on this box (1.4ms/day; the 12-27 sweep
measured 53ms on its fixture — same order) ⇒ ~75-130ms phone per flush
wave at up to 4 Hz for the walk's duration, plus one final wave per walk.
Still un-memoized (F5 parked). `invalidateReadQueries()` also invalidates
the **entire** QueryClient, not just tada's keys.

**C — notes-head scan** (`notesHeadFromRows` per item, 279×500 rows):
1.6-5.8ms — negligible; not a suspect.

## 3. The not_found half vs the #10 unflushed-window family (spec question)

**Verdict: partial family overlap — same genus, mechanically distinct
halves; the #10 work does NOT close all of tada#3(c).**

The 12-27 diagnosis named three (c) sub-mechanisms:

1. **Full-replace empty window** (memory cleared, then awaits IDB deletes
   before repopulating — edits resolving inside the window throw `no item
   matches`). Client read-side race. **CLOSED 12-28 by F3's atomic swap**
   (sync-store.ts:500-560) — a different mechanism from #10's, fixed three
   days before #10 was even observed (12-30). This was the most plausible
   cause of the operator's edit-time not_found.
2. **Delta `vanished` deletions landing under an open card.** **STILL
   OPEN**, and NOT addressed by #10's prepend/defer — those fix write-lane
   ordering; this is a pull-side deletion race. The remaining genuinely
   open piece of tada#3(c).
3. **Server-side twins → dead-target dead letters.** **Same root as #10's
   family** (reference-before-durable-state in the composer's unflushed
   window): tonight's client prepend (conversion whose target has no
   drained row and no journal create prepends `[create, pair, …, retire]`,
   `0fa6fb6`) + api drain-defer (a completely-unmapped own-target
   amend/retire **defers and heals** via the #35 ledger, terminal only at
   the threshold of 10 consecutive defers — `882027a`, deployed 12-31)
   close this class.

Doc note (no fix made in this slice): the dead-letter taxonomy comment in
session-lane.ts (~line 1567) still says only `relation target not yet
drained` defers — post-`882027a`, unmapped own-target entity amend/retire
defers too. Refresh it when a lane next touches that file.

## 4. Proposal (ranked; effort per agent-time norms)

**P1 — Incremental per-day fact projection (kills R1; biggest win).**
`projectAndApplyFacts` currently re-projects everything per chunk to keep
day snapshots monotone and cross-chunk Note links resolvable. Index the
journal by `metadata.day` (plus a pending-note map for notes whose target
event has not landed — the one cross-day linkage, rare), and per chunk
project **only the days the chunk touches**, reusing the existing
`appliedDaySignatures`; keep the walk-end full projection as the converged
check. Post-P1, a 10k full walk's projection drops from ~10s to ~10 ×
~200ms (touched-days only) and delta fact chunks from whole-journal to
their own days. Tuning rider: shrink the chunk (`factPersistPages` 10 → 4)
to bound per-chunk block size further — trivial. Effort: **1-2 sessions**
(cross-chunk note-arrival cases are pinned in tests — keep them green).

**P2 — Per-day dayView / occurrencesOnDay memoization (F5a; kills R2).**
Memoize per (day, store version) or per (template rule, day-window); one
`materializedStarts` full item-scan per template per day is the inner
multiplier. Benefits EVERY invalidation wave, not just walks. Effort:
**0.5-1 session**.

**P3 — Probe fan-out reduction (R3, mobile latency/radio).** Cheap first
step: parallelize `probeDelta`'s per-type count-1 queries (replica.ts
`for…await` → `Promise.all`) — 4 sequential RTTs → 2 per pull cycle.
Optionally scope `invalidateReadQueries()` to tada's query keys. Effort:
**0.25-0.5 session**.

**P4 — Walk-local entity buffer (R4 half).** `applyEntityChunk` reads
`replica.all()` per entity chunk (session-lane.ts:1072) and delta fact
chunks re-read the whole journal per chunk (line 1120); accumulate
walk-scoped in memory instead. Also note `finishFullWalk` rewrites the
entire store to IDB at walk end (sync-store.ts:572-575) — acceptable once
per walk, worth a look only if P1 lands. Effort: **0.25-0.5 session**.

**P5 — SW runtime-cache pruning (F5b).** `VERSION='v1'` never prunes;
every deploy's asset generation accumulates on the phone (the issue's
update-churn candidate), and every deploy also force-walks (build-stamp
gate) — i.e. pays R1 on next boot until P1 lands. Effort: **0.25-0.5
session**.

**P6 — Doc refresh** (§3 taxonomy comment) — ride along any lane.

**Testable prediction for the operator's phone confirmation:** after
F1-F4, quiet ticks are cheap (no walk, no apply, no render storm) — the
residual lag should confine itself to **sync-heavy windows**: deploy-day
boots (force walk), cold starts, fact-touching deltas, and safety-valve
full walks, where R1's multi-second per-chunk long tasks run. If the phone
still lags specifically during those, P1 is the slice that removes it.

## 5. Reproducing

`scratch/bugfix-session-2026-12-31/tada3-bench.test.ts` (committed beside
this report; ran from `packages/web/test/` uncommitted so the web
package's vitest loads session-lane's import graph; copy it back there to
re-run). No src/ changes were made; the main checkout was not touched; no
headless browser was launched; this commit is the slice's only artifact —
the parent handles push and issue state.
