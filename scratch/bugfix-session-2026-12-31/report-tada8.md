# tada#8 implementation report — Part 2 SHIPPED (desktop notes durability); Part 1 PARKED as tada#11

**Re-scope (parent decision 2026-12-31):** the Part-1 blockers were confirmed
against the live drain.py (retarget-only relation lane, no remove op
anywhere); the P2 clearing switch is PARKED as **tada#11** (api slice + §6
read design, operator-gated). tada#8 is re-scoped to **Part 2 ONLY**:
desktop notes durability on the CURRENT shared decider — uniform old
clearing semantics everywhere (empty successor on clear), so nothing
diverges; when #11 lands, the decider moves all surfaces together. Part 2
was implemented on that basis and the full gate is green.

Branch `feat/tada8-notes-parity` (off main `0fa6fb6`). The original stop
analysis is preserved verbatim as the appendix at the bottom (it is the
evidence base #11 builds on).

## 1. What shipped (the desktop lane, surface by surface)

### `packages/appkit` — the fact lane admits Relation retargets (client-side only; NO api changes)

- `types.ts`: `RELATION_RECORD_TYPE` / `isRelationRecordType`,
  `RelationRetargetRecord` (closed four-field payload), and
  `FactLaneRecord = FactDrainRecord | RelationRetargetRecord`.
- `drain.ts`: `DrainFactSource.collect()` widens to `FactLaneRecord[]`; the
  run-time validation accepts fact creates AND `Relation`/`retarget`
  records (anything else still fails the run loudly);
  `toDrainRecord` passes fact-lane payloads through verbatim and keeps the
  record's own `op:"retarget"` (previously it would have forced
  `op:"create"` → server reject).

### `packages/electron/src/notes-lane.ts` (new) — cache + queue + decider

- **Note-fact cache** (`app_local/note-facts.json`): the read view of the
  desktop's Note facts. Head idioms are the webapp session-lane semantics
  verbatim (contract §6): candidates match the edge idiom
  (`contained_by` → `core_<uid>`) OR the metadata idiom
  (`metadata.task_source_id === uid`); head = max `metadata.note_version`
  (absent = 0, done-phase notes lose); equal versions break on
  `(updated_at, uuid)`. `noteTextOf` trims; a blank head reads as "no
  notes".
- **Optimistic rows**: every enqueued mint writes its cache row
  immediately (internal uuid, metadata idioms only, no relations) — the
  head resolves before any api echo, the same posture as the webapp's
  optimistic apply.
- **Pull convergence** (`pullNotes`, wired to the cache-refresh cadence,
  post-flip): pages `POST /mg op:"query"` scoped
  `{target_type:"fact", type:"Note", filters."metadata.source": appId}`;
  upserts rows, replaces optimistic twins through the remap, prunes
  soil-uuid rows the fresh scoped answer omits (the live filter's deletion
  reconciliation for this scope); optimistic rows survive every pull.
  Failures degrade keep-local + log.
