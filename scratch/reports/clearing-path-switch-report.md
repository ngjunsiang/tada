# tada#11 clearing-path switch — implementation report (feat/clearing-path-switch)

Base: tada main `b05e586` (server-code strip merged). Spec:
`scratch/specs/clearing-path-switch-spec.md`. NO api-side changes, no file
deletions, no push/merge — work committed on `feat/clearing-path-switch`
only; the parent deploys after the api#119 restart.

## 1. What shipped (surface by surface)

### appkit (commit `bfb1f8a`)

- `types.ts`: `DrainOp` gains `'remove'`; NEW `RelationRemoveRecord` (closed
  3-field payload `{relation_type, source, from_target}`);
  `FactLaneRecord = FactDrainRecord | RelationRetargetRecord |
  RelationRemoveRecord`.
- `session/outbox.ts` (A1): `buildRelationRemoveEffect(appId, {uid, version,
  source, fromTarget})` — validation mirrors buildRetargetEffect (non-empty
  strings; version an integer ≥ 0; no day input); deterministic uuid
  `<uid>::note::v<N>::remove` (literal `v0` for version-less import-era
  heads); record `Relation`/`remove`; NO replicaKeys (the retarget
  precedent — an edge op has no view of its own). `validateEffectShape`
  accepts the Relation/remove fact-op shape (and still rejects everything
  else). Builder docstrings reworded: the clear no longer routes through
  buildLiveNoteEffect; an empty description remains a wire-valid legacy
  mint.
- `drain.ts` (A3): fact-source validation accepts `Relation` with
  `op:"retarget"` OR `op:"remove"` (anything else still fails the run
  loudly); `toDrainRecord` keeps the record's own op for Relation records
  (the tada#8 op-keep, extended).
- `drain-order.ts`: a remove's `source` rides the topological references —
  a PENDING head's mint drains before its remove in the same batch (never
  its `from_target`, which is only deleted — the retarget precedent).
  Pinned by a test. (Deviation note 1.)
- NEW `session/note-clear.ts` (A4, `provisional(2026-12-31)` pin
  implemented as specified): `NoteClearEntry {uid, version, headRef}`,
  `noteCleared(entries, uid, version)` (version ≤ entry.version
  disqualifies), `postClearVersion` (clearedVersion + 1 | null — the
  re-add rule), `edgeGateDisqualifies` (the §6 gate: `soil_` uuid + v ≥ 1
  + no `contained_by → core_<uid>` edge; optimistic internal-uuid rows and
  v0 rows NEVER disqualified), generic over the minimal
  `{uuid, relations?, metadata?}` row interface. Exports wired through
  `session/index.ts` + `src/index.ts`.

### web (commit `5d666b2`)

- `session-idb.ts` (W4): the `note-clears` object store (keyPath uid),
  `SESSION_DB_VERSION` 1 → 2 (in-place upgrade; the store-less self-heal
  check covers the new store), `getNoteClears`/`putNoteClear`.
- `session-lane.ts`:
  - W1: the `noteEffectsFor` clear branch (head non-blank + trimmed notes
    `''`) → build the remove effect (source = `head.uuid` — the web
    replica's row uuid IS the read-through-remap ref idiom; fromTarget =
    the entity ref) + stash the registry entry; NO supersede, NO empty
    successor, NO optimistic Note row. `enqueueEffects` pops the stash
    AFTER the journal write — an enqueue failure leaves NO registry entry,
    so the clear re-decides on the next put (deviation note 2: the upsert
    deliberately does not happen at decide-time — a decide-time upsert +
    failed enqueue would strand a silenced head with nothing queued to
    remove the edge, a lost clear).
  - W2: the re-add rule — head null + notes non-blank → version =
    `postClearVersion(...) ?? 1`; post-clear mints carry
    `supersedes = entry.headRef` (the deterministic-uuid corruption guard).
  - W3: `noteHeadRowFromRows` applies BOTH disqualifiers to every idiom
    match: the §6 edge gate + the registry predicate.
  - W4: the registry loads at lane init (`noteClearsReady`, awaited by
    `sessionPull` and the decider), mirrors into a module copy that backs
    every (synchronous) head resolution, and resets with
    `resetSessionLane`.

