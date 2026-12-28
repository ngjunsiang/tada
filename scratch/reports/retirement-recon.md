# tada × memogarden Task-retirement recon (READ-ONLY)

- Worktree: `/home/kureshii/ngjunsiang/tada-fixes-wt` @ `81922fa` (branch `fix/follows-modal-layering-retired-items`)
- Memogarden read-only: `/home/kureshii/memogarden` (schemas at root repo; api repo HEAD `28e49a2`, referenced fix commit `47272c2`)
- Operator bug (2026-12-28): white modal `CommandError: no item matches "01a2ae4d-afa3-75bf-807f-9c4e77c8eea0"` over the tada timeline on phone; completed items (green checks, Dec 24–27) still rendered.
- All paths below are relative to one of those two roots unless absolute.

## 1. The memogarden ontology (verified, cited)

**`schemas/task.yaml` (root repo) — RESOLUTION section, lines 145–158:**

- L145–146: "RESOLUTION — CONVERSION, not a stamp (the ontology's load-bearing rule)".
- L148–149: step (1) — "the provider yields an EVENT FACT (event.yaml FACT section; metadata.status records the verdict, canonical_at the honesty rule)".
- L150–152: step (2) — "the provider yields `{op: "retire_entity", type: "Task", key}` — Tombstone supersession (`/mg forget`'s mechanism, minus the identity guard), idempotent on gone keys".
- L153–156: "Ordering contract: the Event fact is yielded BEFORE the retire; a crash between them converges on replay (done-set re-delivers, retire is a noop). **A retired Task with no Event record is the unrecoverable direction and must never occur.**"
- L157–158: "Content rule: prose never rides the entity — Note facts (contained_by) carry content, landing at resolution."
- Also load-bearing: L48–55 — `data.status` enum is `["confirmed","tentative"]`, "There is no completed/cancelled here — those are conversions, not states"; L126–129 — no `source_status` on a Task ("its lifecycle ends in conversion, not stamping").
- relations L162–164: none required v1; `recurrence_of` / `follows_from` are native references (data fields, L94–108), "promotable to relations when a consumer needs graph linkage".

**`schemas/event.yaml` — § EVENT FACT, lines 334–398:**

- L336: `soil_` uuid, machine schema `schemas/types/facts/event.schema.json`.
- L340–344: three authors — "(1) CONVERSION from a Task entity (the tada ontology's resolution — see task.yaml RESOLUTION)".
- What the fact preserves at conversion:
  - L347: `source_id` required — "the dedup key" (the native task uid; the stable join after retirement).
  - L354–356: `event_uuid` optional — "**tada facts omit it: the Task is retired AT conversion — native source_id is the stable join**". So there is NO entity-level link from fact back to the (dead) Task row; the join is by uid only.
  - L357: `tags` "at resolution time".
  - L374–375: `recurrence_of` / `follows_from` — "native links (Task entity's fields, **carried into memory at conversion**)".
  - L376–378: `task_source_id` — the Note-linkage key.
  - L361–370: `status` — tada vocabulary `'completed' | 'cancelled' | 'skipped'`.
  - L382–393: CANONICAL_AT honesty rule (completed → resolved_at; cancelled → start_at, fallback resolved_at).
  - NOT preserved: `notify`, `focus`, `appear_after`, `time_zone`, `duration` (converted to exclusive `ends_at`, L351–352); prose rides the Note fact.
- L395–398: "CONVERSION ordering contract: the Event fact lands BEFORE the Task retire — a crash between them converges on replay (done-set re-delivers the fact; the retire is an idempotent noop). **The reverse (a retired Task with no Event record) is the unrecoverable direction.**"

Reference implementation of the contract: the tada-importer yields fact-then-retire — `providers/tada-importer/tada_importer/translate_entities.py:107–131` (`conversion_yields` docstring: "Event fact (+ Note), THEN the Task retire"; yields `event_facts(...)` first L126, `retire_entity` L127–131); day-walk lane `providers/tada-importer/tada_importer/provider.py:248–257` (yield fact L251, retire L252–257); entity lane `provider.py:334–352`.

## 2. Tada's conversion lane(s) — full chain, hop by hop

There are THREE conversion-capable lanes. Only one of them (webapp) implements the retire; the desktop does not; the importer (memogarden side) does, contract-ordered.

### 2a. Webapp (platform webapp, the phone) — implements the conversion

