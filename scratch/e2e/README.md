# Scratch-instance drain E2E (tada#7)

Boots the api WORKTREE code on an isolated scratch instance and drives a
real HTTP drain through the notes-carrier lifecycle, verifying both
scratch DBs after every step. Run 2026-12-29: 34/34 checks against api
`feat/drain-fact-relation-ops` (merged as `38759f5`).

## Recipe (adapt the paths; NEVER run it against the prod config or data dirs)

1. Pick a fresh scratch dir `$S`; `mkdir -p $S/{data,apps,identity,tls,config,logs}`
   and write `$S/config.toml` containing just a `[security]` table with a
   dummy `jwt_secret_key` (the script mints the operator JWT with it).
2. Copy `scratch-env.sh` to `$S/env.sh` and point every `MEMOGARDEN_*`
   path at `$S`; bind a free loopback port.
   **Without `MEMOGARDEN_CONFIG`, a run-verb instance resolves
   `~/.config/memogarden/config.toml` — the PROD config.**
3. Launch (primary venv binaries, worktree code):

   ```
   source $S/env.sh; cd <api worktree>
   <primary api>/.venv/bin/gunicorn --config <worktree>/gunicorn.conf.py \
       --chdir <worktree> --daemon api.main:app
   ```

4. Isolation gate BEFORE any write: `/-/health` reports an `instance_id`
   different from prod's, the error log names the scratch `core.db`, and
   the scratch `soil.db` exists. Connections are per-request, so an fd
   audit at idle shows nothing — the log line and the fresh files are the
   evidence.
5. `PYTHONPATH=<worktree> <primary api>/.venv/bin/python drain-notes-carrier-e2e.py`
   (the script re-asserts that its DB paths are under the scratch dir).
6. Stop by explicit pid (the pidfile's master + its children) and verify
   through `/proc/<pid>`.

## Expectation traps, learned the hard way

- A note whose Task is created in the SAME batch **defers one batch** —
  the fact pass cannot see in-batch entity mints. Split the batches.
- The default `/mg` fact read hides superseded rows — read v1 while it is
  still live.
- `payload.relations` resolve BEFORE `payload.supersedes` — a guard test
  for the non-live-head rejection needs a real target ref.
- A `ps | grep` for the killed process's name matches your own shell's
  command line — verify kills through `/proc/<pid>`, never through pgrep.
