/**
 * The desktop notes lane (tada#8 — the P9 follow-up; tada#11 clearing
 * switch): task notes as soil Note facts on the ELECTRON lane, riding the
 * exact wire shapes and decider semantics the webapp's session lane
 * produces (contract of record: `scratch/specs/notes-carrier-contract.md`,
 * pins P1–P10 with the AMENDED P2; the desktop is P9's "own translation").
 * Clearing rides the amended P2 (tada#11): an edit that blanks the notes
 * on a head-bearing item enqueues the Relation/remove edge op (the api#119
 * grammar) + upserts the cleared-registry entry — NO empty successor, NO
 * optimistic Note row. The registry converges THIS surface immediately
 * (the relation lane is delta-silent); the OTHER surface converges via the
 * §6 edge gate.
 *
 * Four pieces, one class:
 *
 * **The note-fact cache** (`app_local/note-facts.json`) — the desktop's
 * read view of its Note facts, contract §6's candidate idioms over cached
 * rows: the edge idiom (`contained_by` → the item's `core_` ref, the api's
 * echoed form) OR the metadata idiom (`metadata.task_source_id === uid`),
 * head = highest `metadata.note_version` (absent = 0 — done-phase notes
 * lose to any live version), equal versions break deterministically on
 * `(updated_at, uuid)`. tada#11 disqualifiers apply to every idiom match:
 * the §6 edge gate (a drained `soil_` v≥1 row whose SERVER-READ relations
 * lack the `contained_by → core_<uid>` edge is not a candidate — the gate
 * applies ONLY to rows whose `relations` are an array read from the
 * server; a cached row with no `relations` key, an optimistic row or a
 * pulled row whose answer carried no `relations` field, is never
 * edge-disqualified, and neither are v0 rows) and the
 * cleared-registry predicate (version ≤ the cleared entry's version). The
 * cache converges from two directions: optimistic rows written at enqueue
 * time (the mint is the local truth before the api echoes anything — same
 * posture as the webapp's optimistic apply), and the post-flip pull
 * (`pullNotes`, scoped `target_type:"fact"`, `type:"Note"`,
 * `filters.metadata.source = appId`) merged on the drained cadence. A
 * pulled row replaces its optimistic twin through the remap
 * (`remap[internal]` → the `soil_` global), and soil-uuid rows the fresh
 * answer omits are pruned (the live filter's deletion reconciliation,
 * scoped to this pull); optimistic rows — internal uuids, never in walk
 * answers — survive every pull.
 *
 * **The cleared-registry** (`app_local/note-clears.json`, `provisional
 * (2026-12-31)`) — `{uid, version, headRef}` entries upserted at clear
 * time; the predicate + re-add version rule live in appkit's
 * session/note-clear.ts (shared with the webapp; each surface owns its
 * store). Self-expiring: a re-add mints a HIGHER version the predicate
 * never disqualifies.
 *
 * **The effect queue** (`app_local/note-effects.json`) — a DrainFactSource
 * whose records merge into every drain run's pending set BEFORE topological
 * ordering (the DrainClient's fact lane), re-emitting until acked:
 * mapped/duplicate prunes the entry (write-after-ack — a kill anywhere
 * replays it idempotently; the server dedupes on the deterministic internal
 * uuid), deferred keeps it (a mint whose Task entity has not drained
 * defers cross-batch and must retry), rejected drops it (terminal
 * server-side; the verdict rides the DrainSummary the controller already
 * surfaces — mirroring the redrain queue's reject posture). Entries are
 * the exact drain records from appkit's builders (`buildLiveNoteEffect`,
 * `buildRetargetEffect`, `buildRelationRemoveEffect`).
 *
 * **The decider** (`onPut`) — the webapp `noteEffectsFor` translation:
 * no head + non-blank notes → mint v1 — or, post-clear, the re-add version
 * rule: the HIGHER of `postClearVersion(...) ?? 1` and one past the LATEST
 * row the cache still holds for the uid (`latestNoteRow` — cleared rows
 * included, both disqualifiers ignored), with `supersedes` = the cleared
 * entry's headRef when an entry stands, else that latest row's
 * read-through-remap ref (a blind v1 re-mint would reuse the deterministic
 * uuid and the server would answer duplicate forever — and the floor no
 * longer depends on the cleared-list surviving; pre-merge fix 2027-01-01);
 * head text equals the trimmed
 * notes → NO effect; head differs and notes stay non-blank → supersede +
 * mint v(N+1) carrying `supersedes` = the head's ref (read-through-remap:
 * the `soil_` global when drained, else the pending internal uuid); notes
 * CLEARED on a head-bearing item → the Relation/remove edge op (enqueued
 * FIRST, registry entry upserted SECOND — a queue failure must leave the
 * registry clean so the clear retries) with NO optimistic Note row. The
 * mint's `contained_by` targets the entity ref (`core_<uid>` via the remap
 * when drained, else the internal uid — contract §4a) with
 * `target_type: 'entity'`, and `metadata.task_source_id` +
 * `metadata.note_version` ride for the read idioms. Conversion writes skip
 * the decider entirely (the caller passes the conversion flag): the fact
 * pair owns the note half at done time — the fact-feeder sheds its Note
 * half and emits the retarget when a non-blank live head exists (§7).
 */
