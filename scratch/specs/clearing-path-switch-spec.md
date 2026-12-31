# Spec: tada#11 clearing-path switch — relation-removal clear (feat/clearing-path-switch)

Governing: RATIFIED amended P2 (contract header, commit 82a4838,
scratch/specs/notes-carrier-contract.md): clear on an UNCOMPLETED task =
delete the note→task `contained_by` edge — NO empty successor; the note
FIELD is app-side only; post-completion clearing isn't offered. Also:
tada#11 (Blocker A/B analysis), api#119 (the wire op this switch emits;
branch feat/drain-relation-remove, pending merge+deploy — grammar
{relation_type, source, from_target}, verdicts mapped /
duplicate-no-write / rejected / defer). Base: tada main `b05e586`.

## Semantics being switched

Today (both surfaces): clearing notes = supersede + mint an EMPTY
successor (the generic differ branch). Switch: head non-blank + new
notes blank → **remove effect**: a `Relation` record, `op:"remove"`,
payload `{relation_type: 'contained_by', source, from_target}`:
- `source` = the cleared head's read-through-remap ref (the `soil_`
  global when drained, else the pending internal uuid).
- `from_target` = the entity ref (`core_<uid>` via remap, else internal).
- Deterministic internal uuid `<uid>::note::v<N>::remove` where N =
  the cleared head's version (v0 when the head has no version —
  import-era heads). Replay-safe: the same clear replayed answers
  duplicate; clear→re-add→clear gets a new N each time.
- NO Note fact minted; no optimistic Note row written (an edge op has
  no view of its own — the retarget precedent).

## The cleared-registry (shared appkit module, provisional pin)