- **Effect queue** (`app_local/note-effects.json`): a `DrainFactSource`
  whose records merge into EVERY drain run's pending set before topological
  ordering, re-emitting until acked — **ack-driven pruning**, deliberately
  not the redrain run-outcome settle: mapped/duplicate prunes
  (write-after-ack; deterministic uuids make replays idempotent), deferred
  KEEPS (a mint whose Task entity has not drained defers cross-batch and
  must retry — the redrain lane's run-outcome settle would drop it),
  rejected drops (terminal server-side; the verdict rides the DrainSummary
  the controller already surfaces — the redrain reject posture).
- **The decider** (`onPut`): the webapp `noteEffectsFor` translation, with
  the CURRENT ratified semantics — no head + non-blank notes → mint v1;
  head text equals the trimmed notes → no effect; head differs → supersede
  + mint v(N+1) with `supersedes` = the head's read-through-remap ref
  (`soil_` global when drained, else the pending internal uuid); notes
  cleared → supersede + mint an **EMPTY successor** (P2 as originally
  pinned — the relation-removal switch is #11's, and this lane moves with
  it). `contained_by` targets the entity ref (`core_<uid>` via remap, else
  internal) with `target_type: "entity"`; `metadata.task_source_id` +
  `note_version` ride for the reads. Records come from appkit's
  `buildLiveNoteEffect`.
- **`CompositeFactSource`**: merges the snapshot feeder + the note lane
  into the DrainClient's single `factSource` hook; acks fan back to each
  source (feeder cursor, lane prune).

### `packages/electron/src/fact-feeder.ts` — the §7 conversion polarity

- `translateSnapshotEntry` gains `opts.withNoteHalf` (default true =
  today's pair, byte-identical). `collect()` consults the injected live
  head: a **non-blank** head sheds the Note half and emits the retarget
  record (`<uid>::<day>::note::retarget`, payload source = the head's
  read-through-remap ref, from_target = the entity ref, to_target = the
  same-batch Event's internal uuid); no head or a blank head (P2's "no
  notes") keeps today's pair. The webapp's exact polarity (session-lane
  `pushFactPair`), built with appkit's `buildRetargetEffect`.
- **Cursor safety (a real durability fix this slice had to make):** the
  cursor previously counted a uid as covered by ANY terminal ack of one of
  its fact uuids — an Event acking while its retarget deferred would pass
  the frontier and the edge move would be LOST. `onBatchAcked` now
  satisfies a uid only when every record uuid the current emission carries
  for it is terminal (accumulated across the run's batches, reset by the
  next collect); acked uuids outside the emission (crash-replay batches)
  satisfy as before. The retarget's uuid now parses in
  `parseFactInternalUuid` (4-part `::note::retarget` form), so it counts
  toward its uid once it DOES ack.

### `packages/electron/src/tada-store.ts` — the two seams

- **Write**: `putMapped`'s three success paths (undrained put, post-flip
  optimistic + redrain amend, pre-flip Core-first edit) run the decider
  via the injected `noteLane.onPut`, skipped on CONVERSION puts (the fact
  pair owns the note half at done time — the webapp lane's exact rule) and
  unreachable from rollover sweeps (they return before the hook).
  Failures never fail the store write (the next put re-decides against
  the same head). Note prose still never rides the entity payload
  (`itemToTaskPayload` untouched — the full-mirror amend stays
  notes-free).
- **Read**: `getItem`/`listItems`/`getTemplate`/`listTemplates` overlay
  `item.notes` with the head (the webapp `withFactNotes` idiom): a
  non-blank head wins (another surface's edit converges on the pull); a
  blank/absent head leaves `app_local.raw` untouched (the pre-fact local
  state). Zero renderer changes — UI parity beyond durability stays out
  of scope per the spec.

### `packages/electron/src/main.ts` — wiring

- `NoteLane` constructed + loaded at boot; composited fact source
  (`CompositeFactSource([feeder, noteLane])`) on the DrainClient; the
  store gets the lane; the post-flip `cacheRefresh` option now runs the
  note pull on the same launch/post-drain cadence, and a pull that changed
  cached rows invalidates the CachedStore + emits `store-changed` (the
  pull writes behind the store's back, like the entity refresh).
  Boot log reports queued note effects.

## 2. Tests (all new suites/extends green; full chain green)

| suite | before | after | new |
|---|---|---|---|
| appkit (tsx --test) | 171 | 174 | +3 (drain-facts: retarget toDrainRecord op-keep, Event→retarget ordering, wire ride) |
| electron (tsx --test) | 118 | 145 | +27 (notes-lane 16: idioms/decider matrix/queue settle/pull/composite/persistence; fact-feeder +6: polarity ×3, withNoteHalf export, cursor hold+release, uuid parse; tada-store +5: mint+overlay, no-op/supersede/empty-successor, conversion skip, rollover skip, raw fallback) |
| core / adapters / shell-template / web | — | 90 / 76 / 46 (44 pass + 2 pre-existing skips) / 606 | unchanged |

Gate: full `npm test` chain green from the worktree root (exit 0), plus
`npm run typecheck -w @tada/web` (exit 0) and both web bundles
(`build`, `build:webapp`) building clean. `scratch/e2e/` needs NO changes —
the notes-carrier E2E carries no clearing expectations (verified in the
stop analysis) and covers the webapp lane, not the desktop lane; a desktop
E2E is not required by this slice (noted as the standing gap).

## 3. Deviations / notes for review

1. **Ack-driven queue settle** (not redrain's run-outcome settle): deferred
   note effects must retry across batches (entity-target defers), and
   run-outcome settle would drop them. Rejected effects drop with the
   verdict surfaced via the existing DrainSummary → status UI path.
2. **Cursor satisfaction semantics changed** (see the feeder section): the
   old any-record-ack rule could lose a retarget; the new all-records rule
   is strictly safer and back-compatible for pre-retarget shapes (Event
   +Note ack together in practice).
3. **Cache bounds**: pulled Note facts accumulate in
   `app_local/note-facts.json` unbounded for now (the webapp replica holds
   the same rows; import-era + done notes included — they are legitimate
   §6 candidates via the metadata idiom at version 0). A pruning policy is
   future work if the file grows problematically.
4. **Pre-flip installs** get mints queued but no pulls (cache-refresh is
   post-flip only), so reads stay raw until the flip — consistent with the
   desktop's existing pre/post-flip split.
5. **The head idiom + decider live in electron** (`notes-lane.ts`),
   mirroring the webapp's session-lane copies and pinned by tests. The
   webapp site is Part-1-parked territory, so no shared-module refactor
   was made; unifying both surfaces onto one appkit module is the natural
   shape of the #11 switch.
6. The P2 amendment analysis from the stop is unchanged and binding for
   #11: the §6 metadata read idiom keeps an unlinked note resolvable, so
   #11 needs BOTH the api remove op AND the read refinement (appendix).

## 4. Session state

- Worktree `/home/kureshii/ngjunsiang/tada-wt-notes-parity`, branch
  `feat/tada8-notes-parity`; commits: the stop report (`4175e49`), the
  Part-2 implementation + this report. NO push (parent pushes), no deploy,
  main checkout untouched, no deletions.
- Environment note for the next session: `npm ci` in this worktree
  repeatedly failed mid-extraction with a truncated log; the cause was a
  POISONED npm cache from earlier killed installs (`npm cache verify`
  garbage-collected 277 corrupted entries / 761 MB), after which a fresh
  `npm install` materialized the tree correctly and the lockfile stayed
  untouched.

---

## Appendix — the Part-1 stop analysis (verbatim evidence base for tada#11)

**Verdict (2026-12-31, superseded by the re-scope):** the P2-amended
clearing switch was unimplementable as specified against the live server
surface under the "NO api changes" pin. Two independent blockers:

**Blocker A — no wire op for relation removal.** The deployed api is the
memogarden-api working tree at main `2ea5079` (memogarden.service ExecStart
→ `%h/memogarden/memogarden-api`; tree clean). The drain fact lane's
Relation surface: `_validate_relation_record` (api/handlers/drain.py:1098-1105)
accepts ONLY `op == "retarget"`; `_RELATION_PAYLOAD_FIELDS` is a closed set
of four required non-empty strings (:262-267, :1119-1122);
`_process_relation_record` (:1194-1229) is a MOVE — delete the from-edge,
then ALWAYS insert the to-edge. Exhaustive relation-delete inventory across
api + system: three `DELETE FROM system_relation` sites total (drain's
retarget from-edge; reconcile.py:686 `unreconcile` — reconciled_by/stmt
rows; reconcile.py:1239 `stmt.unexplain` — explained_by/stmt rows). Nothing
after `38759f5` changed the grammar. Facts are create-only on this lane;
`mark_superseded` requires a successor; fact metadata is immutable
post-mint. Consequence: any client removal record is per-record
terminal-`rejected` (a dead letter on every clear); a local-only edge drop
is not durable.

**Blocker B — independent: the §6 read does not converge on unlink.**
`noteHeadRowFromRows` (web session-lane.ts:585-603, now mirrored in
electron notes-lane.ts) matches candidates by the edge idiom OR the
metadata idiom (`task_source_id === uid`). After a server-side unlink, the
cleared note's immutable metadata still matches → it remains the head →
cleared notes reappear on every pull. #11 therefore needs (a) a Relation
remove op (payload `{relation_type, source, from_target}`; existence-based
idempotency mirroring retarget) AND (b) a §6 read refinement (e.g. "a
pulled row whose `relations` array lacks the matching edge is not a
candidate" — optimistic rows, which carry no `relations`, keep resolving
via metadata so the mint→read window survives).

**Where clearing lives** (the contract header's "store.ts/drain.ts" naming
was loose): the sole clearing implementation is the webapp decider
`noteEffectsFor` (web session-lane.ts:635-652 — and now its desktop
translation, `NoteLane.onPut`, which implements the same current
semantics). Old-semantics test pins that #11 will reconcile:
`packages/web/test/write-lane.test.ts:1001`,
`packages/web/test/live-note-read.test.ts:223`,
`packages/appkit/test/session.test.ts:1496-1524`,
`packages/electron/test/notes-lane.test.ts` (the decider's
"EMPTY successor" assertions), plus the builder docstrings
(`outbox.ts:397,424`, session-lane.ts:631).
`scratch/e2e/drain-notes-carrier-e2e.py` has NO clearing assertions.
