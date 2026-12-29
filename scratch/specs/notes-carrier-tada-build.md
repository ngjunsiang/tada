# Build spec — tada web: Note-fact carrier (tada#7)

You are building the client half of the tada notes-carrier lane. Read
`scratch/specs/notes-carrier-contract.md` (same directory) FIRST — it is
the pinned contract — then `scratch/reports/notes-carrier-recon-tada.md`
(file:line anchors for everything below, verified against `main` @
`4a9862e`). This spec adds implementation anchors, tests and process
rules. Where it and the contract disagree, the contract wins; report it.

## Ground rules

- Work ONLY inside the worktree `/home/kureshii/.wt/tada-note-carrier`
  (branch `feat/note-fact-carrier`; `node_modules` is already installed).
  Use absolute paths or `git -C`. Never touch `~/ngjunsiang/tada`.
- NO deletions of any kind: no `rm`, no `git clean`, no `git checkout --
  <file>`, no `git reset`, no `git stash`. No `kill`/`pkill`. No installs.
- Do NOT modify `packages/electron` (separate lane, P9 — out of scope) and
  do NOT package or deploy anything. Do not edit files under `scratch/`.
- House style: match the surrounding code’s comment density and idiom
  (comments explain WHY and cite schema/anchor lines the way the lane
  already does, e.g. `task.yaml:153–156`). The memogarden schemas are NOT
  in this repo — cite them by path only, never copy them in.
- Commit in the worktree as you go (`git -C <worktree> add <paths>` then
  `commit -m "type(scope): summary (tada#7)"`, body with rationale + test
  tally). Do NOT push or merge — the parent does that after review.

## Read before writing

- `packages/appkit/src/session/outbox.ts`: uuid helpers :134-140; the
  fact-type guards :158-163, :195-200, :272-277; `buildFactPairEffect`
  :314-392; optimistic replica writes :554-573; flush + wire body :619-649;
  settle :677-735; `effectIdOf` :923-928; `validateEffectShape` :930-987.
- `packages/appkit/src/session/types.ts` :31-61 (ReplicaRecord),
  :311-330 (effect union) · `packages/appkit/src/types.ts` :57-99
  (DrainRecord, FactDrainRecord) · `packages/appkit/src/drain-order.ts`
  (topological order + tie-break).
- `packages/web/src/lib/session-lane.ts`: `taskPayload` :142-159;
  `relationsOf` :186-191; `translateMutation` :256-372 (create :287-304,
  edit :308, retire :321-331, fact pair :341-347, order pins :349-365);
  `factPairForEntry` :383-423; `snapshotsFromFacts` :465-512;
  `noteTargetEventUuid` :529-553.
- `packages/web/src/lib/mg.ts` :235-281 (`entityToItem` drops notes) ·
  `sync-engine.ts` :293-294 (translate → enqueue), :341 (flush) and the
  pull/projection path · `fact-backed.ts` :94-112 · `optimistic.ts` :92.
- `packages/core/src/commands/items.ts` :203-223 (local edit stores notes —
  unchanged), :31, :73.

## Changes

### A. appkit

1. `liveNoteInternalUuid(uid, version)` beside `noteInternalUuid` —
   `<uid>::note` for version 1, `<uid>::note::v<N>` otherwise (P1) —
   exported wherever `noteInternalUuid` is.
2. Types: `DrainRecord.op` gains `'retarget'`; fact payloads gain optional
   `supersedes`; relation entries gain optional
   `target_type: 'item' | 'entity'`.
3. One builder for a standalone live-note record and one for a retarget
   record, both produced through a single new outbox effect kind (suggested
   name `fact-op`) whose records are fact-lane records. Requirements:
   `validateEffectShape` accepts exactly these shapes and still rejects
   everything it rejects today; the payload-collision guards still apply;
   the optimistic replica row written at enqueue carries `metadata`
   (`task_source_id`, `note_version`) so the metadata idiom resolves before
   the api echoes edges; settle/remap treats the records like fact-pair
   records (`global_uuid` is `soil_`-prefixed).
