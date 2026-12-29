# Build spec — memogarden-api: drain-lane fact relation ops (tada#7)

You are building the platform half of the tada notes-carrier lane. Read
`scratch/specs/notes-carrier-contract.md` (same directory) FIRST — it is
the pinned contract; this spec only adds implementation anchors, tests and
process rules. Where this spec and the contract disagree, the contract
wins; report the disagreement.

## Ground rules

- Work ONLY inside the worktree `/home/kureshii/.wt/api-fact-relation-ops`
  (branch `feat/drain-fact-relation-ops`, base `f6a5ec1`). Use absolute
  paths or `git -C`. Never touch `~/memogarden/memogarden-api` (the live
  service runs from it).
- NO deletions of any kind: no `rm`, no `git clean`, no `git checkout --
  <file>`, no `git reset`, no `git stash`. No `kill`/`pkill`. No installs.
- House style: Flask + raw SQL, no ORM; comments explain WHY and cite
  anchors the way the surrounding code does; keep docstrings truthful —
  every claim your change falsifies must be rewritten, not left stale.
- Commit in the worktree as you go (`git -C <worktree> add <paths>` then
  `commit -m "type(scope): summary (tada#7)"`, body with rationale +
  test tally). Do NOT push, merge, or restart any service — the parent
  does that after review.

## Read before writing

- `api/handlers/drain.py`: module docstring :1-200; constants :170-200;
  `_validate_fact_record` :476-602; `_resolve_fact_relation_target(s)`
  :605-674; `_process_fact_record` :701-849; `_resolve_relation_target`
  :1006-1058; `handle_drain` routing :1197-1300.
- `api/handlers/reconcile.py` :1074-1240 (`handle_stmt_explain` — the
  supersede-and-remint idiom and the item→entity `_contained_by` grammar;
  `handle_stmt_unexplain` — the raw edge DELETE precedent).
- `system/soil/coherence.py` :313-375 (`amend_fact` — already-superseded
  rejection); `system/soil/database.py` :355-382 (`mark_superseded`),
  :968-1014 (`create_relation` idempotency).
- `tests/test_drain.py`: `_drain` helper :74; `_event` + `triage_scope`
  fixtures :1025-1043; `TestDrainFactRelations` :1251-1418 (your template
  class); `TestDrainFactValidation` :1419+; `TestDrainRelationRetiredTargets`
  :506+; the retire class :1634+.

## Changes (contract §4–§5)

1. **Payload field** — add `supersedes` to `_FACT_PAYLOAD_FIELDS`. Validate:
  when present, a non-empty string.
2. **Relation entries** — `payload.relations[]` entries gain an OPTIONAL
  `target_type` ∈ `{"item", "entity"}`; absent = `"item"` and must stay
  byte-identical to today (same validation, same rejection of `core_`
  targets, same stored rows). Any other value → per-record `rejected`.
3. **Entity-typed relation targets** — resolve through the ENTITY resolver
  (`_resolve_relation_target`), which needs the Core handle: pass `core`
  into the fact lane instead of only `core._conn`. Rules:
   - `core_`-prefixed targets are allowed ONLY on entity-typed entries.
   - In-batch ENTITY mints are NOT visible from the fact lane (the entity
     overlay is built in the later pass) — do not share overlays. A target
     that is still pending resolves on a later batch via the persisted
     lookup → `deferred` today, exactly like every other cross-batch
     ordering case. Document this in the module docstring.
   - Stored row: `source=<fact soil uuid>`, `source_type='item'`,
     `target=<plain entity uuid>` (strip the `core_` prefix — the live
     item→entity grammar), `target_type='entity'`, `created_at=
     current_day()`.
4. **Adopt bypass (P5)** — skip the cross-lane adopt lookup when the record
   carries `supersedes` OR any entity-typed relation entry. The own-lane
   ref replay check (`duplicate via="ref"`) still runs first, unchanged.
5. **`supersedes` handling** — resolve the old note with the FACT resolver
   (soil_ global / internal via overlay + `find_fact_by_ref`). Old already
   superseded → `rejected` "superseded note is not the live head" (mirror
   `amend_fact`). Otherwise `soil.mark_superseded(old, new, now)` in the
   SAME soil txn as the mint, after `create_fact`. No `supersedes` relation
   row (W1 idiom). `metadata.note_version` is client-owned pass-through —
   do not validate it.
6. **Retarget record** — route `type == "Relation"` into the fact lane
   (extend the routing predicate; everything else about the two-pass order
   is unchanged). Add `_validate_relation_record` (`op` must be
   `retarget`; payload keys exactly `relation_type`, `source`,
   `from_target`, `to_target`, all non-empty strings) and
   `_process_relation_record`, run inside the same soil txn loop:
   - `source` and `to_target` are FACT refs (fact resolver); `from_target`
     is an ENTITY ref (entity resolver, superseded-aware). Verdicts per
     contract §5: unresolvable internal → `deferred`; unknown global →
     `rejected`; `from_target` unresolvable → `rejected`.
   - Delete `(kind, source, from)` if present — raw SQL `DELETE FROM
     system_relation WHERE kind = ? AND source = ? AND target = ?` (the
     unexplain precedent; the `sysrel_change_delete` trigger logs it).
   - Insert `(kind, source, to)` via `soil.create_relation` unless present.
   - Result: `mapped` when the insert happened, `duplicate` when the
     to-edge already existed. Carry `global_uuid = <note soil uuid>` either
     way (the client’s settle path expects one on fact-lane records).
7. **Docstring truth** — rewrite the module docstring claims your change
   falsifies, in particular "a fact relation targeting a ``core_`` uuid is
   rejected outright" / "no fact record depends on the entity lane" /
   "supersession is not a drain operation". State the new dependency
   precisely: an entity-typed fact relation depends on the entity lane only
   through PERSISTED lookups, never in-batch.

## Tests (tests/test_drain.py, new classes; mirror the existing style)

Add at least: (1) entity-parented Note mint → row grammar pinned (source
soil_, plain target, `target_type='entity'`) and the `/mg` fact read echoes
`relations` with a `core_` target; (2) adopt bypass — a second
entity-parented Note with the same `task_source_id` MINTS (`mapped`), while
the legacy snapshot Note still adopts (`duplicate via=adopt`); (3)
`supersedes` → old `superseded_by` set, new minted; old already superseded
→ `rejected`; old internal-uuid unmapped → `deferred`; unknown `soil_` →
`rejected`; (4) retarget happy path → edge moved, `change_log` gains the
delete + insert rows, replay → `duplicate`; missing source → `deferred`;
unknown `from_target` → `rejected`; (5) the conversion wire order
`[Event, Relation retarget, Task retire]` in ONE batch → final state: note
parented to the Event FACT (item→item), Task retired; (6) regressions: a
`core_` target on an item-typed relation still rejected; invalid
`target_type` rejected; `op != retarget` on a Relation record rejected;
a pre-change Note pair drains byte-identically.

## Verification you must run and report

From the worktree root: `./run_tests.sh --format=md --tb=short -q` (it uses
the primary checkout’s venv by design). The FULL suite must pass. Quote the
summary lines verbatim in your report. If anything fails and you cannot fix
it within scope, stop and report — do not weaken a test to get green.

## Report (your final message; the parent verifies every claim by diff)

1. Files changed with line anchors, one line per change.
2. Tests added (names) + the suite summary lines verbatim.
3. Deviations from the contract/spec, each with the reason.
4. Anything you could not verify.
