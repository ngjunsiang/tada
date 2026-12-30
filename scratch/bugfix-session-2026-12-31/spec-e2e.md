# Slice spec — tada#10 E2E: the capture→done one-window repro over real HTTP

Session: tada bugfix session 2026-12-31. Committed to tada main as the
durable spec (H1 spec-stands-alone).

Governing docs (read first):

- Kickoff spec (committed 5f27deb):
  `/home/kureshii/ngjunsiang/tada/scratch/bugfix-kickoff-2026-12-31.md`
  (§Scope item 1, the "verify" bullet)
- tada#10: `gh issue view 10 --repo ngjunsiang/tada`
- **E2E recipe + expectation traps**:
  `/home/kureshii/ngjunsiang/tada/scratch/e2e/README.md` (committed ac08d0f)
  — READ FIRST. Adapt the paths; NEVER run against the prod config or data
  dirs. The traps list is binding (same-batch note defers one batch; read v1
  while live; payload.relations resolve before payload.supersedes; verify
  kills through /proc).
- Defer semantics as implemented:
  `/home/kureshii/memogarden/memogarden-api-wt-drain-defer/docs/implementation-report-tada10-drain-defer.md`

## Where

- Edit:
  `/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/e2e/drain-notes-carrier-e2e.py`
  — EXTEND the existing script (follow its scenario/check pattern; the
  tada#7 lifecycle section stays untouched).
- Boot the scratch instance FROM the api worktree
  `/home/kureshii/memogarden/memogarden-api-wt-drain-defer` (branch
  `feat/drain-defer-unmapped` — the code under test), primary venv binaries,
  per the README recipe. The api worktree is READ-ONLY for this slice —
  do NOT commit there (the parent owns that worktree's commits).
- Commit the e2e edit + report in the tada worktree on
  `feat/done-window-prepend` (explicit path; scratch/ only). NO push.

## Scenarios (a new section in the script; every check self-verifying like
the existing ones)

0. **Isolation gates before any write** (README recipe): `/-/health`
   reports an instance_id different from prod's, the error log names the
   scratch `core.db`, the scratch `soil.db` exists.
1. **Happy path — the healed wire shape**: ONE batch
   `[create(uid), pair(uid, day), retire(uid)]` → create applied; the pair
   MAY defer one batch (the fact pass cannot see in-batch entity mints —
   README trap); the retire RESOLVES in the same batch (the entity lane's
   in-batch overlay). One re-flush → pair applied. End state: Event fact
   applied, Note fact applied (when the pair carries a note half), Task
   superseded. NO terminal rejects, NO dead letters.
2. **Legacy buggy shape — the 12-30 incident wire**: batch
   `[pair, retire]` with NO create anywhere → the retire's verdict on the
   first flush is `deferred` with reason starting
   `"relation target not yet drained: "` (NOT a terminal reject — that is
   the api half of the fix). Log the pair halves' per-record verdicts as
   observed; do not over-pin them.
3. **Heal — the create lands**: batch `[create(uid)]` (the uid the deferred
   retire addresses) → applied; then re-flush the SAME pair + retire
   records (the client journal replay) → pair halves resolve (applied or
   duplicate), the retire resolves (supersede). End state: Event fact
   present, Task superseded/retired, no dead letter anywhere.
4. **Ledger threshold — the never-resolving defer**: a fresh uid, batch
   `[pair, retire]` with NO create EVER; re-flush the retire record
   threshold+1 times (read the threshold constant from drain.py's ledger
   block) → the verdict converts to terminal `rejected` with reason
   `"relation target never drained after repeated flushes: <uid>"` — the
   memogarden#35 forever-ghost protection survives the new defer.

## Report

Append the scenario results to
`/home/kureshii/ngjunsiang/tada-wt-bugfix-core/scratch/bugfix-session-2026-12-31/report-e2e.md`
(scenario table: verdicts observed vs expected, the drain responses' byte
counts for the incident shape, any deviation). Commit it with the e2e edit.

## Pins

- NO prod restarts, NO prod writes, NO push, NO api-worktree commits.
- Scratch dir on DISK, not tmpfs: a fresh dir under
  `/home/kureshii/ngjunsiang/scratch-e2e-<ts>/` (never /tmp for the
  instance — tmpfs OOM history).
- Shell discipline (hooks ABSENT in subagents): kill/pkill in their OWN
  invocation; kill by explicit pid captured in a prior command; verify via
  `/proc/<pid>` (never pgrep liveness, never a name-grep). rm: absolute
  literal paths only; no deletions otherwise. Piped commands: PIPESTATUS.
- Read-only prod pre-flights only if needed:
  `sqlite3 "file:$HOME/.local/share/memogarden/core.db?mode=ro"`.
