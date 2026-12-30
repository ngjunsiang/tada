# tada#8 implementation report — STOPPED at Part 1 (blocker, per pin)

**Verdict:** the slice was stopped BEFORE any code change, per the spec pin
("the P2 amendment is RATIFIED — do not re-litigate, stop and report if
unimplementable"). Part 1 — the owed appkit clearing-path switch to the
P2-amended relation-removal — is **unimplementable as specified** against the
live server surface under the "NO api changes" pin. Part 2 (desktop parity)
was not started: its spec'd write path ("the same effects the webapp lane
produces: mint/supersede/**relation-removal** per decider") inherits Part 1's
blocked leg, and building it on the retired empty-successor semantics would
re-litigate the amendment by implementation.

Branch `feat/tada8-notes-parity` (off main `0fa6fb6`) carries this report as
its only commit. No source files touched; main checkout untouched.

## 1. Where clearing actually lives (spec's first grep, answered)

The contract header names the owed path "`store.ts`/`drain.ts`"; those appkit
files contain **no clearing code** (verified by grep: `store.ts` mentions
notes only in a migration comment, `drain.ts` only in fact-lane docs). The
sole clearing implementation is the **webapp decider**:

- `packages/web/src/lib/session-lane.ts:635-652` — `noteEffectsFor`: notes
  cleared + head exists → `buildLiveNoteEffect(..., description: '')` with
  `supersedes: head.uuid` — the supersede + empty-successor mint. Called from
  the create/edit dispatcher (session-lane.ts:345); no other caller, no other
  mint site (`buildLiveNoteEffect` is appkit's builder,
  `packages/appkit/src/session/outbox.ts:415`).

The spec's "the api fact lane already accepts relation ops" premise is what
fails — see below.

## 2. Blocker A — no wire op for relation removal (deployed surface)

The deployed api **is** the memogarden-api working tree at main `2ea5079`
(`memogarden.service` ExecStart → `%h/memogarden/memogarden-api`; tree clean).
The drain fact lane's Relation surface:

- `api/handlers/drain.py:1098-1105` — `_validate_relation_record` accepts
  ONLY `op == "retarget"` ("relation records support only op 'retarget'");
  anything else is a per-record terminal `rejected`.
- `drain.py:262-267` — `_RELATION_PAYLOAD_FIELDS` closed set
  `{relation_type, source, from_target, to_target}`, **all four required
  non-empty strings** (`:1119-1122`). No optional `to_target` handling
  anywhere.
- `drain.py:1194-1229` — `_process_relation_record` is a MOVE: delete the
  from-edge, then **always insert the to-edge** via `create_relation`. It
  cannot express removal (retargeting the note to itself was traced: it would
  mint a note→note self-edge).
- Exhaustive relation-delete inventory across api + system: exactly three
  `DELETE FROM system_relation` sites — drain's retarget from-edge (paired
  insert), reconcile.py:686 (`unreconcile` — `reconciled_by` kind, stmt
  rows), reconcile.py:1239 (`stmt.unexplain` — `explained_by` kind, stmt
  rows). None touches tada's `contained_by` note→entity edges.
- Nothing after `38759f5` changed the grammar (`55caaac` satellite keys,
  `2e867fc` tada#10 defer — neither adds ops). Facts are create-only on this
  lane (`_FACT_OP = "create"`); `mark_superseded` requires a successor (the
  amendment text itself cites the `superseded_by IS NULL` filter as
  obstructing retirement); fact metadata is immutable post-mint.

**Consequence:** a client emitting any removal-shaped record (new op, or
retarget minus `to_target`) gets `rejected` on every flush — clearing becomes
a terminal dead letter (P10's documented loud-fail posture, but strictly
worse than today's behavior). A local-only edge drop is not durable (the
server edge survives; other clients keep the note) — that fails the slice's
own durability scope.

## 3. Blocker B — independent: the §6 read does not converge on unlink

Even with a hypothetical delete op, the pinned head read matches candidates
by the edge idiom **OR the metadata idiom**:

- `packages/web/src/lib/session-lane.ts:585-603` — `noteHeadRowFromRows`:
  `byEdge = contained_by → core_<uid>` OR `byMeta = metadata.task_source_id
  === uid` (contract §6, unamended).

After a server-side unlink, the cleared note's immutable
`metadata.task_source_id` still matches → the unlinked note **remains the
head** → cleared notes reappear on the next pull. The create-only fact lane
cannot amend the metadata away. Clearing therefore also needs a §6
read-idiom amendment (e.g. "a pulled row whose `relations` array lacks the
matching edge is not a candidate" — optimistic rows, which carry no
`relations`, keep resolving via metadata so the mint→read window survives) or
a server-side marker. That is a contract change the 12-30 ratification did
not make — not mine to invent.

## 4. Rest of the slice checklist (recon completed, for the next session)

- `scratch/e2e/drain-notes-carrier-e2e.py`: **no old empty-successor or
  clearing assertions** (grep over clear/empty/description — it covers mint,
  supersede, retarget, edge grammar, adopt, defer ledger only). Nothing to
  update there for Part 1.
- Old-semantics pins that will need reconciliation when unblocked:
  - `packages/web/test/write-lane.test.ts:1001` — "edit with notes cleared:
    supersede + mint an EMPTY v2 (P2)".
  - `packages/web/test/live-note-read.test.ts:223` — "a blank head means no
    notes (P2)".
  - `packages/appkit/test/session.test.ts:1496-1524` — builder P2
    empty-successor shape test.
  - Docstrings/comments pinning it: `outbox.ts:397,424` (builder input
    validation strings), `session-lane.ts:631` (decider docstring),
    `notes-carrier-tada-build.md` §B6/§D (build spec, pre-amendment).
- Part 2 recon (tada#8 proper, for whoever lands it): issue #8's facts
  confirmed — `packages/electron/src/mapping.ts` `itemToTaskPayload`
  (:101-128) carries no notes field; desktop notes reach the server only via
  the fact-feeder done-conversion lane
  (`packages/electron/src/fact-feeder.ts` `translateSnapshotEntry` :186-245);
  no live-head read on desktop. All client pieces for the non-clearing legs
  (mint/supersede/retarget builders, drain fact lane, read idioms) exist in
  appkit and are live-surface — only the clearing decider leg is blocked.

## 5. Paths forward (decision belongs to the parent/operator)

1. **Api slice first (recommended):** a Relation `remove` op (payload
   `{relation_type, source, from_target}`; existence-based idempotency
   mirroring retarget — `mapped` when deleted, `duplicate` on replay-absent;
   the unexplain raw-SQL precedent generalized), plus the §6 read refinement
   + tests. THEN this slice lands Parts 1+2 exactly as specced — no re-shape
   needed, the amendment stays intact.
2. **Operator re-rules clearing** to something the live surface can express
   (e.g. keep empty-successor as a transitional semantic): Part 1 collapses
   to a contract-doc note; Part 2 proceeds with the current decider.
3. Ship desktop parity now with the current (empty-successor) decider plus a
   pinned TODO — explicitly re-litigates the ratified amendment by
   implementation; **not taken** without a ruling.

## 6. Session state

- Worktree `/home/kureshii/ngjunsiang/tada-wt-notes-parity`, branch
  `feat/tada8-notes-parity`, base `0fa6fb6`; `npm ci` run (exit 0),
  node_modules installed for the follow-on session; `npm test` NOT run (no
  code change to gate). awt claim left ACTIVE for the follow-on decision.
- No kills, no deletions, no deploy, no push; api/system repos read-only;
  main tada checkout read-only.