1. **UI done-toggle**: `packages/web/src/components/TimelineView.tsx:171` (Check onClick → `requestDone`), `:132–139` (`useGatedDone` — §10.74 confirm); detail card twin `packages/web/src/components/ItemDetail.tsx:331–340`. → `useDoneMutation` `packages/web/src/hooks.ts:204–217` → `queueMutation({op:'done', args:{ref}})`.
2. **Local core command**: `packages/web/src/lib/sync-engine.ts:232–254` (`runWebappLaneMutation`) → `localStore.dispatchLocal` (sync-engine.ts:239 → `packages/web/src/lib/sync-store.ts:627–633`) → core `handleDone` `packages/core/src/commands/items.ts:152–166`: sets `completedAt` (L160–161), `store.putItem(updated)` (L162 — the item STAYS a live local item), `appendSnapshotEntries` (L164). Returns `{item, snapshotDate, alreadyDone}`.
3. **Outbox effects (the translation)**: `translateMutation` `packages/web/src/lib/session-lane.ts:252–345`.
   - L319–320: `op === 'done'` → `pushRetireEffect(result.item.uid)` — the RETIRE effect, addressed via `addressOf` (L272–282: clientRef `data.refs.tada` → `core_` global → pending internal uuid).
   - L336–343: the Event/Note **fact pair** (`factPairForEntry`, L349–381) pushed AFTER the retire.
   - **⇒ the effects array is [retire, fact-pair] — the contract order (fact BEFORE retire) is inverted at the client.**
   - L226–229: `alreadyDone` drains nothing ("the entity was retired by the first done's effect").
   - `cancel` on a plain item → retire (L327–329); `cancel` on a TEMPLATE → full-mirror Recurrence amend with `source_status: 'ended'` (L323–326, payload builder L167–181) — "a Recurrence ends by STAMPING (unlike Task's conversion)".
4. **Enqueue + optimistic apply**: `enqueueEffects` session-lane.ts:406–411 → `OutboxClient.enqueue` `packages/appkit/src/session/outbox.ts:454–510`; `buildRetireEffect` outbox.ts:258–292 (empty payload; addressing ladder); optimistic apply of a retire **deletes the appkit replica row** (outbox.ts:513–524); retire feedback re-converges nothing (outbox.ts:730–738).
5. **Session-lane drain**: `triggerFlush` sync-engine.ts:285–313 → `flushSessionLane` session-lane.ts:1338–1410 → `OutboxClient.flush` outbox.ts:569–657: topo-order (outbox.ts:605 → `packages/appkit/src/drain-order.ts:60–112`) — a retire record carries NO relations, so no ordering edge; tie-break `(client_created_at, internal_uuid)` (drain-order.ts:41–51) sorts the retire's bare uid before the Event's `<uid>::<day>`. **Wire order per done batch: [retire, Event, Note].** POST `/mg/drain` (outbox.ts:631).
6. **Entity retirement server-side**: `api/handlers/drain.py:1189+` `handle_drain` — per-record discriminator drain.py:1222–1228 routes `Task`/`Recurrence` to the ENTITY lane, `Event`/`Note` to the FACT lane; **the entity lane runs inside `core.write_txn()` BEFORE the fact lane opens** (drain.py:1240–1241; docstring L114–118 claims "order-independent within a batch"). Retire application: `_apply_forget_mechanics` drain.py:1145–1157 — bare `Tombstone` + `core.entity.supersede(target, tombstone)`; idempotent replay → `duplicate` via `_find_retired_entity` (drain.py:1105–1142, superseded-aware).
7. **Delta/pull back to the replica**: `flushSessionLane` → `sessionPull` (session-lane.ts:779–1248, called at L1371). Delta-as-probe (L1154–1216) → `CoreReplicaClient.refreshDelta` (`packages/appkit/src/session/replica.ts:279–420`) → the answer's `vanished` drop list → `deleteVanishedReplicaRows` replica.ts:450–472 → `finishDeltaWalk` session-lane.ts:1019–1107 maps `summary.deletedEntities` → `deletedItems` (L1028–1033) → `applySyncPull full:false` (L1035–1048). Full walks: `finishFullWalk` session-lane.ts:940–1017 (deletedEntities mapping L955–962, `full:true` apply L963–976).

### 2b. Desktop (Electron) — does NOT implement the conversion