import type { Item } from '@tada/core'
import {
  buildLiveNoteEffect,
  buildRelationRemoveEffect,
  buildRetargetEffect,
  edgeGateDisqualifies,
  findNoteClearEntry,
  latestNoteRow,
  noteCleared,
  noteVersionOfRow,
  postClearVersion,
  type DrainFactSource,
  type DrainRecord,
  type DrainResultStatus,
  type FactLaneRecord,
  type LocalStore,
  type NoteClearEntry,
} from '@memogarden/appkit'

/** The queue/cache file names — inside the §6 store root's app_local/. */
export const NOTE_FACTS_FILE = 'note-facts.json'
export const NOTE_EFFECTS_FILE = 'note-effects.json'
export const NOTE_CLEARS_FILE = 'note-clears.json'

/** One cached Note-fact row — the subset of the api's fact query row the
 *  head idioms read (uuid is the `soil_` global for pulled rows, the
 *  client-minted internal uuid for optimistic rows; relations ride the
 *  api's echoed `contained_by` edges, `core_`-prefixed for entity
 *  targets). */
export interface CachedNoteRow {
  uuid: string
  data: Record<string, unknown>
  metadata: Record<string, unknown> | null
  relations?: Array<{ relation_type: string; target: string }>
  updated_at?: string
}

