All items are gathered. Here is the full reconnaissance report.

---

# tada recon for Issue #7 (task notes as soil Note facts) — read-only, repo `/home/kureshii/ngjunsiang/tada`, branch `main` @ `4a9862e`

## 1. Outbox effect shapes — `packages/appkit/src/session/outbox.ts`

**Effect union.** The kind union lives in `packages/appkit/src/session/types.ts:311`:

```ts
export type OutboxEffectKind = 'entity-create' | 'entity-edit' | 'fact-pair' | 'entity-retire'
```

and `OutboxEffect` itself at `types.ts:319-330`: `{ kind, idempotencyKeys: string[], records: DrainRecord[], replicaKeys?: string[] }` (replicaKeys "never sent on the wire").

**Bare-fact rejection.** `outbox.ts:87` is the *doc* line on `CreateEffectInput.type` ("Entity type — fact types (Event/Note) are rejected here; use buildFactPairEffect"). The runtime rejection is in `buildCreateEffect`, `outbox.ts:158-163`:

```ts
  if (isFactRecordType(input.type)) {
    throw new AppkitError(
      `entity-create effect cannot carry fact type ${input.type} — facts are immutable; use buildFactPairEffect`,
      'invalid_effect',
    )
  }
```

Identical guards: `buildEditEffect` `outbox.ts:195-200` ("edit effect cannot carry fact type … facts are immutable (§5.2: cancel is a status edit on entities)") and `buildRetireEffect` `outbox.ts:272-277` ("retire effect cannot carry fact type … facts are immutable and are never retired"). `isFactRecordType` = `DRAINABLE_FACT_TYPES = new Set(['Event', 'Note'])` at `packages/appkit/src/types.ts:74-79`. A second enforcement pass runs at enqueue: `validateEffectShape` (`outbox.ts:930-987`) plus the payload-collision guards (`outbox.ts:477-484`).

**`buildFactPairEffect`** — defined `outbox.ts:314-367`; deterministic uuids at `outbox.ts:134-140`:

```ts
export function eventInternalUuid(uid: string, day: string): string {
  return `${uid}::${day}`
}
export function noteInternalUuid(uid: string, day: string): string {
  return `${uid}::${day}::note`
}
```

Exact wire records it produces (`outbox.ts:330-358`):

```ts
  const records: DrainRecord[] = [
    {
      internal_uuid: eventUuid,
      type: 'Event',
      op: 'create',
      payload: eventPayload,
    },
  ]
  ...
      records.push({
      internal_uuid: noteUuid,
      type: 'Note',
      op: 'create',
      payload: notePayload,
    })
```

The Note payload carries the edge (`outbox.ts:344-348`):

```ts
    const notePayload: Record<string, unknown> = {
      data: payloadDataOf(input.note.data),
      metadata: noteMetadata,
      relations: [{ relation_type: 'contained_by', target: eventUuid }],
    }
```

`pairMetadata` (`outbox.ts:370-392`) is builder-owned: it stamps `metadata.source = appId` and `metadata.day = input.day`, and throws if caller metadata conflicts (`outbox.ts:377-388`). Effect ids: `effectIdOf` (`outbox.ts:923-928`) — deterministic `<kind>:<keys.join('|')>` for creates/fact-pairs, unique per edit.

**Order stamps.** *Client order* = journal `seq`, a monotonic counter under IDB meta key `OUTBOX_SEQ_META_KEY = 'outbox-seq'` (`outbox.ts:424`, increment at `506-516`). *Wire order* is computed at flush: `outbox.ts:619` `const ordered = orderRecordsTopologically(queued.flatMap((e) => e.records))` — Kahn's algorithm with tie-break by `(client_created_at, internal_uuid)` (`packages/appkit/src/drain-order.ts:41-43, 53-60`), batch cap `MAX_DRAIN_BATCH_RECORDS = 1000` (`drain-order.ts:12`). The conversion trick: `buildRetireEffect` accepts `clientCreatedAt` (`outbox.ts:241-256` doc, applied at `299`) so an *unstampable-looking* retire sorts AFTER the fact pair — the comments at `outbox.ts:243-252` state "stamping the conversion moment keeps the fact pair FIRST on the wire with the retire LAST (the conversion ordering contract, event.yaml:395–398)".

## 2. Wire shape of the drained request