1. UI done → same hooks → `queueMutation` → `runElectronMutation` sync-engine.ts:205–218 → IPC `tada.cmd` → `packages/electron/src/controller.ts:722–731` → the appkit store.
2. Core `handleDone` runs against `TadaAppkitStore` (`packages/electron/src/tada-store.ts:88–301`): `putItem` → `putMapped` (L197–273).
   - Undrained record → `putEntity` (L204–216) — the store doubles as the outbox.
   - **Post-flip drained record → `refreshDrainedCache` + `redrainQueue.push({...})` — a full-mirror AMEND** (L224–248; the queue is `PendingAmend`, `packages/appkit/src/drain.ts:71–80`, persisted `packages/electron/src/redrain.ts:24`).
3. Drain: `DrainClient.drainNow` appkit/drain.ts:353–414 builds **creates + feeder facts + amends** — there is NO retire record builder in the desktop lane (grep: `retire` appears in electron only in `migrate.ts:165–176` comments; `DrainOp` type admits `'retire'` at `packages/appkit/src/types.ts:53` but nothing constructs one). All in one batch (`orderRecordsTopologically([...creates, ...factCreates, ...amends])` drain.ts:414).
4. Payload: `itemToTaskPayload` `packages/electron/src/mapping.ts:64–91` always writes `status: item.status ?? 'confirmed'` (L70) — a done item drains as a **live Task amend**, plus the snapshot fact feeder (`packages/electron/src/fact-feeder.ts:165–236`, Event then Note) drains the Event/Note facts. **The Task entity stays live in Core forever — done is not converted on desktop.**
5. Desktop pull: `CacheRefresher` `packages/electron/src/cache-refresh.ts:92–149` — **upsert-only** ("records whose ref is NOT in the local remap are SKIPPED", L20–22, L126–129; `skippedMissing` L132–138). It never deletes local rows; retired-in-Core rows stay cached locally.

### 2c. Importer (memogarden side, legacy tada server) — the contract-ordered conversion

- Reads tada's read-only `inventory` op (tada core `handleInventory` `packages/core/src/commands/queries.ts:277–293`, "the drain surface for the memogarden lane"; client `providers/tada-importer/tada_importer/client.py:97–103`).
- Window-resolved items (completedAt within `resolved_within` days) → `conversion_yields` = Event fact(s) THEN `retire_entity` (translate_entities.py:107–131); already-facted items still get the idempotent retire (provider.py:345–352). Facts carry `metadata.follows_from` / `metadata.recurrence_of` when the show() enrichment has them (`translate.py:105–110`) — matching event.yaml:374–375.

## 3. Replica application — how retirement lands in tada's stores, and why completed rows still render

**Server side (what a retirement looks like on the wire):**

- `/mg` query results are **live-only** — `api/handlers/core.py:716–724` ("results require live, vanished requires NOT live"); a superseded Task is absent from every query answer.
- Delta pulls (P4): `core.py:716–754` — `vanished` = uuids in the change_log range whose row `e.superseded_by IS NOT NULL` (filter-scoped). So a retire shows up **only** as a `vanished` entry (never as a row).
- Facts are untouched: the Event fact stays in the fact plane forever.

**Webapp replica (two-level):**

1. Appkit session replica: full walk deletion reconciliation — replica.ts:577–604 (`deleteAbsentReplicaRows`: "absent = retired/superseded/deleted in Core"); delta walk — replica.ts:450–472 (vanished deletes). Optimistic pending rows are never candidates.
2. UI store (`@tada/core` MemoryStore + IndexedDB): `applySyncPull` `packages/web/src/lib/sync-store.ts:508–594`.
   - Full branch (L529–542): atomic swap — **every memory key not in the incoming answer is deleted** (L533–536) and its IDB row behind it (L556–560, stale∖incoming only per F3).
   - Incremental branch: `deletedItems`/`deletedSeries` honored under `full:false` too (L561–568 — memory delete + IDB delete).
   - ⇒ **retirement REMOVES the completed item from tada's local replica**, full-pull and delta alike.

**Why completed items stay visible:** the timeline's done rows render from SNAPSHOTS, not items. `snapshotsFromFacts` session-lane.ts:423–470 projects Event facts (`metadata.status` completed/cancelled, `metadata.day`) into snapshot entries keyed by the fact's `data.source_id` = the original task uid (L445–464). `TimelineView.tsx:523` renders `data.done` rows (`DoneRow`, L399–405). The full walk re-projects snapshots from the fact journal each pull (finishFullWalk → `snapshotsFromFacts(rows)` L948), so the green-check rows persist after the entity row is deleted. The two projections share the SAME uid — which is the trap.