function isCachedNoteRow(value: unknown): value is CachedNoteRow {
  if (value === null || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  return typeof r['uuid'] === 'string' && r['uuid'].length > 0 &&
    r['data'] !== null && typeof r['data'] === 'object' && !Array.isArray(r['data'])
}

// ============================================================================
// The head idioms (contract §6) — the webapp session-lane semantics
// ============================================================================

/** The row's head-candidate version (`metadata.note_version`; absent = 0 —
 *  done-phase notes carry none and lose to any live version). */
export function noteVersionOf(row: CachedNoteRow): number {
  const version = row.metadata?.['note_version']
  return typeof version === 'number' && Number.isFinite(version) ? version : 0
}

/** The row's note text, trimmed; undefined for a blank/absent description
 *  (a blank head reads as "no notes"). */
export function noteTextOf(row: CachedNoteRow): string | undefined {
  const description = row.data['description']
  if (typeof description !== 'string') return undefined
  const trimmed = description.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The head ROW under `uid` (contract §6): the highest-`note_version` row
 * matching the edge idiom (`contained_by` → the item's `core_` ref) or the
 * metadata idiom (`metadata.task_source_id === uid`). The cache can briefly
 * hold a superseded lower version (optimistic window, pre-prune) — never
 * assume a single candidate; equal versions break deterministically on
 * `(updated_at, uuid)`.
 *
 * tada#11 disqualifiers, applied to every idiom match: the §6 edge gate
 * (a drained `soil_` v≥1 row whose SERVER-READ relations lack the
 * `contained_by → core_<uid>` edge — the gate applies ONLY to rows whose
 * `relations` are an array read from the server; a cached row with no
 * `relations` key, an optimistic row or a pulled row whose answer carried
 * no `relations` field, is never edge-disqualified, and neither are v0
 * rows) and the cleared-registry predicate (version ≤ the cleared entry's
 * version).
 * `noteClears` is the surface's registry copy (the lane passes its own;
 * bare calls see no entries).
 */
export function noteHeadRowFromRows(
  rows: CachedNoteRow[],
  uid: string,
  noteClears: readonly NoteClearEntry[] = [],
): CachedNoteRow | null {
  const entityRef = `core_${uid}`
  let head: CachedNoteRow | null = null
  for (const row of rows) {
    const byEdge =
      row.relations?.some((e) => e.relation_type === 'contained_by' && e.target === entityRef) ?? false
    const byMeta = row.metadata?.['task_source_id'] === uid
    if (!byEdge && !byMeta) continue
    if (edgeGateDisqualifies(row, uid)) continue
    if (noteCleared(noteClears, uid, noteVersionOf(row))) continue
    if (
      head === null ||
      noteVersionOf(row) > noteVersionOf(head) ||
      (noteVersionOf(row) === noteVersionOf(head) &&
        `${row.updated_at ?? ''}${row.uuid}` > `${head.updated_at ?? ''}${head.uuid}`)
    ) {
      head = row
    }
  }
  return head
}

/** One queued live-note effect: the exact drain record, re-emitted until
 *  its ack (see the module header's settle contract). */
interface QueuedEffect {
  internal_uuid: string
  record: DrainRecord
  queued_at: string
}

function isQueuedEffect(value: unknown): value is QueuedEffect {
  if (value === null || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  return (
    typeof r['internal_uuid'] === 'string' &&
    r['internal_uuid'].length > 0 &&
    r['record'] !== null &&
    typeof r['record'] === 'object'
  )
}

export interface NoteLaneOptions {
  localStore: LocalStore
  appId: string
  /** Progress/failure log sink (never thrown). */
  log?: (message: string) => void
}

/** The `POST /mg op:"query"` lane (same loose shape the DrainClient and
 *  CacheRefresher declare). */
type CoreQuery = (opts: {
  target_type?: string
  type?: string | null
  filters?: Record<string, unknown> | null
  count?: number
  start_index?: number
}) => Promise<unknown>

const PAGE_CAP = 100

export class NoteLane implements DrainFactSource {
  private readonly localStore: LocalStore
  readonly appId: string
  private readonly log: (message: string) => void
  /** Cached Note-fact rows (the read view). */
  private rows: CachedNoteRow[] = []
  /** Queued live-note effects (the write lane's durability set). */
  private effects: QueuedEffect[] = []
  /** Cleared-notes registry entries (tada#11 — the local convergence). */
  private noteClears: NoteClearEntry[] = []

  constructor(opts: NoteLaneOptions) {
    this.localStore = opts.localStore
    this.appId = opts.appId
    this.log = opts.log ?? (() => {})
  }

  /** Load cache + queue + registry from app_local (idempotent; called at boot). */
  async load(): Promise<void> {
    const rawRows = await this.localStore.readAppLocalJson<unknown>(NOTE_FACTS_FILE)
    this.rows = Array.isArray(rawRows) ? rawRows.filter(isCachedNoteRow) : []
    const rawEffects = await this.localStore.readAppLocalJson<unknown>(NOTE_EFFECTS_FILE)
    this.effects = Array.isArray(rawEffects) ? rawEffects.filter(isQueuedEffect) : []
    const rawClears = await this.localStore.readAppLocalJson<unknown>(NOTE_CLEARS_FILE)
    this.noteClears = Array.isArray(rawClears)
      ? rawClears.filter(
          (e): e is NoteClearEntry =>
            e !== null &&
            typeof e === 'object' &&
            typeof (e as Record<string, unknown>)['uid'] === 'string' &&
            typeof (e as Record<string, unknown>)['version'] === 'number' &&
            typeof (e as Record<string, unknown>)['headRef'] === 'string',
        )
      : []
  }

  // -- the read side -----------------------------------------------------------

  /** All cached rows (tests / projections). */
  allRows(): CachedNoteRow[] {
    return [...this.rows]
  }

  /** The cleared-registry copy (tests / diagnostics). */
  allNoteClears(): NoteClearEntry[] {
    return [...this.noteClears]
  }

  /** The head ROW under `uid` from the cache (contract §6 + the tada#11
   *  disqualifiers), or null. */
  headRowFor(uid: string): CachedNoteRow | null {
    return noteHeadRowFromRows(this.rows, uid, this.noteClears)
  }

  /** The head's text under `uid`, or undefined when there is none. */
  async headTextFor(uid: string): Promise<string | undefined> {
    const head = this.headRowFor(uid)
    return head === null ? undefined : noteTextOf(head)
  }

  /** Read-through-remap ref: the drained `soil_` global when known, else
   *  the internal uuid as-is (pending mint). */
  async globalRefOf(internal: string): Promise<string> {
    const remap = await this.localStore.getRemap()
    return remap[internal] ?? internal
  }

  /** The entity ref note edges name (contract §4a): the `core_` global via
   *  the remap when the entity drained, else the internal uid. */
  async entityRefOf(uid: string): Promise<string> {
    const remap = await this.localStore.getRemap()
    return remap[uid] ?? uid
  }

  // -- the decider (the write side) ---------------------------------------------

  /**
   * The note-effect decision for one item put (the webapp
   * `noteEffectsFor` translation): enqueue the mint/supersede effect and
   * write its optimistic cache row; CLEARED notes on a head-bearing item
   * enqueue the Relation/remove edge op + upsert the cleared-registry
   * entry (the queue write lands FIRST — a failure leaves the registry
   * clean so the clear retries). The caller owns the conversion skip (the
   * fact pair owns the note half at done time) and the swallow (a
   * note-lane failure never fails the store write).
   */
  async onPut(item: Item): Promise<void> {
    const notes = (item.notes ?? '').trim()
    const head = this.headRowFor(item.uid)
    if (head !== null && notes === '') {
      // THE CLEAR (amended P2, tada#11): delete the head→entity edge —
      // NO supersede, NO empty successor, NO optimistic Note row (an edge
      // op has no view of its own — the retarget precedent). `source` =
      // the head's read-through-remap ref; `from_target` = the entity
      // ref; the deterministic uuid rides the head's version (v0 for an
      // import-era version-less head).
      const version = noteVersionOf(head)
      const source = await this.globalRefOf(head.uuid)
      const effect = buildRelationRemoveEffect(this.appId, {
        uid: item.uid,
        version,
        source,
        fromTarget: await this.entityRefOf(item.uid),
      })
      await this.pushEffect(effect.records[0]!)
      // The registry entry rides AFTER the queue write (crash order: an
      // enqueued clear without its entry re-decides idempotently on the
      // next put; an entry without its enqueue would silence the head AND
      // the retry forever).
      await this.upsertNoteClear({ uid: item.uid, version, headRef: source })
      return
    }
    let version: number
    let supersedes: string | undefined
    if (head === null) {
      if (notes === '') return
      // Re-add version rule (the deterministic-uuid corruption guard): a
      // blind v1 re-mint would collide with the original v1's internal
      // uuid → the server answers duplicate forever. The HIGHER of the
      // cleared-list's one-past-the-cleared-version and one past the LATEST
      // row the cache holds for the uid (`latestNoteRow` over the SAME rows
      // the head resolved against — cleared rows included, so the floor
      // holds even when the list itself is gone). supersedes: the cleared
      // entry's headRef when an entry stands, else the latest row's
      // read-through-remap ref.
      const cleared = postClearVersion(this.noteClears, item.uid)
      const entry = findNoteClearEntry(this.noteClears, item.uid)
      const latest = latestNoteRow(this.rows, item.uid)
      version =
        latest === null ? (cleared ?? 1) : Math.max(cleared ?? 1, noteVersionOfRow(latest) + 1)
      supersedes =
        entry?.headRef ?? (latest === null ? undefined : await this.globalRefOf(latest.uuid))
    } else {
      if (noteTextOf(head) === notes) return
      version = noteVersionOf(head) + 1
      supersedes = await this.globalRefOf(head.uuid)
    }
    const target = await this.entityRefOf(item.uid)
    const effect = buildLiveNoteEffect(this.appId, {
      uid: item.uid,
      version,
      description: notes,
      target,
      ...(supersedes !== undefined ? { supersedes } : {}),
    })
    const record = effect.records[0]!
    await this.pushEffect(record)
    // The optimistic cache row (the mint is the local truth immediately —
    // the head idioms resolve before any pull echoes the edge). No
    // relations: the metadata idiom carries it, exactly like the webapp's
    // optimistic apply.
    await this.upsertRow({
      uuid: record.internal_uuid,
      data: { description: notes },
      metadata: { source: this.appId, task_source_id: item.uid, note_version: version },
      updated_at: new Date().toISOString(),
    })
  }

  /** Upsert the cleared-registry entry (persisted to app_local). */
  private async upsertNoteClear(entry: NoteClearEntry): Promise<void> {
    this.noteClears = [...this.noteClears.filter((e) => e.uid !== entry.uid), entry]
    await this.localStore.writeAppLocalJson(NOTE_CLEARS_FILE, this.noteClears)
  }

  // -- the queue (DrainFactSource) ------------------------------------------------

  private async pushEffect(record: DrainRecord): Promise<void> {
    const fresh: QueuedEffect = {
      internal_uuid: record.internal_uuid,
      record,
      queued_at: new Date().toISOString(),
    }
    this.effects = [...this.effects.filter((e) => e.internal_uuid !== fresh.internal_uuid), fresh]
    await this.persistEffects()
  }

  /** Every queued record, merged into the run's pending set before
   *  topological ordering. Nothing is removed here — ack prunes. */
  async collect(): Promise<FactLaneRecord[]> {
    return this.effects.map((e) => e.record as unknown as FactLaneRecord)
  }

  /**
   * Write-after-ack prune: mapped/duplicate removes the entry (terminal
   * success — replay-safe by the deterministic internal uuid), deferred
   * keeps it (retry on the next run — a cross-batch entity-target defer
   * heals when the entity drains), rejected drops it (terminal server-side;
   * the verdict rides the DrainSummary).
   */
  async onBatchAcked(results: DrainResultStatus[]): Promise<void> {
    const byUuid = new Map(results.map((r) => [r.internal_uuid, r]))
    const keep: QueuedEffect[] = []
    let changed = false
    for (const effect of this.effects) {
      const result = byUuid.get(effect.internal_uuid)
      if (result === undefined || result.status === 'deferred') {
        keep.push(effect)
        continue
      }
      changed = true
      if (result.status === 'rejected') {
        this.log(`note lane: effect ${effect.internal_uuid} rejected — dropped: ${result.reason ?? 'unknown reason'}`)
      }
    }
    if (changed) {
      this.effects = keep
      await this.persistEffects()
    }
  }

  /** Queued effects not yet acked (diagnostics). */
  get pendingCount(): number {
    return this.effects.length
  }

  // -- the pull (converge the cache from Core) --------------------------------------

  /**
   * The post-flip note-fact pull: page `POST /mg op:"query"` over this
   * app's Note facts (`target_type:"fact"`, `type:"Note"`,
   * `filters.metadata.source = appId`), upsert each row into the cache,
   * replace optimistic twins through the remap, and prune soil-uuid rows
   * the fresh answer omits (the live filter's deletion reconciliation for
   * this pull's scope — superseded versions stop surfacing). Optimistic
   * rows (internal uuids, never in query answers) survive. Failures
   * degrade to keep-local + log — never thrown into the caller.
   */
  async pullNotes(query: CoreQuery): Promise<{ pulled: number; updated: boolean }> {
    const pulledRows: CachedNoteRow[] = []
    try {
      let startIndex = 0
      for (;;) {
        const result = (await query({
          target_type: 'fact',
          type: 'Note',
          filters: { 'metadata.source': this.appId },
          count: PAGE_CAP,
          start_index: startIndex,
        })) as { results?: unknown[]; facts?: unknown[] }
        const list = Array.isArray(result?.results)
          ? result.results
          : Array.isArray(result?.facts)
            ? result.facts
            : []
        for (const row of list) {
          if (row !== null && typeof row === 'object') {
            const r = row as Record<string, unknown>
            if (typeof r['uuid'] === 'string' && r['uuid'].length > 0) {
              pulledRows.push({
                uuid: r['uuid'],
                data: (r['data'] ?? {}) as Record<string, unknown>,
                metadata: (r['metadata'] ?? null) as Record<string, unknown> | null,
                ...(Array.isArray(r['relations'])
                  ? { relations: r['relations'] as CachedNoteRow['relations'] }
                  : {}),
              })
            }
          }
        }
        if (list.length < PAGE_CAP) break
        startIndex += list.length
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.log(`note lane: pull failed (keep-local) — ${message}`)
      return { pulled: 0, updated: false }
    }

    // Pulled globals replace their optimistic twins through the remap, and
    // soil-uuid rows the fresh scoped answer omits are pruned (the live
    // filter's deletion reconciliation for this pull's scope — superseded
    // versions stop surfacing). Optimistic rows (internal uuids, never in
    // query answers) survive.
    let remap: Record<string, string> = {}
    try {
      remap = await this.localStore.getRemap()
    } catch {
      /* no remap — nothing to replace */
    }
    const pulledUuids = new Set(pulledRows.map((r) => r.uuid))
    const kept: CachedNoteRow[] = this.rows.filter((row) => {
      if (pulledUuids.has(row.uuid)) return false // the fresh answer carries it
      const global = remap[row.uuid]
      if (global !== undefined && pulledUuids.has(global)) return false // twin replaced by Core truth
      if (row.uuid.startsWith('soil_')) return false // vanished from the scoped live answer
      return true // optimistic row (internal uuid) survives every pull
    })
    const merged = [...kept, ...pulledRows]
    const updated =
      merged.length !== this.rows.length ||
      JSON.stringify(merged) !== JSON.stringify(this.rows)
    if (updated) {
      this.rows = merged
      await this.persistRows()
    }
    return { pulled: pulledRows.length, updated }
  }

  /** Optimistic upsert (enqueue-time local truth). */
  private async upsertRow(row: CachedNoteRow): Promise<void> {
    this.rows = [...this.rows.filter((r) => r.uuid !== row.uuid), row]
    await this.persistRows()
  }

  private async persistRows(): Promise<void> {
    await this.localStore.writeAppLocalJson(NOTE_FACTS_FILE, this.rows)
  }

  private async persistEffects(): Promise<void> {
    await this.localStore.writeAppLocalJson(NOTE_EFFECTS_FILE, this.effects)
  }
}

/**
 * Merge several fact sources into one DrainFactSource for the DrainClient's
 * single `factSource` hook: records concat into the pending set, acks fan
 * out (each source owns its own settle discipline — the feeder's cursor,
 * the note lane's prune).
 */
export class CompositeFactSource implements DrainFactSource {
  private readonly sources: DrainFactSource[]

  constructor(sources: DrainFactSource[]) {
    this.sources = [...sources]
  }

  async collect(): Promise<FactLaneRecord[]> {
    const out: FactLaneRecord[] = []
    for (const source of this.sources) {
      out.push(...(await source.collect()))
    }
    return out
  }

  async onBatchAcked(results: DrainResultStatus[]): Promise<void> {
    for (const source of this.sources) {
      await source.onBatchAcked?.(results)
    }
  }
}