Built in `OutboxClient._flush`, `outbox.ts:636-649` — this is the serializer (no other transformation; `records` are the journal-stored `DrainRecord`s verbatim):

```ts
      const batchId = this.mint()
      const body = {
        app_id: this.appId,
        ...(this.deviceLabel ? { device_label: this.deviceLabel } : {}),
        batch_id: batchId,
        records: chunk,
      }
      ...
        response = await fetchJson(this.fetchImpl, sessionUrl(base, '/mg/drain'), {
          method: 'POST',
          headers: await sessionHeaders(this.getCsrfToken),
          body: JSON.stringify(body),
        })
```

Top-level keys: `app_id`, `device_label?` ('tada-webapp' in web), `batch_id`, `records`. Per-item keys — `DrainRecord` at `packages/appkit/src/types.ts:57-64`: `internal_uuid`, `type`, `op` (`'create'|'amend'|'retire'`), `payload`, optional `client_created_at`/`client_updated_at`. Fact payloads are the closed shape `FactDrainRecord` (`types.ts:89-99`): `payload = {data, metadata?, canonical_at?, relations?}`; unknown payload keys are rejected server-side; the importer identity rides `payload.data.source_id` (Event) / `payload.metadata.task_source_id` (Note) (`types.ts:81-88`). Response: `{batch_id, results: [{internal_uuid, status, global_uuid?, reason?, via?}]}` (`types.ts:101-123`). Entries are marked `sent` pre-POST (`outbox.ts:627-635`) and settled after the ack (`settle`, `outbox.ts:677-735`).

## 3. session-lane.ts translation — `packages/web/src/lib/session-lane.ts`

**`taskPayload()` — full quote, lines 142-159** (the bug: no `notes` key):

```ts
export function taskPayload(item: Item): Record<string, unknown> {
  const zone = itemZone(item)
  return {
    source_id: item.uid,
    title: item.title,
    kind: item.kind ?? 'task',
    status: item.status ?? 'confirmed',
    start_at: isoOrNull(item.start, zone),
    duration: item.duration ?? null,
    time_zone: zone,
    appear_after: item.appearAfter ?? null,
    notify: item.notify ?? null,
    focus: item.focus ?? null,
    tags: item.tags ?? [],
    recurrence_of: item.recurrenceOf ?? null,
    follows_from: item.followedFrom ?? null,
  }
}
```

**`noteTargetEventUuid()` — full quote, lines 529-553:**

```ts
function noteTargetEventUuid(
  note: ReplicaRecord,
  eventBySourceId: Map<string, ReplicaRecord>,
): string | null {
  const containedBy = note.relations?.find((edge) => edge.relation_type === 'contained_by')
  if (containedBy) return containedBy.target
  const taskSourceId = note.metadata?.['task_source_id']
  if (typeof taskSourceId === 'string') {
    const event = eventBySourceId.get(taskSourceId)
    if (event) return event.uuid
  }
  const inline = note.data['relations']
  if (Array.isArray(inline)) {
    const targets = inline
      .filter((r) => r !== null && typeof r === 'object')
      .map((r) => r as Record<string, unknown>)
    const typed = targets.find(
      (r) => r['relation_type'] === 'contained_by' && typeof r['target'] === 'string',
    )
    if (typed) return typed['target'] as string
    const fallback = targets.map((r) => r['target']).find((t): t is string => typeof t === 'string')
    if (fallback) return fallback
  }
  return null
}
```

Resolution order per its doc (`514-528`): (1) `record.relations` post-F edges, (2) `metadata.task_source_id` matched against walked events' `data.source_id`, (3) legacy inline `data.relations`.