### electron (commit `d1b196b`)

- `notes-lane.ts`:
  - E1: `onPut`'s clear branch mirrors W1 — enqueue the remove record
    (source via `globalRefOf`, from_target via `entityRefOf`), then upsert
    the registry entry (queue write FIRST: a queue failure leaves the
    registry clean so the clear retries), NO optimistic Note row, NO empty
    successor. v0 clears for import-era heads (uuid `<uid>::note::v0::remove`).
  - E2: the re-add rule mirrors W2 (`postClearVersion(...) ?? 1`,
    `supersedes = entry.headRef` when post-clear).
  - E3: `noteHeadRowFromRows` takes the surface's registry copy (default
    `[]` for bare calls) and applies both disqualifiers.
  - E4: registry persistence at `app_local/note-clears.json` via the lane's
    localStore (the note-facts/note-effects family), loaded in `load()`.
  - Module header rewritten — the tada#11 park note is gone; the store
    family, decider, and queue docs describe the switch.
- `tada-store.ts`: the two notes-lane docstrings reworded (no
  empty-successor wording left on the desktop lane).

## 2. Gates

- **G1** — full `npm test` from the worktree root: **exit 0**. Suites in
  order: core 90 → adapters 48 → appkit 187 → shell-template 46 → electron
  152 → web 592.
- **G2** — `npm run typecheck -w @tada/web` exit 0; `npm run build` exit 0;
  `npm run build:webapp` exit 0.
- **G3** — per-suite counts vs the spec baselines:

  | suite | baseline | actual | delta |
  |---|---|---|---|
  | core | 90 | 90 pass / 0 fail | unchanged |
  | adapters | 48 | 48 pass / 0 fail | unchanged |
  | appkit | 174 + new | 187 pass | **+13** (builder 1, note-clear.test.ts 8, drain-facts 4) |
  | shell-template | 46 | 44 pass + 2 pre-existing skips | unchanged |
  | electron | 145 + new | 152 pass | **+7** (2 EMPTY-successor pins rewritten in place; gate fixtures reconciled; 5 new + 1 replaced decider test + registry persistence + pull convergence) |
  | web | 588 + new − reconciled | 592 pass | **+4** (clear pin rewritten in place; +re-add, +§6 gate unit, +registry seam, +idb round-trip; metadata-idiom read test reconciled in place) |

- **G4** — dist-webapp entry: **`assets/index-wY20QCiP.js`** (the switch is
  in the bundle; the parent deploys after the api#119 restart, amended-P10
  order).
- **G5** — NO api-side changes; no file deletions; explicit-path `git add`
  only; commits on `feat/clearing-path-switch` only (`bfb1f8a` appkit,
  `5d666b2` web, `d1b196b` electron, plus the E2E + this report); no
  push/merge; writes sectioned; npm install needed no cache-verify fallback
  (first `npm install --no-audit --no-fund` exited 0).

## 3. T4 — old-semantics pins reconciled (report-tada8 appendix list)

- `packages/web/test/write-lane.test.ts` (the EMPTY v2 pin) → rewritten:
  the clear enqueues `<uid>::note::v1::remove` (closed payload, drained
  `soil_` source, pending internal from_target) + the registry entry lands
  after the journal write + NO Note fact anywhere + a repeat clear-put
  decides nothing.
