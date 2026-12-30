# tada#10 E2E slice report — capture→done one-window over real HTTP

Ran 2026-12-31 01:52 SGT. Spec:
`tada/scratch/bugfix-session-2026-12-31/spec-e2e.md`; recipe + traps:
`scratch/e2e/README.md`. Script:
`scratch/e2e/drain-notes-carrier-e2e.py` (extended in this worktree,
uncommitted — the parent commits both files after review).

## Environment

| pin | value |
|---|---|
| code under test | api worktree `/home/kureshii/memogarden/memogarden-api-wt-drain-defer`, branch `feat/drain-defer-unmapped` @ `2e867fc` (the defer commit), clean tree |
| interpreter | primary venv `~/memogarden/memogarden-api/.venv` (gunicorn 21.2.0, python 3.14), worktree code via `--chdir` + `PYTHONPATH` |
| instance | scratch run-verb gunicorn, 127.0.0.1:7463, workers=1 (in-memory #35 ledger sound), gthread |
| scratch dir | `/home/kureshii/ngjunsiang/scratch-e2e-20261231T014956/` (disk, not tmpfs; fresh — data files removed once pre-run when the jwt secret was aligned with the script constant, then re-booted) |
| instance_id | scratch `10b73bb5-e2c3-4f0e-b5a7-244dc81736a5` vs prod `d9c30013-7cf7-4697-9d8a-7467b5e6f9bd` (prod read via read-only GET `/-/health` on 8600; the script pins the comparison live, not a recorded value) |
| pids | master 1352511, worker 1352513 — killed by explicit pid after the run, `/proc`-verified gone, port 7463 closed |

## Result

**72 PASS / 0 FAIL, exit 0** (`run1.out` in the scratch dir):
isolation gates 5 + the committed script's checks **34/34** (bootstrap 1 +
enrollment 3 + tada#7 lifecycle 30 — unchanged, byte-identical) + new
tada#10 scenarios 33.

Isolation gate evidence: error log names
`.../scratch-e2e-20261231T014956/data/core.db` ("Core database:" startup
line), scratch `soil.db` existed pre-write, instance_ids differ.

## Scenario verdicts — observed vs expected

| # | scenario | record | expected | observed |
|---|---|---|---|---|
| 0 | isolation gates | — | scratch instance, pre-write | PASS ×5 |
| 1 | happy path, ONE batch `[create,pair,retire]` | create | mapped | mapped |
| 1 | | Event half | mapped | mapped |
| 1 | | Note half | deferred one batch (README trap) | deferred, `relation target not yet drained: e2e-window-1` |
| 1 | | retire | RESOLVES same batch (in-batch overlay) | mapped, global_uuid == the create's mint |
| 1 | end state | — | Task superseded, Event fact applied, no terminal rejects | all PASS |
| 1 | one re-flush `[pair]` | Event / Note | duplicate / applied | duplicate / mapped (retired-target fallback; edge → retired task, no twin minted) |
| 2 | legacy incident wire `[pair,retire]`, no create | Event half | applied (incident-pinned) | mapped |
| 2 | | Note half | logged as observed, non-terminal | **deferred** (same reason shape) |
| 2 | | retire | DEFERRED, reason starts `relation target not yet drained: ` | deferred, `relation target not yet drained: e2e-legacy-1` — NOT a terminal reject (api half of the fix confirmed) |
| 2 | end state | — | nothing minted | 0 Notes, 0 Tasks |
| 3 | heal: `[create]` lands, then SAME pair+retire replayed | create | mapped | mapped |
| 3 | | Event / Note | duplicate / applied-or-duplicate | duplicate / mapped |
| 3 | | retire | resolves as supersede | mapped onto the healing create's uuid |
| 3 | end state | — | Event present, Task retired, no dead letter | all PASS |
| 4 | ledger threshold, `[pair,retire]`, no create EVER | retire ×10 flushes | defer → terminal reject past threshold | deferred ×9 → **rejected** at flush #10: `relation target never drained after repeated flushes: e2e-ghost-1` → deferred again at #11 (ledger reset) |
| 4 | end state | — | ghost never minted | 0 Tasks; error log shows `drain defer k/10` k=1..9 then WARNING `terminal reject after 10 flushes` |

Threshold = 10, read live from `settings.drain_defer_reject_threshold`
(what drain.py's ledger block itself reads; config default).

## Drain response byte counts (wire bodies)

| batch | bytes |
|---|---|
| w1 `[create,pair,retire]` | 514 B |
| w1 pair re-flush | 317 B |
| **l1 incident batch `[pair,retire]`** | **406 B** (3 records: 1 mapped + 2 deferred, two reason strings) |
| l1 heal `[create]` | 148 B |
| l1 pair+retire journal replay | 426 B |
| g1 ghost batch (flush 1) | 401 B |
| g1 retire re-flushes 2–9 (deferred) | 142 B each |
| g1 retire re-flush 10 (terminal reject) | 164 B |
| g1 retire re-flush 11 (reset, deferred) | 143 B |

Incident comparison: the live 12-30 drain was 488 B for 2 records / one
reason (their pair carried no note half). Our 3-record incident shape is
406 B — consistent directionally (extra small record, extra reason
string, json compactness differs per titles). Byte counts are recorded
signals, not assertions.

## Deviations / notes

1. **Implementation-report doc absent**: the spec's governing link
   `memogarden-api-wt-drain-defer/docs/implementation-report-tada10-drain-defer.md`
   does not exist (the worktree has no `docs/`). Defer semantics were
   read from `api/handlers/drain.py` @ `2e867fc` directly (ledger block
   ~:286-427, `_address_is_held` carve-out ~:1612, miss sites ~:2053/:2099).
2. **Threshold flush count**: "re-flush threshold+1 times" implemented
   as threshold+1 TOTAL flushes (initial batch + re-flushes). Conversion
   lands exactly at flush #threshold (`count >= threshold`, first flush
   counts 1); flush #threshold+1 defers again — the in-memory entry is
   deleted on conversion and the count restarts. Asserted as the full
   observed sequence; the post-reject reset is code-pinned behavior,
   flagged here so the parent can drop that one expectation if unwanted.
3. **Pair halves** (scenario 2): observed `event=mapped note=deferred`,
   logged per spec without an exact-verdict pin (only non-terminality is
   asserted for the note half; the event half carries the incident's own
   "fact applied" observation).
4. **Gate placement**: the in-script isolation gates run BEFORE ANY
   write — inserted between the file's helper block and the bootstrap
   section (they gate the bootstrap user insert too). The tada#7
   lifecycle checks themselves are untouched; only the module docstring's
   port mention and the BASE/SCRATCH constants (now env-overridable
   `E2E_BASE`/`E2E_SCRATCH` with this run's values as defaults) changed.
5. **Positional result indexing**: the happy-path batch legitimately
   carries create and retire sharing ONE internal_uuid — the committed
   script's `results()` dict would collapse them. New sections use
   `drain_zipped_raw` (record↔result pairs in request order, + wire byte
   count); the tada#7 sections still use the dict.
6. Cosmetic: `InsecureKeyLengthWarning` for the 27-byte scratch JWT
   secret (script constant, scratch-only) — harmless, noting for
   completeness.

## Left uncommitted (parent commits after review)

- `scratch/e2e/drain-notes-carrier-e2e.py` (extended, in
  `tada-wt-bugfix-core` on `feat/done-window-prepend`)
- `scratch/bugfix-session-2026-12-31/report-e2e.md` (this file)

Run artifacts (script output, env.sh, logs, dbs) live in
`/home/kureshii/ngjunsiang/scratch-e2e-20261231T014956/` (on disk; the
instance is stopped). No api-worktree writes, no prod contact beyond the
read-only health GET, no pushes.