4. `drain-order.ts`: the dependency extractor must treat
   `payload.relations[].target`, `payload.supersedes`, and a retarget’s
   `payload.source` / `payload.to_target` as references (contract §4d).
   A reference to a record that is not in the batch must not block the sort.

### B. web — translation (`session-lane.ts`)

5. `notesHeadFor(uid)` per contract §6, reading the replica (edge idiom
   first, metadata idiom fallback, head = max `note_version`).
6. A note-effect decider used by BOTH the create path and the edit path
   (generic over Task and Recurrence — both drain as entities):
   no head + non-blank notes → mint v1; head text equals the trimmed
   notes → NO effect; head differs → supersede + mint v(N+1) carrying
   `supersedes` = the head’s ref (its replica `uuid` when drained, else its
   internal uuid); notes cleared → supersede + mint an EMPTY v(N+1) (P2).
   The contained_by target is the entity ref via the lane’s existing
   address resolution (`core_<uid>` when known, else the internal uid),
   `target_type: 'entity'`.
7. Conversion (`factPairForEntry` callers — done and plain-item cancel):
   make the Note half optional. Non-blank live head → Event half only +
   a retarget effect (source = head ref, from_target = the item’s entity
   ref, to_target = the Event’s internal uuid, internal uuid
   `<uid>::<day>::note::retarget`). No live head → today’s behavior,
   byte-identical. Template cancel (amend only) is unchanged.
8. Order pins: effects-array order AND wire order must be
   `[note mint(s), Event pair, retarget, retire]` — a same-batch note mint
   precedes its retarget; the retire stays last. Extend the existing
   wire-order assertion pattern in `write-lane.test.ts`.

### C. web — read

9. Live items must show notes from the fact head: `entityToItem` never
   maps notes, so `item.notes` is always `undefined` for session-lane rows
   today. Find the pull/projection seam where session-lane entities become
   `Item`s and enrich `notes` from `notesHeadFor(uid)` (blank head →
   undefined). Keep the optimistic draft behavior (`optimistic.ts:92`)
   intact so an edit shows instantly. Do not change done-row resolution
   (`snapshotsFromFacts` / `noteTargetEventUuid`) — a retargeted note must
   resolve through idiom 1 with no change there; pin that with a test.

### D. Tests

- appkit `test/session.test.ts`: uuid helper; builder shapes;
  `validateEffectShape` accept/reject; dependency extraction incl. the
  out-of-batch reference; settle/remap of the new records.
- web `test/write-lane.test.ts`: the decider matrix (v1 mint, same-text
  no-op, supersede+mint, clear → empty successor, create-with-notes);
  conversion with a live head → no Note half + retarget; conversion without
  → unchanged pair; the wire-order pin above.
- web read tests (alongside `fact-backed-retired-items.test.ts`): a pulled
  Note fact with a `core_`-target `contained_by` edge populates
  `item.notes`; a superseded lower version loses to the head; a blank head
  → no notes; metadata-idiom fallback when `relations` is absent.

## Verification you must run and report

From the worktree root: `npm test` (runs the build-if-missing pretest and
every workspace), `npm run typecheck -w @tada/web`, and
`npm run build:webapp -w @tada/web` (prove the bundle builds — do not
package or deploy it). All must pass. Quote the per-workspace totals
verbatim. There is no lint. If something fails and you cannot fix it within
scope, stop and report — do not weaken a test to get green.

## Report (your final message; the parent verifies every claim by diff)

1. Files changed with line anchors, one line per change.
2. Tests added (names) + per-workspace totals verbatim.
3. Deviations from the contract/spec, each with the reason.
4. Anything you could not verify (in particular: that the replica pull
   returns live Note facts under the session client’s fact filters).