Also note: `entityToItem` (`packages/web/src/lib/mg.ts:235–281`) has **no completedAt projection at all** (L259–279) — a live Task row can never project as completed; L243–248 documents why ("Tasks … end by conversion — the row is superseded and never projects at all"). The webapp's local world therefore has NO completed items, only done snapshot entries.

Desktop replica: retirement is invisible (cache-refresh upsert-only, §2b.5) — desktop keeps completed items as live local items with `completedAt` (core's done, items.ts:160–162). No local deletion on desktop; its divergence is different (see §6, D-lane items).

## 4. The error path — from `no item matches` to the white modal

**Throw site:** `packages/core/src/resolve.ts:39` — `resolveAny` scans `store.listItems()` + `store.listTemplates()` (L26–37) and throws `notFound(\`no item matches "${ref}"\`)` when neither matches. `notFound` → `CommandError` code `'not_found'` with `name = 'CommandError'` (`packages/core/src/errors.ts:4–17`).

**The modal:** `packages/web/src/components/ItemDetail.tsx:132` `const q = useShow(uid)`; `useShow` (hooks.ts:34–40) runs `queryLocal('show', {ref: uid})` → `localStore.dispatchLocal` (sync-engine.ts:259–266) → core `handleShow` (`packages/core/src/commands/queries.ts:111–112`) → `resolveAny` → CommandError. The detail card renders it at **ItemDetail.tsx:359**: `{!item && q.isError && <div className="error-line">{String(q.error)}</div>}`. `String(cmdErr)` === `"CommandError: no item matches \"…\""` (name: message) — **exactly the operator's screenshot** (the detail card is the white full-screen panel on phone).

**The trigger:** a done timeline row's tap opens the detail with the snapshot entry's uid — `TimelineView.tsx:405` `onClick={() => (pick && onPick ? onPick(e.uid, e.title) : openDetail(e.uid))}` (rows from L523, `key: e.uid`). The uid is the retired entity's native uid; the replica no longer holds it (§3) → resolve throws.

**Every caller that resolves a uid and can surface this error:**

| Surface | Entry | Resolve | Surfacing |
|---|---|---|---|
| Detail card on a done row | TimelineView.tsx:405 / ItemDetail openDetail | `show` → resolveAny resolve.ts:39 | ItemDetail.tsx:359 `String(q.error)` — the modal |
| Follow-on / link-predecessor to a done row (pick mode) | TimelineView.tsx:405 `onPick(e.uid)` → App.tsx:196–217 `queueMutation({op:'followon', args:{ref: succ, after: pred}})` | `handleFollowon` resolves BOTH `ref` (items.ts:411) and `after` (items.ts:444) via resolveAny | App.tsx:214–215 `reportError` → toast (`packages/web/src/lib/toast.ts:10–13`, message only) |
| done on a dead uid (stale row, race) | hooks.ts:204–217 → `handleDone` → `resolveForCompletion` (resolve.ts:66–94, resolveAny at L74/L87) | resolve.ts:39 | hooks.ts:210–213 rollback + reportError toast |
| cancel from review on a dead uid | ReviewView.tsx:42 `useTadaMutation(op 'cancel')` → `handleCancel` resolveAny items.ts:173 | resolve.ts:39 | hooks.ts:196 reportError toast |
| edit/focus/schedule/tag/defer on a dead uid | `resolveEditable` (resolve.ts:50–60; the completedAt/cancelled conflict branch L57–58 never fires — the row is GONE, so the not_found at L39 fires first) | resolve.ts:39 | reportError toast |
| SW done-action (PWA only) | `packages/web/public/sw.js:449–481, 521–569` (`DONE_ACTION`, `doneFromNotification` POSTs `/cmd`; 4xx = "already done / gone — close without queueing" L552–557; else enqueue to the shared outbox L561–569) | server-side store (adapters) | notification closes; no modal. Platform webapp SW has NO notification handlers (`packages/web/public/webapp/sw.js:19–25`). Not the phone-webapp path. |
| Trigger lane (notify → Trigger effects) | `packages/web/src/lib/session-triggers.ts` | `/mg` queries + `/api/v1/triggers` — 404/409 treated as converged (L237–239) | no CommandError (this lane speaks HTTP, not core) |

**Outbox replay note:** the webapp lane's replay does NOT re-run the local dispatch — queued effects are already translated drain records; replay goes straight to `/mg/drain` (outbox.ts:585–657). The local core is only consulted at the ORIGINAL mutation (sync-engine.ts:239). So the error comes from UI actions on dead uids, not from letter replay itself. (The desktop lane replays ops through the main-process store — controller.ts:722–731 — where the same throw would surface as `{ok:false, error: err.message}` → sync-engine.ts:215 `throw new Error(res.error)` → toast.)

**Prior fix history:**

- **tada#3 F3 — commit `8c055bf` (2026-12-27 02:54) "swap the full-replace replica atomically — no empty-replica window"**; doc comment `sync-store.ts:492–507` (the operator-visible "no-id-found" history: "the old order cleared memory synchronously, then awaited the stale rows' IDB deletes before repopulating — an edit resolving inside that window scanned an EMPTY map and threw core's `no item matches`"). Invariant: "no awaits between parse and swap; IDB deletes behind/after" (swap block L529–542 has zero awaits; IDB deletes L556–560). Test: `packages/web/test/sync-pull-full-replace.test.ts:55–82` ("an edit resolving during the full replace finds the incoming rows — no empty-replica not_found"; "stale∖incoming scoping").
- **The current errors are a NEW variant, not an F3 regression.** F3 fixed a transient EMPTY-replica window; the replica is now swapped atomically and the invariant holds. Today the row is genuinely, permanently absent — the deletion reconciliation working exactly as designed and pinned by tests: `packages/web/test/session-pull-retire.test.ts:235–290` ("the walk after a done converges the float GONE (the resurrection regression)" — done → retire drains → the next walk drops the row) and `packages/web/test/session-pull-deletion.test.ts:191–250` ("a completed post-forget walk retires the zz series, its projected occurrences, and its fact rows"). `resolve.ts:39`'s not-found on a *deleted* uid is the designed consequence; the bug is that the UI still offers uid-addressed affordances on rows that only exist as facts.
- Related earlier fix: `9da193a` (2026-12-17) "fix(lane): completions drain Core's own grammar — retire effect, series-end stamp, freeze lift" — introduced the retire lane (A) and killed the amend-resurrection defect in the webapp lane. `core/test/items.test.ts:304` pins show's `no item matches` (prefix + ambiguity semantics).

## 5. Server response shape — memogarden api on retired targets

All in `/home/kureshii/memogarden/memogarden-api/api/handlers/drain.py` (HEAD `28e49a2`; the referenced fix is merge commit `47272c2` "drain relation targets resolve retired rows (follow-on dead-target forever-defer; api 1513)", touching drain.py +42 and tests/test_drain.py +205).

- **Retire op** (docstring L94–118): resolves the target "exactly like an amend (refs → native-uid ADOPT …; `core_`-prefixed internal uuid = direct global address)", then `_apply_forget_mechanics` (L1145–1157: bare Tombstone + `core.entity.supersede`). 
  - Retire by global uuid: L1302–1343 — type-checked (L1308–1318), **already-superseded → `duplicate`** (L1322–1328), else mapped.
  - Retire by internal uuid: L1451–1523 — no live target → `_find_retired_entity` (L1105–1142, superseded-aware refs + type-filtered source_id lookups) → `duplicate` (L1467–1475); genuine unknown → rejected `"retire for unknown internal uuid (no prior drained create)"` (L1476–1484).
- **Amend on a retired target → REJECTED dead-target.** The live lookups are live-only: `find_by_ref` at L1387 (default `include_superseded=False`) and `_find_adoptable_entity` at L1420–1423 / L1097–1102 (`find_by_data` default live-only). So an amend whose entity was retired answers `"amend for unknown internal uuid (no prior drained create)"` (L1441–1450) — a terminal dead letter in tada's taxonomy (session-lane.ts:1287–1298, family `dead-target`). This is what a DESKTOP redrain amend hits when the entity was retired by the webapp/importer (redrain.ts:18: a rejected amend inside a completed run is NOT restored).
- **Relation targets into retired rows → resolved** (47272c2): `_resolve_relations` fallback L1008–1067 — live row first, then `find_by_ref(..., include_superseded=True)` (L1041–1047) maps the target to the superseded row's uuid; ambiguous retired twins → terminal rejected (L1067 comment). "A relation into a retired item is legitimate provenance (follow-on creates are drafted off retired frames)" (L1009–1011). So DRAIN relation ops do not dead-target on retired rows; direct amends still do.
- **Facts**: create-only (`_FACT_OP`, L176–177); facts are never retired. A `vanished`-style drop never applies to the fact plane (soil.py:468–496 has its own delta `vanished` for hard-deleted facts only).
- **Queries**: live-only results + filter-scoped `vanished` (core.py:716–754, quoted in §3).

Net: **drain verbs do not 404 wholesale; they answer per-record** — `mapped` / `duplicate` for retires (idempotent), `rejected` for amends on retired targets, `deferred` ("relation target not yet drained") only for not-yet-drained targets (session-lane.ts:1275–1277).

## 6. Bring-up-to-date plan — every lane contradicting the conversion ontology

Ontology rules to satisfy: (R1) done/cancel ⇒ Event fact + `retire_entity`, fact BEFORE retire (task.yaml:153–156, event.yaml:395–398); (R2) a Task entity never carries a terminal status (task.yaml:48–55); (R3) the fact carries tags + recurrence_of/follows_from at conversion (event.yaml:357, 374–375); (R4) retired Task rows are live-only-invisible on queries (core.py:716–724) — clients must project completed history from facts, not from entity rows.

### W-lane (webapp session lane)

1. **Contract-order violation — retire drains before the Event fact.**
   - `session-lane.ts:319–320` (retire pushed) vs `:336–343` (fact pair pushed after); `enqueueEffects` preserves array order (session-lane.ts:406–411).
   - Decisive server-side: drain.py:1222–1228 + 1240–1241 — the ENTITY lane (retire) always commits before the FACT lane regardless of wire order. Client-side reordering alone cannot fix this.
   - Every done opens the "retired Task with no Event record" window (task.yaml:155–156: "must never occur"). It usually converges on the journal replay, but a rejected Event fact (validation, drain.py's invalid family) after a mapped retire is permanently unrecoverable, and between the two commits the phone's pull sees neither Task row nor Event fact → the done row disappears from the timeline entirely until the fact lands.
   - **Fix**: make the drain handler process the fact lane before the entity lane (fact records are create-only and reference soil facts only — drain.py's relation-plane rule L172 + the `fact relations reference soil facts, not core entities` reject; no entity-lane dependency), OR special-case companion batches. Keep the client order fact-first too (session-lane.ts: reorder pushes; outbox.ts `buildFactPairEffect` already leads with the Event record, outbox.ts:969–971).
2. **Uid-addressed affordances on fact-only rows → CommandError modal (the operator's bug).**
   - Deletion application: replica.ts:577–604 / :450–472 → session-lane.ts:955–962 / :1028–1048 → sync-store.ts:529–542 (full) / :561–568 (delta `deletedItems`).
   - Rendering that still carries the dead uid: session-lane.ts:423–470 (snapshot entries) → TimelineView.tsx:523, :399–405; ItemDetail.tsx:132 + :359; followon pick TimelineView.tsx:405 → App.tsx:210; core resolvers resolve.ts:39, queries.ts:111–112, items.ts:411/:444, resolveForCompletion resolve.ts:74/87.
   - **Fix (read path, kills the modal)**: project a fact-backed completed Item when the entity row is absent — `useShow`/`queryLocal('show')` falls back to the snapshot entry (uid, title, kind, tags, start, duration, `completedAt = entry.at`, outcome cancelled → status). The facts already hold everything the card renders (session-lane.ts:445–464). This restores detail/undo-style affordances and followon targeting from history WITHOUT resurrecting entities (keeps session-pull-retire.test.ts's float-gone invariant intact).
   - **Fix (write path)**: gate mutations on fact-only rows — done → idempotent no-op (alreadyDone), edit/cancel → honest "this lives in history now" verdict instead of not_found, followon `after` allowed (link from history is legitimate provenance — server resolves retired relation targets, drain.py:1008–1067) but `ref` on a dead row needs the fact-backed item to compose the successor's payload.
3. **The fact pair drops the chain links.** `factPairForEntry` session-lane.ts:360–380 carries source_id/title/kind/start_at/ends_at/tags + status/resolved_at — **no `metadata.recurrence_of` / `metadata.follows_from`**, violating event.yaml:374–375 ("carried into memory at conversion"; the importer carries them, translate.py:105–110). The local snapshot entry can't supply them (`SnapshotEntrySchema` core/types.ts:74–92 has no link fields) — but `result.item` (the completed Item, available in `translateMutation`) does. **Fix**: pass the final item into `factPairForEntry` and set `metadata.recurrence_of` / `metadata.follows_from` from `item.recurrenceOf` / `item.followedFrom`.

### D-lane (desktop/Electron)

4. **Done drains a live-status amend, not a conversion — the resurrection-class defect the webapp fixed on 12-17, still live on desktop.**
   - tada-store.ts:224–248 (post-flip `putMapped` → full-mirror redrain amend), mapping.ts:64–91 (L70 `status: 'confirmed'` always), redrain.ts (PendingAmend only), appkit/drain.ts:353–414 (creates/facts/amends only — no retire builder).
   - Consequences: the Task entity stays live in Core forever (R2 broken); the webapp's `entityToItem` (mg.ts:235–281, no completedAt projection) renders the desktop's completed items as OPEN afloat items while their snapshot facts ALSO render them as done rows (double life); a webapp/importer retirement followed by a desktop edit → rejected amend dead letter (§5).
   - **Fix**: `putMapped` detects the conversion (item.completedAt newly present vs the stored payload's raw item) → queue retire + fact pair instead of the amend (cancel likewise; template end keeps the `source_status: 'ended'` amend per session-lane.ts:323–326). Needs a `PendingRetire` + DrainClient retire-record support (DrainOp already admits `'retire'`, appkit/src/types.ts:53) mirroring `buildRetireEffect` (outbox.ts:258–292) — same empty payload, same addressing ladder, same idempotency (drain.py:1451–1523 answers duplicate).
5. **Desktop pull never converges retirements (benign but inconsistent).** cache-refresh.ts:92–149 upsert-only. With fix 4 the desktop's local rows stay live-completed locally (correct — core freezes them at resolve.ts:57–58) while Core holds fact-only memory. Optional convergence: mark cached rows retired (a local flag), but **do NOT delete local completed rows** — that would reproduce the operator's CommandError on the desktop (show/chains/§10.74 predecessor checks read those rows; queries.ts:153–169 chains and show predecessor resolution assume live rows). Desktop is the proof that "keep the row, freeze it locally" is the stable posture.
6. **Desktop done before the feeder drains**: drain.ts:414 orders `[...creates, ...factCreates, ...amends]` topologically, but drain.py's entity-lane-first rule (drain.py:1240–1241) still commits the desktop's Task amend before its Event fact. Same fix as item 1 covers it (facts-first lane order); no client change needed once the handler is ordered.

### Server (memogarden-api)

7. **Lane order** (drain.py:1222–1241): process the fact lane before the entity lane, or per-record preserve yield order for companion batches (see item 1). Update the docstring's "order-independent within a batch" claim (drain.py:114–118) to the schema's stronger rule.
8. Amend-on-retired stays a REJECT (correct: R2 — there is no live state to amend); no change. The 47272c2 relation fallback (drain.py:1008–1067) is the model for any future "link from history" work.

### Suggested implement slices

- **S1 (webapp read path — kills the operator's modal)**: fact-backed show fallback + mutation gating (items 2). Files: hooks.ts (useShow), sync-engine.ts (queryLocal/show), or a core-level snapshot-aware resolve; plus ItemDetail read-only history rendering.
- **S2 (conversion order)**: client reorder (session-lane.ts:319–343) + api facts-first lane (drain.py:1222–1241) + tests.
- **S3 (fact completeness)**: chain links on the webapp fact pair (item 3).
- **S4 (desktop conversion)**: retire translation in the desktop lane (item 4) + PendingRetire/DrainClient support + tests.
- **S5 (E2E)**: Playwright done → drain → pull → tap-the-done-row shows a fact-backed card; link-predecessor to a completed row succeeds.

## 7. Repro recipe

### Unit repro (web workspace, vitest — no server needed)

In `packages/web/test/` (model on `session-pull-retire.test.ts:236–290`'s harness — fresh replica + seeded IDB via the `replica.ts` helper; run `npm ci` first in a fresh worktree; web tests: `npm run test -w @tada/web`):

1. Seed the local store with item X (uid = a full uuid) and an Event fact for it (`metadata.day`, `metadata.status: 'completed'`, `data.source_id = X`) so `snapshotsFromFacts` yields the done entry.
2. Dispatch `{op:'done', args:{ref: X}}` → local item completes (items.ts:152–166), effects enqueue (retire + pair).
3. Run a walk whose entity answer OMITS X's row and whose `vanished` contains its `core_` uuid (delta) — or a full walk answer without it. Assert `finishDeltaWalk`/`finishFullWalk` → `applySyncPull` deleted X (memory + IDB) while the snapshot entry persists — this is today's green test (session-pull-retire.test.ts).
4. **Repro the operator's error**: `await expectThrows(() => localStore.dispatchLocal({op:'show', args:{ref: X}}), 'no item matches')` — resolve.ts:39. Then `String(err)` === `CommandError: no item matches "<X>"`.
5. Variants: `{op:'followon', args:{ref: other, after: X}}` (items.ts:444) and `{op:'done', args:{ref: X}}` after a fresh boot where X was never hydrated.
6. **Fix verification (S1)**: same script, assert `show` on the dead uid resolves a fact-backed Item (completedAt = entry.at, title/tags/start from the fact), `done` on it is a no-op (alreadyDone semantics from the fact), and `followon … after: X` composes.

### Live repro (matches the operator exactly)

Platform webapp against a memogarden instance with the tada write lane flipped (`write_lane: true`; write-lane.ts:33–38):

1. Sign in on the phone; quick-add "retire me" (uid = uuidv7, minted sync-engine.ts:128–140).
2. Tap its done check (TimelineView.tsx:171). Optimistic local complete; `flushSessionLane` drains [retire, Event, Note] (§2a.5–6) — Task superseded, facts minted.
3. The post-flush `sessionPull` (session-lane.ts:1371) walks; the entity delta's `vanished` carries the Task's `core_` uuid; `applySyncPull` deletes the row (sync-store.ts:561–564).
4. The day's done row still renders (Event fact → snapshot entry, session-lane.ts:445–470; TimelineView.tsx:523).
5. Tap the green-check row → detail card → **`CommandError: no item matches "<uid>"`** in the white panel (ItemDetail.tsx:359). Pick-mode variant: tap the row title in link mode → followon throws → toast (App.tsx:210–215).
6. **Fix verification (S1)**: after the fix, step 5 renders the fact-backed history card instead. **S2 verification**: crash the drain between lanes (kill the api after the entity commit in a dev harness) → assert the Event fact still landed FIRST (facts-first lane order), i.e. the retired-no-fact window never opens; replay converges (retire → duplicate, drain.py:1467–1475).
7. Playwright E2E (optional, needs a live BFF + Core): script steps 1–5 with `browser_click` on the done check then the done row; assert no `.error-line` with `CommandError` and the card title renders; then run the link-predecessor flow to a completed row and assert success.

### Test inventory touching these paths

- `packages/web/test/session-pull-retire.test.ts:235–290` — the walk drops the done float; series-end stamp.
- `packages/web/test/session-pull-deletion.test.ts:191–250` — post-forget walk retires rows; probe-before-walk.
- `packages/web/test/sync-pull-full-replace.test.ts:55–82` — F3 atomic swap invariant.
- `packages/web/test/sw-done-action.test.ts:18–66` — PWA reminder Done lane (PWA-only; not the platform webapp).
- `packages/core/test/items.test.ts:304` — show resolves prefixes / rejects unknown (`no item matches`).
- `packages/web/test/session-pull-delta.test.tsx`, `session-pull-progressive.test.tsx`, `dead-letter-chip.test.tsx` — delta walk, chunk applies, dead-letter copy.
- Commands: `npm test` (root, all workspaces); web = `npm run test -w @tada/web` (vitest); core = `npm run test -w @tada/core` (tsx --test); `npm ci` first in a fresh worktree.

## Bottom line

The operator's modal is not a sync bug — it is the designed retirement pipeline colliding with the webapp's fact-only history rendering: the Task row is deleted from the replica (full-walk absence reconciliation, replica.ts:577–604; delta `vanished`, replica.ts:450–472 → sync-store.ts:529–568) while the timeline keeps rendering the completed row from the Event fact under the SAME uid (session-lane.ts:423–470 → TimelineView.tsx:523/405), and tapping it runs core's `show` against a store that no longer holds the uid (resolve.ts:39 → ItemDetail.tsx:359 `String(q.error)`). F3 (8c055bf) fixed the transient empty-replica variant; this is the permanent-absence variant. The desktop lane has the mirror-image defect: done never converts (live `status:'confirmed'` amend, mapping.ts:70 via tada-store.ts:224–248), and the drain handler's entity-before-fact lane order (drain.py:1240–1241) breaks the fact-BEFORE-retire contract that both the schema (task.yaml:153–156) and the importer reference implementation (translate_entities.py:107–131) require.
