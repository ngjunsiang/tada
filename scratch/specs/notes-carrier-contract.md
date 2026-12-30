# Notes carrier — pinned contract (tada#7)

Build-time pins for the design ruled with the operator on 2026-12-29
(github.com/ngjunsiang/tada/issues/7 is the authority; this file only pins
mechanism where the ruling left it open). Tags: **[ruled]** = from the issue
or the session handoff; **[pin]** = build-time decision, flagged
`provisional(2026-12-29):` for the Sunday reconciliation queue.

**RATIFIED 2026-12-30** (Sunday reconciliation), with amendments:
- **P2 AMENDED (operator semantics):** the note FIELD is app-side only;
  the platform representation is Note facts + contained_by relations
  (never task-entity fields). Clearing a note on an UNCOMPLETED task =
  **delete the note→task relation** (edge removal) — NO empty successor is
  minted. The Note fact stays in soil history, unlinked (the
  `superseded_by IS NULL` live filter obstructs fact retirement, not
  relation removal). Post-completion the note is part of the immutable
  Event record — edits supersede per the P1 chain; clearing isn't offered.
- **P7 ACCEPTED** with operator framing: two-device same-head edits are not
  an expected operator workflow; if hit, that workflow is the operator's to
  debug.
- **Owed implementation follow-up:** the appkit clearing path
  (`store.ts`/`drain.ts`) still implements supersede+empty-successor —
  switch to relation-removal (owner: next tada session, before tada#8
  desktop parity).

Recon of record: `scratch/reports/notes-carrier-recon-tada.md` (tada side)
and §1–§2 below (platform side, read from prod soil.db read-only and from
memogarden-api @ `f6a5ec1`).

## 1. Live-data facts (prod soil.db, read-only 2026-12-29)

- 880 tada Note facts (import-era done snapshots): `data` keys = exactly
  `description`; `metadata` = `{source:"tada", day, task_source_id}`; their
  `contained_by` edges are **item→item**: `soil_<note>` → `soil_<Event
  FACT>`. No Note→entity edge exists outside the 147 W1 ones (→ Artifact).
- `contained_by` **item→entity** stored grammar (18,307 rows, sessions +
  W1): source `soil_<fact>`, `source_type='item'`, target **plain** entity
  uuid (no prefix), `target_type='entity'`. The `/mg` fact read returns
  entity targets `core_`-prefixed and item targets `soil_`-prefixed
  (`_fact_relations_by_source`, api/handlers/soil.py:139-185).
- The live-fact filter is `superseded_by IS NULL` everywhere
  (system/soil/database.py:455,537,829; api/handlers/soil.py:592) → a fact
  cannot be superseded without a successor and still read as retired.
- `system_relation` is UNIQUE(kind, source, target); `Soil.create_relation`
  is idempotent on that constraint (database.py:968-1014). `change_log`
  tracks relation insert/update/delete through DB triggers
  (`sysrel_change_insert|update|delete`). The fact delta read returns a
  vanished-uuids drop list of non-live rows (soil.py:657+).
- Note facts on this lane carry `data: {description}` only — the base
  `note.schema.json` `required: [title, description]` is not enforced on
  the drain/import lanes and is NOT introduced here.

## 2. Drain lane today (api/handlers/drain.py)

- Routing (handle_drain, :1233-1239): `type ∈ {Event, Note}` → the fact
  lane (soil txn, processed FIRST, own `fact_overlay`); everything else →
  the entity lane (core txn, `entity_overlay`). `_process_fact_record`
  (:701) already receives `core._conn`.
- Fact records: `op` must be `create` (:517-523); payload fields closed to
  `{data, metadata, canonical_at, relations}` (:191, :529); idempotent by
  `metadata.refs.<app_id>` (:731-743); THEN the cross-lane adopt lookup on
  `metadata.task_source_id` (:745-780) → `duplicate via=adopt`; then mint.
- Fact relation targets are soil facts only (:605-649): `core_` targets
  are rejected outright; internal uuids resolve overlay → `find_fact_by_ref`
  → `find_fact_by_source`, else `deferred`. Rows are written with
  `target_type="item"` hard-coded (:832-845).
- No fact supersede op; no relation delete/retarget op. Edge-delete
  precedent = raw SQL in `handle_stmt_unexplain` / `handle_stmt_explain`
  (api/handlers/reconcile.py:1168-1178, :1215+). Already-superseded
  rejection precedent = `amend_fact`
  (system/soil/coherence.py:348-371).
- Entity-lane resolver `_resolve_relation_target` (:1006-1058): `core_`
  existence-checked; internal → overlay → `find_by_ref` live-first →
  superseded-row fallback (2026-12-24 fix) → `deferred`.

## 3. Pins

- **P1 [pin] version addressing** = client-computed internal uuids, one per
  version: v1 `<uid>::note`, vN `<uid>::note::v<N>` (N ≥ 2). Each version
  is a distinct fact (the server keys idempotency on the internal uuid);
  chain semantics ride `supersedes`, never the uuid.
