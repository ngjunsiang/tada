# Slice spec — tada#10 api half: drain.py defer for unmapped own-target amend/retire

Session: tada bugfix session 2026-12-31. Committed to tada main as the
durable spec (H1 spec-stands-alone).

Governing docs (read first):

- Kickoff spec (committed 5f27deb):
  `/home/kureshii/ngjunsiang/tada/scratch/bugfix-kickoff-2026-12-31.md`
- tada#10 (timeline + root causes):
  `gh issue view 10 --repo ngjunsiang/tada`
- memogarden#35 defer ledger: the machinery this integrates into —
  `api/handlers/drain.py` ~:286-368 (defer accounting, `_DEFER_REASON_PREFIX`,
  `_defer_accounting`, payload-hash keying, threshold conversion). Read that
  block first.

## Worktree

- Worktree:
  `/home/kureshii/memogarden/memogarden-api-wt-drain-defer`
  (branch `feat/drain-defer-unmapped`, base 3a48508 = deployed main).
- api-ONLY change — no system/utils/client edits.
- Commit on the branch with EXPLICIT paths only, never `add -A`. NO push
  (parent pushes after review). NO merge (parent merges after tests + live
  check + review).

## Task

### 1. Find the verdict sites

Entity lane in `api/handlers/drain.py` (the file is ~98KB): the amend/retire
record resolution — grep for the reject reason carrying the false
assumption ("amend-before-create", "cannot happen in a correct SDK stream",
find_by_ref miss handling). Also determine whether an unmapped
target_global_uuid-addressed amend/retire is a separate site or the same
one. Read the response funnel (handle_drain → `_defer_accounting` is called
"across BOTH lanes") to confirm a deferred verdict from the entity lane
flows through accounting unchanged, and that the client can consume an
entity-lane deferred verdict (check the appkit drain client's record-status
handling as REFERENCE ONLY — the client is NOT modified by this slice).

### 2. The change

Unmapped own-target amend/retire → **deferred** verdict with reason
`"relation target not yet drained: <address>"` where `<address>` is the
clientRef or target_global_uuid used. Reuse `_DEFER_REASON_PREFIX` exactly —
the ledger's target recovery parses after it, so `_defer_accounting`, the
payload-hash keying (fold semantics), the consecutive-flush threshold, and
the terminal conversion all work with ZERO ledger-code changes.

- Creates never defer. Fact lane untouched.
- Defer ONLY on the completely-unmapped miss (no entity matches the address
  at all). An entity that exists but is not the record's to touch
  (exists-but-foreign) keeps today's verdict.
- Update the reject-site comment that carries the false assumption
  ("amend-before-create cannot happen in a correct SDK stream") to document
  the new defer semantics.
- If you find the entity lane needs plumbing beyond emitting the deferred
  status (e.g. the response funnel hard-codes statuses), implement the
  minimal plumbing and FLAG it in the report as a spec deviation
  (ratify-by-diff, never silent).

### 3. Tests (pytest; api repo conventions)

Find the existing drain tests (grep tests/ for the drain handler + the #35
defer tests for the threshold-control pattern).

- unmapped clientRef amend → deferred (+ reason carries the prefix + the
  address).
- unmapped clientRef retire → deferred.
- unmapped target_global_uuid amend/retire → deferred (if that site exists).
- heal path: batch1 retire(unmapped) → deferred; batch2 create (internal
  uuid matching the retire's ref) drains → mapping minted; batch3 re-flush
  the SAME retire record → resolves/supersedes, no terminal reject.
- ledger threshold: repeat the unmapped retire flush past the threshold →
  terminal rejected with reason
  "relation target never drained after repeated flushes: <target>" (control
  the threshold the way existing #35 tests do).
- no-op/already-superseded retire answers duplicate (idempotent) — existing
  tests keep this green.
- Full suite green: `./run_tests.sh` from the worktree (worktree mode: uses
  the primary checkout's venv with the worktree first on PYTHONPATH — no
  poetry install needed since no new deps; if a conftest
  ModuleNotFoundError hits, `poetry install` in the worktree, the documented
  gotcha).

### 4. Report

`docs/implementation-report-tada10-drain-defer.md` in the worktree (api repo
convention — implementation reports live in docs/, e.g. api#114's). What
changed (sites+lines), verdict table (before/after per address form), test
matrix + counts, deviations.

## Pins

- NO restart of `memogarden.service` (operator-gated — the parent asks the
  operator). NO merge to main. NO push.
- Edit ONLY within the drain-defer worktree. Do NOT touch: the api main
  checkout, the provider-retire worktree
  (`~/memogarden/memogarden-api-wt-provider-retire` — concurrent lane, awt
  claimed), or any other repo.
- Read-only prod pre-flights only if needed:
  `sqlite3 "file:$HOME/.local/share/memogarden/core.db?mode=ro"`.
  Never write to `get_db_path()` without `MEMOGARDEN_DATA_DIR` set.
- Shell discipline (hooks are ABSENT in subagents): kill/pkill in their OWN
  invocation; kill by explicit pid captured in a prior command; verify kills
  via `/proc/<pid>` (never pgrep liveness). rm: absolute literal paths only,
  and no deletions at all in this slice. Piped commands: check PIPESTATUS.
- House API conventions: raw SQL only, no ORM, no new dependencies,
  UTC via `utils.isodatetime` (from memogarden-utils).