**Every place that builds a drain effect** (all inside `translateMutation`, lines 256-372):
- Task/Recurrence create: `pushEntityEffect` `287-310` → `buildCreateEffect` at **296-304** (minted uids) — payload from `taskPayload`/`recurrencePayload`, relations from `relationsOf` (`186-191`: `recurrence_of` / `follows_from` only).
- Task/Recurrence edit (amend): `buildEditEffect` at **308** — `set: payload` (i.e. `taskPayload(item)`; no notes → the #7 defect), addressing via `addressOf` (`276-286`: clientRef → global uuid → pending internal uuid).
- Task retire: `pushRetireEffect` `321-331` → `buildRetireEffect` at **325-330**, `clientCreatedAt: new Date().toISOString()` (the conversion-moment wire-order stamp, commented `311-320`).
- Event/Note fact pair: `pushFactPair` `341-347` + `factPairForEntry` `383-423` → `buildFactPairEffect` at **412-422**; the Note half (`419-421`): `note: { data: { description: notes }, metadata: { task_source_id: entry.uid }, canonical_at: canonicalAt }` — note this note carries NO explicit `relations` (the builder adds `contained_by`), and it only mints when `notes.trim()` is non-empty.
- Order pins: `done` path `349-353` (pair then retire); plain-item `cancel` `361-365` (pair then retire); template `cancel` `356-360` (amend only, `source_status: 'ended'`).
- Enqueue: `enqueueEffects` `448-453`; invoked from `sync-engine.ts:293-294` (`const effects = await translateMutation(...); if (effects.length > 0) await enqueueEffects(effects)`), flush via `flushSessionLane` (`sync-engine.ts:341`).

**Conversion contract from the three commits** (read via `git show --stat` + diffs + messages):

- **c04e19d** `fix(lane): conversion drains facts-first — client order + wire-order stamp + chain links on the fact pair (tada#6)` — touched `appkit/src/session/outbox.ts` (+14), `appkit/test/session.test.ts` (+10), `web/src/lib/session-lane.ts` (+96/-38), `web/test/write-lane.test.ts` (+90). Before it, done wired `[retire, Event, Note]`; now effects-array order, journal seq, AND wire batch are deterministically `[Event, Note, retire]`. The retire's `clientCreatedAt` stamp is what makes the wire order hold (topo tie-break would otherwise put the bare-uid retire first). `factPairForEntry` gained the chain links on the **Event half only**: `metadata.follows_from` / `metadata.recurrence_of` (importer key style, event.yaml:374-375); "Note half carries none".
- **d8ea2d5** `fix(electron): desktop done/cancel converts — retire + fact pair, never a live amend (tada#6)` — desktop parity: `mapping.ts isTerminalConversion` (stored terminal payload IS the applied marker; replays never re-queue), `tada-store putMapped` queues a `PendingRetire` for both the post-flip and the undrained create path, appkit `drain.ts` gains the PendingRetire lane (`op:'retire'`, empty payload, conversion moment as drain-sort key so facts precede the retire), `redrain.ts` discriminated entries, `fact-feeder.ts` Event metadata gains `recurrence_of`/`follows_from`. electron 115/115, appkit 161/161.
- **835180a** `fix(web): fact-backed read/write path for retired Tasks — done rows resolve from their Event facts (tada#6)` — after the retire, the replica deletes the entity row while the timeline renders from the Event fact; `lib/fact-backed.ts` projects a read-only Item from the snapshot journal (resolve-miss retry via `overlayStoreWith`, putItem on projected uids throws the frozen conflict — NO RESURRECTION); sync-engine rewrites a followon whose successor is retired into `add {followsFrom: after}`; 13 new tests, full web suite 585/585.

**Enforced "end to end"** (commit + code comments): facts-before-retire at three layers — effects array order, journal seq order, and the wire batch order (topo sort + client_created_at stamp) — plus a real queue→flush wire-order assertion in `write-lane.test.ts` (test renamed in c04e19d: "done: Event fact pair FIRST … + RETIRE LAST … the ordering contract"). INFERENCE: the api-side half ("facts-first lane processing") lives in memogarden-api, not this repo.

## 4. The replica

- **Store module**: `packages/web/src/lib/session-idb.ts` — `IdbSessionStorage`, IndexedDB db with object stores `replica` (keyPath `uuid`, line 34), `outbox` (`effect_id`, 35), `meta` (`key`, 36). `putReplicaRecord` (`118-122`) does `tx.objectStore('replica').put(record)` — the whole `ReplicaRecord` is persisted by structured clone, so **rows carry `metadata` and `relations` verbatim** (shape at `packages/appkit/src/session/types.ts:31-61`: `data`, `metadata`, `created_at/updated_at`, `canonical_at?`, `client_ref?`, and `relations?: Array<{relation_type, target}>` — "F fold-in: the relation edges the api echoed on the row … e.g. a Note's `contained_by` edge naming its Event. Present only when the answer carried the field (post-F api); never synthesized"). Optimistic fact rows written at enqueue carry `metadata` + `client_ref` but no `relations` until the api echoes them (`outbox.ts:554-573`).
- **Replica client**: `packages/appkit/src/session/replica.ts` — `CoreReplicaClient`, composed in `session-lane.ts:72-79` with `entityTypes: ['Task','Recurrence']`, `includeFacts: true`.
- **DONE-card note resolution today (tada#6 fact-backed read)**: `snapshotsFromFacts` (`session-lane.ts:465-512`) builds `noteByEvent` at `472-479` via `noteTargetEventUuid`, and attaches at `505`: `...(noteByEvent.has(event.uuid) ? { notes: noteByEvent.get(event.uuid) } : {})` — into the `SnapshotEntry`, which `TimelineView`'s done rails and `fact-backed.ts` `itemFromEntry` (`fact-backed.ts:94-112`, `...(entry.notes !== undefined ? { notes: entry.notes } : {})`) consume. INFERENCE: this is a projection — notes only reach a DONE card through the snapshot journal, never through a live entity row.

## 5. The card notes read

- **TimelineView cards** render only an indicator from the entity Item field — `packages/web/src/components/TimelineView.tsx:184-188` (FloatingCard), `276-280` (ScheduledCard), `369-373` (DeferredCard), all identical:

```tsx
      {item.notes && (
        <span className="notes-ico" title="has notes" aria-label="has notes">
          ≡
        </span>
      )}
```

- **DoneRow** (`TimelineView.tsx:385-425`) renders NO notes at all (title, chips, chain count only) — it reads a `SnapshotEntry`.
- **ItemDetail** (`packages/web/src/components/ItemDetail.tsx`): edit save at `710-722` (`edit.mutate({ ref: item.uid, title: editTitle, notes: editNotes })` line 721); read view `729-740`:

```tsx
          ) : item.notes ? (
            <div className="detail-section">
              <h4>notes</h4>
              <div className="notes">
                <LinkText text={item.notes} />
              </div>
            </div>
          ) : (
            <div className="detail-section">
              <div className="empty">no notes</div>
            </div>
```

- **Data source**: `item` comes from the tada store projected by `entityToItem` (`packages/web/src/lib/mg.ts:235-281`), which **never maps notes** — `mg.ts:10`: "Core doesn't carry (notes, completedAt, recoveries, reschedules) are …" (dropped/degrade path). So for session-lane rows, `item.notes` is always `undefined` → "no notes" / no ≡ icon, regardless of server Note facts. INFERENCE: the fix's read half must add a fact lookup at this seam (or extend `entityToItem`'s callers).

## 6. The core edit op — `packages/core/src/commands/items.ts`

`handleEdit` at `items.ts:203-223`; notes stored locally at `216-220`:

```ts
  if (a.notes !== undefined) {
    const notes = a.notes.trim()
    if (notes) updated.notes = notes
    else delete updated.notes
  }
  await store.putItem(updated)
  return updated
```

(The question's "around line 216" matches exactly.) Template edit mirrors it at `252-256`. Frozen guards `207-208` ("done and frozen" / "cancelled and frozen").

**Every `notes` hit:**

packages/core/src:
- `types.ts:40` — `notes: z.string().optional()` on ItemSchema; `types.ts:64` — provenance doc "title/notes are master-owned"; `types.ts:78` — `notes` on SnapshotEntrySchema.
- `commands/index.ts:31` — `add` args admit `notes?`; `:36` — `edit` args admit `notes?`.
- `commands/items.ts:31` — snapshotEntryFrom carries `...(item.notes !== undefined ? { notes: item.notes } : {})`; `:73` — add handler stores `a.notes`; `:197,202,211-212,216-219` — handleEdit (above); `:225,233,240,246,252-255` — editTemplate.
- `commands/queries.ts:240-242,259` — full-text haystack over `title/notes/tags`.
- `recurrence.ts:124` — template → occurrence expansion carries `notes`.

packages/web/src:
- `lib/mg.ts:10` — entity→Item adapter drops notes (Core Task entities don't carry them).
- `lib/optimistic.ts:92` — optimistic draft carries `item.notes`.
- `lib/session-lane.ts:408,419-420` — fact pair's Note half (done/cancel only); `505` — snapshotsFromFacts attaches notes; `841` — walk probe comment.
- `lib/fact-backed.ts:99` — projection restores `entry.notes` onto the Item.
- `lib/sync-engine.ts:102,136` — fact-backed followon composition seeds `notes`.
- `components/ItemDetail.tsx:178,192,392,694-721,729-738` — edit UI + read view (item 5).
- `components/TimelineView.tsx:184,276,369` — notes-ico on cards.
- `components/SearchBar.tsx:62,129` — search haystack placeholder.
- `lib/tray.ts:28-46` — unrelated (WebPush `Notification[]`).
- `lib/tags.ts:3` — comment only.

## 7. Schemas

**No local copy of memogarden's `schemas/task.yaml` inside the tada repo** (no `schemas/` dir; only comment references, e.g. `packages/electron/src/mapping.ts:97` "Top-level fields are the `schemas/task.yaml` universe", plus `session-lane.ts:245-246` citing `task.yaml:153–156`). The canonical file lives in the sibling platform repo: `/home/kureshii/memogarden/schemas/task.yaml` (that repo HEAD `501bcaf`). The line you want — `/home/kureshii/memogarden/schemas/task.yaml:157`:

```yaml
# Content rule: prose never rides the entity — Note facts (contained_by)
# carry content, landing at resolution.
```

with the ordering contract immediately above it at `task.yaml:152-156` ("Ordering contract: the Event fact is yielded BEFORE the retire; … A retired Task with no Event record is the unrecoverable direction and must never occur."). Also relevant: `/home/kureshii/memogarden/schemas/event.yaml` lines 374-375 / 395-398 are cited from code comments (not re-verified here — see Gaps).

## 8. Electron desktop

**The desktop does NOT share session-lane.ts / session/outbox.ts.** It has its own translation lane over appkit's app-key `DrainClient` (`drainNow({amends, retires})`, `packages/appkit/src/drain.ts` — PendingRetire lane added in d8ea2d5), not the browser `OutboxClient`. Files that build drain effects or convert tasks (all under `packages/electron/src/`):
- `mapping.ts` — `itemToTaskPayload` (`:101-128`) and `templateToRecurrencePayload` (`:134`); `isTerminalConversion` (`:84`, doc `:70-82`). Note `mapping.ts:117`: `[APP_LOCAL_KEY]: { raw: item } satisfies TadaAppLocal` — the whole Item (notes included) rides losslessly in `app_local.raw`, but **`itemToTaskPayload` has no `notes` field either** (same omission as the web `taskPayload`, minus the lossless raw).
- `tada-store.ts` — `putMapped` (`:201`), conversion detection/retire queueing (`:208-235`, "mirrors the webapp lane's retire effect, session-lane.ts translateMutation").
- `fact-feeder.ts` — `translateSnapshotEntry` (`:186-244`) builds the Event+Note fact records; the Note (`:233-243`):

```ts
  const note: FactDrainRecord = {
    internal_uuid: noteInternalUuid(entry.uid, day),
    type: 'Note',
    op: 'create',
    payload: {
      data: { description: notes },
      metadata: { source: appId, day, task_source_id: entry.uid },
      canonical_at: canonicalAt,
      relations: [{ relation_type: 'contained_by', target: event.internal_uuid }],
    },
  }
```

  (blank-gated at `:230-231`; links on Event metadata at `:216-217`).
- `redrain.ts` — `RedrainEntry = PendingAmend | PendingRetire` (`:50`), retire entries `:176-185`, `:235`.
- `controller.ts` — feeds `drainNow({amends, retires})` (`:161-165`, `:310`).
- Tests: `packages/electron/test/conversion.test.ts` (8 per commit message).

INFERENCE for the spec: the notes fix has TWO drain surfaces to mirror — web (`session-lane.ts taskPayload`/edit translation) and desktop (`mapping.ts itemToTaskPayload` + `tada-store.ts putMapped`); the fact-pair minting side (contained_by + task_source_id + description) already exists byte-identically in both `fact-feeder.ts` and `buildFactPairEffect`, but **neither lane today mints a Note for a LIVE task's note edit** — notes only drain at done/cancel conversion.

## 9. Tests + tooling

- **Frameworks**: `packages/web` uses **vitest** (`packages/web/vite.config.ts:187-190`: `test: { environment: 'jsdom', setupFiles: ['./test/setup.ts'] }`); `packages/appkit` and `packages/electron` use **node:test via `tsx --test test/*.test.ts`**.
- **Covering outbox.ts**: `packages/appkit/test/session.test.ts` — 42 `it(`/`test(` occurrences (whole session suite: outbox + replica + events). Web-side session-lane/outbox tests: `packages/web/test/write-lane.test.ts` (39 — translation, wire-order pins, replay), `packages/web/test/webapp-session.test.ts` (14 — pull/flush wiring), `packages/web/test/session-pull-retire.test.ts` (2), `packages/web/test/fact-backed-retired-items.test.ts` (10). Note `packages/web/test/offline-outbox.test.ts` (9) covers the LEGACY `/cmd` outbox (`lib/offline-db.ts`), not the session outbox.
- **Commands** (npm workspaces, `package-lock.json` at repo root, `engines.node >=22`; install = `npm install` at root):
  - test: root `npm test` (runs `pretest` = `node scripts/ensure-built.mjs` build-if-missing, then per-workspace tests in order core→adapters→appkit→electron-shell-template→electron→web). Per-package: `npm run test -w @tada/web` (`vitest run`), `npm run test -w @memogarden/appkit` (`tsx --test test/*.test.ts`).
  - typecheck: `npm run typecheck -w @tada/web` (`tsc`); appkit has **no** typecheck script — `build` (`tsc -p tsconfig.json`) is the type gate.
  - lint: **none** — no eslint/biome/prettier config or dependency anywhere in root/web/appkit package.jsons.
  - build: web `npm run build -w @tada/web` (`tsc && vite build`); webapp bundle `npm run build:webapp -w @tada/web` (`tsc && vite build --mode webapp`); appkit `npm run build -w @memogarden/appkit`.
- **`scripts` blocks** (verbatim):

Root `package.json:13-25`:
```json
  "scripts": {
    "build": "npm run build -w @tada/core && npm run build -w @tada/adapters && npm run build -w @memogarden/appkit && npm run build -w @memogarden/electron-shell-template && npm run build -w @tada/web && npm run build -w @tada/electron",
    "pretest": "node scripts/ensure-built.mjs",
    "test": "npm run test -w @tada/core && npm run test -w @tada/adapters && npm run test -w @memogarden/appkit && npm run test -w @memogarden/electron-shell-template && npm run test -w @tada/electron && npm run test -w @tada/web",
    "electron": "packages/electron/bin/tada-electron.sh",
    "migrate": "node scripts/migrate-tada-store.mjs",
    "verify-migration": "node scripts/verify-tada-migration.mjs",
    "e2e:electron": "xvfb-run -a node scripts/e2e-electron.mjs",
    "web:dev": "npm run dev -w @tada/web",
    "build:webapp": "npm run build:webapp -w @tada/web",
    "package:app": "node scripts/package-app.mjs",
    "web:dev:companion": "npm run dev --workspace @tada/web -- --mode webapp"
  },
```

`packages/web/package.json:7-14`:
```json
  "scripts": {
    "dev": "vite",
    "build": "tsc && vite build",
    "build:webapp": "tsc && vite build --mode webapp",
    "preview": "vite preview",
    "typecheck": "tsc",
    "test": "vitest run"
  },
```

`packages/appkit/package.json:23-26`:
```json
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "tsx --test test/*.test.ts"
  },
```

## 10. Deployment

Script: `scripts/package-app.mjs`. Usage header (`scripts/package-app.mjs:1-22`, key lines):

```
 *  Usage:
 *    npm run package:app                        # build + package → build/apps
 *    node scripts/package-app.mjs --out <dir>   # package an existing build
 *
 *  Only touches `<out>/tada`. Run it from a checkout whose web build is the
 *  WEBAPP build — a root-anchored (pre-companion) dist is refused below.
```

It validates `packages/web/dist-webapp/` (`DIST`, line 30: prefix-anchored index.html, `sw.js` with `const BASE = '/apps/tada/'`, `manifest.webmanifest`, `precache-manifest.json`), copies the repo-root `memogarden.app.yaml` + dist into `<out>/tada/` (`out` default `path.join(rootDir, 'build', 'apps')`, line 46; refuses to replace a non-tada dir, lines 80-85). **Landing spot on disk**: the platform serves apps from `settings.apps_dir` — default `~/.local/share/memogarden/apps` (`/home/kureshii/memogarden/docs/configuration.md:236`; resolution order env `MEMOGARDEN_APPS_DIR` > TOML `[platform] apps_dir` > `<data_dir>/apps` per memogarden notes). Verified live: `/home/kureshii/.local/share/memogarden/apps/tada/` exists containing `dist-webapp/` + `memogarden.app.yaml`. So deploy = `npm run build:webapp -w @tada/web && npm run package:app`, then copy `build/apps/tada` into `~/.local/share/memogarden/apps/` and reload the api (per `memogarden/notes/tada-flip-runbook.md:42`). The old `scripts/systemd/tada.service` runs the legacy PWA `tada serve --port 7427` (not the companion path).

## 11. Existing Note handling (grep -i "note")

`packages/web/src/lib`: `session-lane.ts` — `buildFactPairEffect` note half `408, 419-420`; `snapshotsFromFacts` note map `456-478, 505`; **`noteTargetEventUuid` `514-553`** (the only `note*`-named helper; three-idiom Note→Event linkage); probe comment `841`. `fact-backed.ts:5, 99` (projection restores `entry.notes`). `mg.ts:10` (notes dropped by the entity adapter). `optimistic.ts:92`, `sync-engine.ts:102,136`, `tags.ts:3` (comment). `tray.ts` = notifications, unrelated. There is **no `notesFor*` helper and no fact lookup for a LIVE task's notes anywhere in web/lib** — INFERENCE: that is the missing read half for #7.

`packages/appkit/src`: `types.ts:74-99` (`DRAINABLE_FACT_TYPES`, `FactDrainRecord`, `metadata.task_source_id` doc at `:87`); `session/outbox.ts` — `noteInternalUuid` `:138-140`, note branch `:341-359`, module doc `:26-29`; `session/types.ts:55` (`relations` F fold-in doc naming the Note `contained_by` edge); `session/replica.ts:6,88` (fact journal hydration); `drain.ts:111-117, 192, 411-416` (fact lane, "a Note lands after its Event", contained_by pre-cover); `store.ts:140` (deterministic `<uid>::<day>[::note]` form); `index.ts:150` / `session/index.ts:42` (exports `noteInternalUuid`).

## 12. Branch / commit conventions

`git log --oneline -30` + branch list:
- Branch names: `feat/<topic>` (majority), `fix/<topic>`, `explore/single-column-sidebar`, `agent/tada/notify-monochrome-icon`; current work branch for this effort already exists: **`feat/note-fact-carrier`** (checked out locally, not yet merged). Remotes use the same scheme (`feat/companion-webapp`, `fix/mobile-perf`, …).
- Commit messages: conventional-ish `type(scope): imperative summary (tada#N)` — scopes observed: `lane`, `web`, `electron`, `session`, `issues`, plus `chore:`, `scratch:` (recon/report commits, no code), `merge:` (merge commits summarizing the branch), `docs:`/`fix:` unscoped occasionally. Issue refs ride the summary tail (`(tada#6)`, `(tada#3 F4)`, `(memogarden#35 …)`). Bodies are long-form rationale with file:line citations of schemas (e.g. `task.yaml:153-156 / event.yaml:395-398`) and test tallies.

---

## Gaps

- **Schemas not read here**: `event.yaml:374-375` and `:395-398` are cited from tada code comments; I verified `task.yaml:152-157` in `/home/kureshii/memogarden` but did not open `event.yaml`. The api-side half of the facts-first contract lives in the memogarden-api repo (per c04e19d's message), not inspected.
- **Issue #7 body** not fetched (network read not attempted); premises taken from the task brief. The `issues/` dir in the repo root may hold local copies — not enumerated.
- **No lint tooling exists** — any spec step "run lint" has no command to anchor.
- **Server echo of `relations`**: `ReplicaRecord.relations` is documented as post-F api behavior; I confirmed the plumbing (types + resolver) but did not inspect a live api answer, so whether the current prod api actually echoes `contained_by` on Note rows is unverified here (the resolver's idiom 2 `task_source_id` fallback exists precisely for pre-F rows).
- **Counting method**: test counts are `it(`/`test(` occurrences per file (42/39/14/9/10/2), not runner-verified totals (no test runs allowed).