- `packages/web/test/live-note-read.test.ts:223` ("a blank head means no
  notes (P2)") → **verified UNCHANGED and passing**: a legacy empty
  successor (v2 WITH its edge) still reads as no notes — the read
  semantics stand; only the WRITE path changed.
- `packages/appkit/test/session.test.ts:1496` → shape pins kept; comments
  retitled: an empty description stays a valid legacy mint, the clear path
  no longer routes there.
- electron "EMPTY successor" assertions (`notes-lane.test.ts` decider +
  `tada-store.test.ts`) → rewritten to the remove-effect + registry pins
  (both also pin the ABSENCE of any `description: ''` Note record).
- Builder docstrings (`outbox.ts` ×2, `session-lane.ts:631` region) →
  reworded to the amended P2.
- E2E (`scratch/e2e/drain-notes-carrier-e2e.py`): NO clearing assertions
  before; now carries the tada#11 clearing leg (see §4).

## 4. E2E extension (written + committed only — never executed)

`scratch/e2e/drain-notes-carrier-e2e.py` gains the clearing leg (fresh uid
`e2e-clear-1`, inserted before the byte-count summary): task create → note
v1 → the Relation/remove record (client-shaped: soil_ source, core_
from_target) → mapped, edge GONE, the note fact STILL LIVE
(`superseded_by IS NULL`, text + version intact), the scoped `/mg` fact
read surfaces the note with NO `contained_by` edge (what the §6 gate +
registry read blank) → replay `duplicate`, still no edge → re-add v2 mint
fresh (the deterministic-uuid guard) → second clear at the NEW N. Syntax
checked (`py_compile`), never run against any server — the parent runs it
post-restart.

## 5. Deviations / notes for review

1. **drain-order.ts** treats a remove's `source` as a topological
   reference (pending head mint → then its remove, in-batch). Beyond the
   letter of the spec (which pins ordering only for §4d retargets), but the
   direct retarget precedent: same resolver contract, same in-batch window.
   Without it the remove still converges (the server defers an unresolvable
   source and the record re-emits), so this is a one-round-trip
   optimization with a test pin — flagged for ratify-by-diff.
2. **Registry-upsert ordering (web)**: the spec's W1 reads "enqueue the
   remove effect + upsert the registry entry"; this lands the upsert AFTER
   the journal write (an `enqueueEffects` stash pop), not at decide-time.
   Rationale: a decide-time upsert plus an enqueue failure would strand a
   registry entry with nothing queued to remove the edge — the head would
   be silenced locally AND the retry silenced (the clear lost forever).
   With enqueue-first, every crash window converges: effect-without-entry
   re-decides (idempotent deterministic uuid); entry-without-effect is
   unreachable. The electron lane already had enqueue-first naturally
   (its queue write precedes the registry write).
3. **Electron head-idiom fixtures**: two pre-existing tests seeded drained
   v1/v2 rows WITHOUT relations; under the §6 gate those rows are now
   exactly the cleared shape, so the fixtures gained their edges
   (`target: 'core_u1'`) — realistic (every tada-minted note carries its
   edge until a clear removes it), preserving each test's original intent
   (max-version wins, deterministic tie-break).
4. **The web metadata-idiom read test** ("the metadata idiom resolves when
   the api echoes no relations") reconciled to a v0 row: the gate narrows
   the metadata idiom for DRAINED v ≥ 1 rows (they must show their edge);
   the surviving relation-less forms are v0 rows (import-era + done-phase)
   and optimistic internal-uuid rows. Both surviving forms pinned in the
   new gate tests.
5. The registry entry's `headRef` is the READ-THROUGH-REMAP ref on both
   surfaces (web: the replica row uuid idiom; electron: `globalRefOf`) —
   the re-add's `supersedes` must name the wire-resolvable ref, and the
   clear test pins the drained (`soil_`) form.
6. `npm test`'s pretest (ensure-built) rebuilt all packages; the counts in
   G3 are from that full-chain run (log kept at /tmp/tada-test-full.log
   during the session, not committed).

## 6. Session state

- Worktree `/home/kureshii/.wt/tada-clearing-switch`, branch
  `feat/clearing-path-switch`; commits `bfb1f8a` (appkit), `5d666b2`
  (web), `d1b196b` (electron), `e2e+report` (scratch). NO push, NO merge,
  main checkout untouched, no deletions.
- Standing handoff for the parent: deploy order is api#119 merge + service
  restart FIRST, then the webapp bundle (`index-wY20QCiP.js`); the E2E
  clearing leg runs after the restart. The registry mechanism carries the
  `provisional(2026-12-31)` pin — Sunday recon ratifies or amends.

## Pre-merge fixes (2027-01-01)

Spec: `scratch/specs/clearing-path-switch-premerge-fixes-spec.md` (operator
ruling 01-01 "keep ruling — fix + ship"; the amended P2 stands). Base
`f306334` + the spec commit `f993b42`. Code + tests: commit `cfb36a3`;
this appendix + the spec's "01-01 amendments": the following commit. NO
api-side changes, no file deletions, no push/merge, no branch/worktree
operations.

### F1. The edge gate trusts only SERVER-READ relations

- `packages/appkit/src/session/note-clear.ts` `edgeGateDisqualifies`:
  new second check — `false` unless `Array.isArray(row.relations)`.
  Order: `soil_` prefix → relations is an array → v ≥ 1 → edge absent.
  `relations: undefined` (an optimistic row, or one merely re-keyed by
  drain feedback — `replica.ts` `rowToRecord` copies the field only when
  the server answer carried it) now reads as "not read yet", never
  "no edge". The walked server-cleared shape is `relations: []` and still
  disqualifies. Module doc's edge-gate bullet + the function doc amended.
- Defect reproduced on the as-built sources: `noteHeadRowFromRows`
  returned null for a `soil_` v1 row with no `relations` key (web:
  `expected undefined to be 'soil_synced'`; electron: same shape) — the
  just-synced note hidden until the next pull.

### F2. The re-add version floor no longer depends on the cleared-list

- `note-clear.ts`: NEW `latestNoteRow(rows, uid)` — among the §6-idiom
  matches (`contained_by → core_<uid>` OR `metadata.task_source_id ===
  uid`) the highest `note_version`, ties on the larger
  `${updated_at ?? ''}${uuid}` (the head resolvers' own order), BOTH
  disqualifiers IGNORED (a cleared row stays live and pulled). Null when
  none match. `NoteClearRow` gains `updated_at?: string | null`.
- web `noteEffectsFor` (`packages/web/src/lib/session-lane.ts`): rows
  read ONCE (`replica.all()`), head via `noteHeadRowFromRows(rows, uid)`;
  `version = Math.max(postClearVersion ?? 1, noteVersionOfRow(latest) + 1)`
  when a latest row exists, else `postClearVersion ?? 1`; `supersedes` =
  the cleared entry's `headRef` when an entry stands, else the latest
  row's `uuid`. Docstring updated.
- electron `onPut` (`packages/electron/src/notes-lane.ts`): the same
  over `this.rows`; the `supersedes` fallback =
  `await this.globalRefOf(latest.uuid)` (read-through-remap — a drained
  `soil_` uuid has no remap entry, so it passes through as-is). The
  module header's decider paragraph updated.
- Defect reproduced on the as-built sources: with the list lost and a
  walked cleared v2 row in the store, the re-add minted v1
  (`<uid>::note` — `NO colliding v1 mint`), colliding with the live,
  unlinked v1. Now v3.

### Tests (every case from the spec)

| file | before → after | added |
|---|---|---|
| appkit `test/note-clear.test.ts` | 8 → 12 | the gate regression pin (`relations` undefined → false, even for a `soil_` v3 row; walked `[]` → true; with the edge → false; walked v0 with `[]` → false); `latestNoteRow` ×3 (highest version incl. an edge-less cleared row, both idioms; ignores non-matching rows + null when none; the tie rule) |
| web `test/live-note-read.test.ts` | 8 → 9 | a feedback-only row (`soil_` uuid, v1, no `relations` key) is still the head |
| web `test/write-lane.test.ts` | 55 → 56 | re-add with an EMPTY cleared-list after a server-side clear (walked row, `relations: []`, v2) mints v3, `supersedes` = that row's uuid |
| electron `test/notes-lane.test.ts` | 23 → 25 | the same two shapes; `supersedes` = the read-through-remap ref |

The `row()` fixture helper in the appkit file gained two optional fields
(`taskSourceId`, `updatedAt`) so the `latestNoteRow` cases can express
the metadata idiom and the tie key.

### Reconciled fixtures (server-cleared rows modelled WITHOUT a relations array → `relations: []`)

Exactly four. Each is a fixture whose intent is "the server walked this
row and its edge is gone"; the reconcile changes the MODEL, not the
assertion, and each still passes under the as-built gate too:

1. appkit `packages/appkit/test/note-clear.test.ts` — the
   `'no relations at all'` assert (`row({ withEdge: false })` →
   `row({ relations: [] })`).
2. web `packages/web/test/live-note-read.test.ts` — the `soil_cleared`
   fixture in "a drained v>=1 row without the contained_by edge is NOT a
   candidate".
3. electron `packages/electron/test/notes-lane.test.ts` — the `cleared`
   (`soil_v2`, "relations omitted — the edge was removed") fixture in the
   same-titled gate test.
4. electron `packages/electron/test/notes-lane.test.ts` — the `gateOnly`
   (`soil_gateonly`) fixture in "pull convergence with cleared rows".

Every suite was swept for other relation-less drained rows: none depends
on the gate (the rest are v0 rows, edge-bearing rows, optimistic
internal-uuid rows, or rows pruned before any head resolution). No
existing test failed for a reason outside the reconcile clause.

### Pin-bite check (the new tests fail on the as-built sources)

- appkit, in a `/tmp` copy (reverting the module alone breaks the barrel
  build): the as-built module fails the undefined-`relations` pin
  (`actual: true, expected: false`); the HEAD test file against the fixed
  module fails on exactly the one reconciled assert.
- web + electron, with the five source files temporarily written back to
  `HEAD` (restore trap-protected, byte-identical restore verified by
  `cmp`, appkit rebuilt after): electron 23 pass / 2 fail (both new);
  web (two files) 63 pass / 2 fail (both new). Every reconciled fixture
  passed in both regimes.

### Gates

- `npm test` — **exit 0**; `npm run typecheck -w @tada/web`, `npm run
  build`, `npm run build:webapp` — **exit 0** each (exit codes captured
  per command, never read off a pipe). A pre-change baseline on the same
  tree reproduced the stated counts exactly.

  | suite | baseline | now | delta |
  |---|---|---|---|
  | core | 90 | 90 pass | unchanged |
  | adapters | 48 | 48 pass | unchanged |
  | appkit | 187 | 191 pass | +4 |
  | shell-template | 44 pass + 2 skips | 44 pass + 2 skips | unchanged |
  | electron | 152 | 154 pass | +2 |
  | web | 592 | 594 pass (46 files) | +2 |

- dist-webapp entry: **`assets/index-D-TxRFTS.js`** (was
  `index-wY20QCiP.js` before these fixes; anchored
  `/apps/tada/assets/index-D-TxRFTS.js`, SW build stamp
  `2e5dfef327b7`). The minified bundle carries the new gate
  (`startsWith("soil_")||!Array.isArray(…)||…<1`). This supersedes the
  bundle name in §6's handoff.
- node_modules was present; no install ran.

### Notes for review

1. **Barrel exports (not named in the spec, mechanically required)**:
   `latestNoteRow` is exported through
   `packages/appkit/src/session/index.ts` and `packages/appkit/src/index.ts`
   — the deciders import via those barrels, and without the export
   neither surface builds. Two one-line additions in the module's
   existing export blocks.
2. **`noteVersionOf` in the spec's formula** reads as the appkit module's
   `noteVersionOfRow`; the deciders call that name (each surface's local
   `noteVersionOf` is its identical twin).
3. **`latestNoteRow` has no kind/type filter** — the spec defines the
   match by the §6 idioms alone and `NoteClearRow` carries no kind/type —
   so the web decider passes every replica row. Non-Note rows carry
   neither idiom in practice (`task_source_id` is written only onto Note
   metadata; entity relations are `recurrence_of`/`follows_from`), and a
   version-less match could not lower the floor below 1.
4. **The tie key's mixed null/stamp comparison** is lexicographic on the
   concatenation, as specified and as the head resolvers already behave:
   a same-version row WITHOUT `updated_at` keys on its uuid alone, which
   sorts ABOVE a stamped row (`s` > `2`). It cannot move the version floor
   (same version either way) — only which uuid becomes the `supersedes`
   fallback. Pinned for the unambiguous facets only (later stamp wins;
   equal stamps → larger uuid; both unstamped → uuid).
5. **Wording now imprecise but not wrong, left untouched (outside the
   spec)**: the head-resolver docstrings on both surfaces (web
   `noteHeadRowFromRows`; electron module header + `noteHeadRowFromRows`)
   and the comment at web `live-note-read.test.ts:251` describe the gate
   as "a drained v≥1 row lacking the edge" without the server-read
   qualifier. Correct for every walked row; candidates for a follow-up
   wording pass.
6. vite's standard ">500 kB chunk" advisory prints on `build:webapp`
   (the entry chunk is 633 kB) — advisory only, exit 0.