- **P2 [pin] clearing a note — AMENDED 2026-12-30, see header** = relation
  removal (edge delete), not supersede + empty successor.
- **P3 [pin] edge targets per phase**: live phase → the Task **entity**
  (item→entity); done phase → the Event **fact** (item→item). Each phase
  mirrors the grammar already live for it, so the done read
  (`noteTargetEventUuid` idiom 1) resolves a retargeted note unchanged.
- **P4 [pin] import-era scope**: NO backfill. TickTick live-task notes were
  never in the system; a backfill is separate importer work.
- **P5 [pin] adopt bypass**: a note that is entity-parented or carries
  `supersedes` never runs the snapshot adopt lookup — its `task_source_id`
  would match its own earlier version and return a false
  `duplicate via=adopt`.
- **P6 [pin] retarget** = delete the (note → from) edge if present + insert
  the (note → to) edge if absent, in one soil txn. `mapped` when inserted,
  `duplicate` when the to-edge already existed (replay). Idempotency is
  existence-based; no ref is stored on the edge.
- **P7 [pin] known hazard**: two devices editing the same note offline at
  the same head both mint `<uid>::note::v<N>`; the second drains as
  `duplicate` and its text is dropped — the same class as the existing
  `<uid>::<day>::note` conversion note. Accepted and documented.
- **P8 [pin] relations.md row 3** is a documentation fix: `contained_by`
  endpoint prose "item → item" → item → item | entity, retro-recording the
  fact→entity grammar already live (sessions, W1, now tada live notes).
- **P9 [pin] scope**: the Electron desktop lane (its own translation, same
  omission) is OUT of this slice — follow-up.
- **P10 [pin] deploy order**: api merge + service restart FIRST (the
  restart is operator-gated), THEN the tada webapp. A new client on an old
  server fails loud (rejections → dead-letter chip), never silent.

## 4. Wire contract (additive)

**(a) Live note mint** — a fact-lane record:

```json
{"internal_uuid": "<uid>::note", "type": "Note", "op": "create",
 "payload": {
   "data": {"description": "<text>"},
   "metadata": {"source": "<app_id>", "task_source_id": "<uid>", "note_version": 1},
   "relations": [{"relation_type": "contained_by",
                  "target": "<task ref>", "target_type": "entity"}]}}
```

- `relations[].target_type` is NEW and optional: `"item"` (default —
  today's behavior, byte-identical) | `"entity"`.
- `<task ref>` = `core_<uid>` when the client knows the global uuid, else
  the internal uid.
- Server stores: source `soil_<fact>`, `source_type='item'`, target PLAIN
  entity uuid, `target_type='entity'` (the W1 `_contained_by` grammar).

**(b) Edit** = supersede + mint: same shape with `internal_uuid` =
`<uid>::note::v<N>`, `metadata.note_version` = N, plus
`payload.supersedes` = `<previous head ref>` (`soil_…` global uuid or the
internal uuid).

**(c) Retarget** — a NEW fact-lane record type:

```json
{"internal_uuid": "<uid>::<day>::note::retarget", "type": "Relation",
 "op": "retarget",
 "payload": {"relation_type": "contained_by", "source": "<note ref>",
             "from_target": "<task ref>", "to_target": "<event fact ref>"}}
```

**(d) Ordering**: a done-conversion with a live note drains as
`[Event pair (Event half only), retarget, retire]`. The client's
topological dependency extractor must treat `payload.relations[].target`,
`payload.supersedes`, and a retarget’s `source` / `to_target` as
references.

## 5. Verdicts (server, per record)

- Mint: `mapped` (mint) · `duplicate` (ref replay) · `deferred` (entity
  target not yet drained — cross-batch) · `rejected` (unknown global
  target; a `core_` target on an item-typed relation; bad `target_type`).
- Supersedes: old internal uuid unmapped → `deferred`; old `soil_` global
  unknown → `rejected`; old already superseded → `rejected` ("superseded
  note is not the live head").
- Retarget: `source` / `to_target` unresolvable → `deferred` | `rejected`
  per the resolvers; `from_target` unresolvable → `rejected`; to-edge
  already present → `duplicate`.

## 6. Client read contract

`notesForItem(uid)` = the head of the item’s notes = the candidate with the
highest `metadata.note_version` (missing = 0). Candidates = replica Note
rows matching the edge idiom (`relations` contains `contained_by` →
`core_<uid>`) OR the metadata idiom (`metadata.task_source_id === uid`).
A blank head → no notes. The replica can briefly hold a superseded row
(optimistic window, pre-prune) — never assume a single candidate.

## 7. Conversion contract

Done/cancel of an item with a non-blank live head → fact pair WITHOUT the
Note half + retarget (head → the Event fact). No live head → today’s
behavior unchanged (pair with a Note half iff local notes are non-blank).
One copy of the prose, anchored to the resolution record.