`provisional(2026-12-31):` the registry mechanism is this session's
design, anchored in the ratified "the note FIELD is app-side only"
sentence; Sunday recon ratifies or amends. It exists because edge
removal alone cannot converge the clear (the relation lane is
delta-silent — the head row's relations refresh only on a full walk)
and because import-era v0 heads have no edge to remove at all:

- Entry: `{uid, version, headRef}` — version = the cleared head's
  version (0 for import-era), headRef = its read-through-remap ref.
- Predicate `noteCleared(entries, uid, version)`:
  `version <= entry.version` disqualifies the candidate.
- Persistence: webapp = session-idb (own object store, e.g.
  `note-clears`, keyed by uid, survives reload); electron =
  `app_local/note-clears.json` via the lane's localStore. Each surface
  owns its store; the appkit module owns the SEMANTICS (entry type +
  predicate + the re-add version rule below).
- Writes: at clear time (upsert the entry); at re-add mint time the
  entry may stay (self-expiring: the new version is higher, the
  predicate never disqualifies it).
- Cross-surface: registry is per-surface; the OTHER surface converges
  via the §6 edge gate below. Divergence window = the relation echo
  lag (full-walk cadence) — accepted, same class as the existing
  "idiom 2 bridges" park note.

## The §6 edge gate (read refinement — tada#11 Blocker B)

In `noteHeadRowFromRows` (web session-lane.ts:585-603) and its electron
translation (notes-lane.ts:119): a candidate row is DISQUALIFIED when
ALL of:
- its uuid is drained (`soil_` prefix — optimistic internal-uuid rows
  keep resolving via metadata, the mint→read window),
- its `note_version` ≥ 1 (tada-minted edge-bearing chain; v0 rows —
  import-era + done-phase — keep resolving via metadata, never
  edge-disqualified),
- its `relations` array lacks `contained_by → core_<uid>` (the edge
  the server deleted).

Cross-surface convergence rides this gate; the registry covers the
LOCAL surface immediately (see above).

## appkit changes

A1. `session/outbox.ts`: `buildRelationRemoveEffect(appId,
    {uid, source, fromTarget})` — validation mirroring
    buildRetargetEffect (non-empty strings; no day input), deterministic
    uuid `<uid>::note::v<N>::remove` (N = version, literal `v0` for
    version-less heads), record = `{internal_uuid, type: 'Relation',
    op: 'remove', payload: {relation_type: 'contained_by', source,
    from_target}}`, no replicaKeys (the retarget precedent). Export it
    beside buildRetargetEffect (session/index.ts + src/index.ts).
A2. `types.ts`: `RelationRemoveRecord` (the closed 3-field payload
    shape) — extend `FactLaneRecord = FactDrainRecord |
    RelationRetargetRecord | RelationRemoveRecord`.
A3. `drain.ts`: `DrainFactSource.collect()` validation accepts
    `Relation`/`remove` records (op-keep in toDrainRecord — the
    tada#8 retarget pattern).
A4. NEW shared module `session/note-clear.ts`: the entry type, the
    `noteCleared` predicate, the §6 edge-gate predicate, and the
    re-add version rule (`postClearVersion(entries, uid) →
    clearedVersion + 1 | null`). Generic over a minimal row interface
    `{uuid, relations?, metadata?}` so both surfaces share it.

## web (packages/web/src/lib/session-lane.ts)

W1. The decider `noteEffectsFor` (:635-652): the clear branch — head
    non-blank + trimmed notes `''` → enqueue the remove effect (A1
    builder) + upsert the registry entry `{uid, version:
    noteVersionOf(head), headRef: head.uuid}` (the web replica's row
    uuid IS the remapped ref idiom) + return. NO supersede, NO empty
    successor, NO optimistic Note row. Non-clear differs branch
    unchanged.
W2. Re-add version rule: head === null && notes non-blank → version =
    `postClearVersion(...)` ?? 1; when post-clear (entry exists),
    `supersedes = entry.headRef`. Covers the deterministic-uuid
    collision (a blind v1 re-mint would collide with the original
    v1's internal uuid → server answers duplicate forever).
W3. `noteHeadRowFromRows`: apply BOTH disqualifiers (the §6 edge gate
    + the registry predicate) to candidates.
W4. Registry persistence: session-idb object store `note-clears`
    (keyed by uid); load at lane init, upsert at clear, reads on every
    head resolution.

## electron (packages/electron/src/notes-lane.ts)

E1. The decider `onPut` (:241-283): the clear branch mirrors W1 —
    enqueue the remove record (A1 builder; source via globalRefOf,
    from_target via entityRefOf) + upsert the registry entry + NO
    optimistic Note row, NO empty successor.
E2. Re-add version rule mirrors W2 (head === null && notes non-blank →
    `postClearVersion(...) ?? 1`; post-clear supersedes =
    entry.headRef).
E3. `noteHeadRowFromRows` (:119): both disqualifiers (edge gate +
    registry).
E4. Registry persistence: `app_local/note-clears.json` via the lane's
    localStore (same store family as note-facts.json /
    note-effects.json).

## Tests

T1. appkit: builder validation + deterministic uuid shapes (vN and v0);
    drain.ts acceptance + op-keep; note-clear predicates (version
    gating, edge gate, postClearVersion).
T2. web: decider clear → remove effect + registry write (no empty
    successor); re-add post-clear versioning + supersedes; §6 gate +
    registry filtering in noteHeadRowFromRows (drained v≥1 without
    edge → not candidate; optimistic + v0 rows still resolve).
T3. electron: onPut clear matrix; registry persistence; pull
    convergence with cleared rows; re-add versioning.
T4. Reconcile the old-semantics pins (report-tada8 appendix list):
    packages/web/test/write-lane.test.ts:1001,
    packages/web/test/live-note-read.test.ts:223,
    packages/appkit/test/session.test.ts:1496-1524, electron
    notes-lane "EMPTY successor" assertions, builder docstrings
    (outbox.ts:397,424 + session-lane.ts:631).

## Gates

G1. Full chain `npm test` from the worktree root, exit 0 (npm needs
    --no-audit --no-fund on this box — system npm 12.2.3 audit path is
    broken; the worktree has no node_modules yet: `npm install
    --no-audit --no-fund`, fallback `npm cache verify` then retry).
G2. `npm run typecheck -w @tada/web` + `npm run build` + `npm run
    build:webapp` all exit 0.
G3. Report per-suite counts (core 90 / adapters 48 / appkit 174+new /
    shell-template 46 / electron 145+new / web 588+new-minus-reconciled
    — actuals reported).
G4. Report the dist-webapp entry hash (the switch DOES change the
    bundle; the parent deploys after the api#119 restart).
G5. NO api-side changes; no file deletions; git add explicit paths;
    commit on feat/clearing-path-switch only; no push/merge; long
    writes sectioned; report = scratch/reports/clearing-path-switch-report.md
    (committed, explicit path).

## E2E (written this slice, RUN by the parent post-restart)

Extend scratch/e2e/drain-notes-carrier-e2e.py with a clearing leg:
edit an item's note → drain → assert the head resolves; clear the note
→ drain → assert the scoped pull shows the note fact still live but
the item's notes read blank (edge removed; the §6 gate + registry do
the filtering). The leg needs the api#119 op deployed — the parent
runs the E2E after the api restart; the agent only writes + commits
the extension (it may syntax-check the file, not execute it against
any server).

## 01-01 amendments (pre-merge fixes)

Spec of record: `scratch/specs/clearing-path-switch-premerge-fixes-spec.md`
(operator ruling 01-01 "keep ruling — fix + ship"). The amended P2 and
every section above stand; where the two blocks below differ from the
as-built wording of "The §6 edge gate" / A4 and W2 / E2, THESE govern.
Implementation record:
`scratch/reports/clearing-path-switch-report.md` §"Pre-merge fixes
(2027-01-01)".

### M1. The §6 edge gate — only SERVER-READ relations count

A candidate row is DISQUALIFIED when ALL of, in this order:
1. its uuid is drained (`soil_` prefix),
2. its `relations` IS an array — read from the server (a replica row
   carries the field only when a server answer did),
3. its `note_version` ≥ 1,
4. its `relations` array lacks `contained_by → core_<uid>`.

`relations` undefined — an optimistic row, or one merely re-keyed by
drain feedback — means "not read yet", NEVER "no edge": never
edge-disqualified. The walked server-cleared shape is `relations: []`.
Optimistic internal-uuid rows and v0 rows stay never-disqualified, as
before.

### M2. The re-add version floor — independent of the cleared-list

A4 gains `latestNoteRow(rows, uid) → NoteClearRow | null`
(note-clear.ts): among the rows matching the §6 idioms
(`contained_by → core_<uid>` OR `metadata.task_source_id === uid`), the
highest `note_version`, ties on the larger `${updated_at ?? ''}${uuid}` —
IGNORING both disqualifiers (a cleared row stays live and pulled, so it
is still in the replica). `NoteClearRow` gains
`updated_at?: string | null`.

W2 / E2, the no-head + non-blank-notes branch, on both surfaces:
- read the rows ONCE (web: `replica.all()`; electron: `this.rows`) and
  resolve the head from that same snapshot;
- `version = Math.max(postClearVersion(...) ?? 1, latest + 1)` when a
  latest row exists, else `postClearVersion(...) ?? 1` — the re-add mints
  past EVERY version the uid ever had, whether or not the cleared-list
  survived (list lost → as built it minted v1, colliding with the live,
  unlinked v1 — a silent mis-save);
- `supersedes` = the cleared-list entry's `headRef` when an entry stands,
  else the latest row's ref (web: its replica uuid — the ref idiom;
  electron: `globalRefOf(latest.uuid)`).

### M3. Tests + gates (amends T1–T3, G3–G4)

- appkit: the gate regression pin (`relations` undefined → false, even
  for a `soil_` v3 row; walked `[]` → true; with the edge → false; walked
  v0 with `[]` → false) + `latestNoteRow` (highest version incl. an
  edge-less row; ignores non-matching rows; null when none; the tie
  rule).
- web: a feedback-only row (`soil_` uuid, v1, no `relations` key) is
  still the head; re-add with an EMPTY cleared-list after a server-side
  clear (walked `relations: []`, v2) mints v3 with `supersedes` = that
  row's uuid. electron: the same two shapes, `supersedes` = the
  read-through-remap ref.
- Reconcile rule: a test modelling a server-cleared row carries
  `relations: []` (the walked shape) — never an absent `relations` key.
- Counts after the fixes: core 90 / adapters 48 / appkit 191 /
  shell-template 44 + 2 skips / electron 154 / web 594; dist-webapp
  entry `index-D-TxRFTS.js`.
