/**
 * TadaAppkitStore — `@tada/core`'s `Store` port over the §6 appkit
 * `LocalStore` (`entities/Task|Recurrence/…`, `app_local/snapshots/…`),
 * with the §7.2 split:
 *   - undrained records mutate locally (the store doubles as the outbox —
 *     works 100% offline);
 *   - PRE-FLIP: already-drained records are a read-only cache: explicit
 *     edits go to Core FIRST (`POST /mg op:"edit"`), and only a 200 OK
 *     refreshes the local cache. Offline (or not enrolled) they FAIL
 *     CLOSED with `DrainedRecordReadOnlyError` — a drained record is never
 *     mutated locally.
 *   - POST-FLIP (slice 5.1c C4; `flip.json` present — spec §7.2 Core-era
 *     flip, §8 ruling 3): §6 is demoted to cache + outbox — drained-record
 *     edits apply OPTIMISTICALLY to the local copy (refreshDrainedCache)
 *     and queue a redrain `amend` (the injected queue) so the next drain
 *     trigger converges Core. Core is the truth; the cache refreshes from
 *     Core reads (cache-refresh.ts).
 *   - non-mutating dispatcher ops run under `withReadOnlyRollover`, so the
 *     automatic `rolloverSweep` inside `dispatch` skips drained items
 *     instead of crashing offline reads (both eras).
 */
import { AsyncLocalStorage } from 'node:async_hooks'

import type { LocalDate, Snapshot, SnapshotEntry, Store } from '@tada/core'
import type { Item } from '@tada/core'
import {
  DrainedRecordReadOnlyError,
  type CoreClient,
  type LocalStore,
  type PendingAmend,
  type PendingRetire,
  type StoredEntityRecord,
  stripAppLocal,
} from '@memogarden/appkit'
import {
  clientTimestamps,
  entityToItem,
  entityToTemplate,
  isTerminalConversion,
  itemToTaskPayload,
  templateToRecurrencePayload,
} from './mapping.js'

export interface TadaAppkitStoreOptions {
  localStore: LocalStore
  /** Journal zone for snapshot files + naive→UTC conversion. */
  zone?: string
  /**
   * Returns the live Core client when enrolled (connection + api key
   * configured), else null/undefined. Consulted ONLY for already-drained
   * record edits pre-flip (§7.2).
   */
  getCoreClient?: () => CoreClient | null | undefined
  /**
   * POST-FLIP MODE (C4): `flip.json` present. Drained-record edits apply
   * optimistically + queue a redrain amend instead of the Core-first
   * edit. Absent (default) = the pre-flip behavior exactly.
   */
  postFlip?: boolean
  /**
   * The redrain queue (post-flip only): the store pushes a full-mirror
   * `PendingAmend` per drained-record edit, or a `PendingRetire` when the
   * write is a terminal conversion (done/cancel — the retire translation);
   * the controller feeds `drainNow({amends, retires})` on the existing
   * app-key lane.
   */
  redrainQueue?: { push(entry: PendingAmend | PendingRetire): Promise<void> }
  /**
   * The notify → Trigger coupling (Slice B half 2): consulted AFTER a
   * successful application (never on read-only-rollover sweeps — those
   * are not user mutations, and a start-only float re-derives its slots
   * live anyway). Fire-and-forget: hooks enqueue durably and the
   * dispatcher flushes alongside the drain path.
   */
  triggerDispatch?: {
    onPut(item: Item, isTemplate: boolean): Promise<void> | void
    onDelete(uid: string, isTemplate: boolean): Promise<void> | void
  }
  /**
   * The desktop notes lane (tada#8 + the tada#11 clearing switch): `onPut`
   * runs the live-note decider after every non-conversion put
   * (mint/supersede enqueue + optimistic cache row; cleared notes → the
   * Relation/remove edge op + cleared-registry entry), `headTextFor`
   * overlays item reads with the fact head (a non-blank head wins over
   * app_local.raw; a blank/absent head leaves the raw notes — pre-fact
   * local state). A note-lane failure never fails the store write (the
   * same swallow as the trigger hooks).
   */
  noteLane?: {
    onPut(item: Item): Promise<void>
    headTextFor(uid: string): Promise<string | undefined>
  }
}

const TASK_TYPE = 'Task'
const RECURRENCE_TYPE = 'Recurrence'

/**
 * AsyncLocalStorage-scoped read-only-rollover flag: `withReadOnlyRollover`
 * wraps `fn` so the flag survives dispatcher hops across `Promise` boundaries
 * (a plain instance field would LEAK to concurrent sibling async contexts —
 * e.g. the launch drain racing an offline `edit`).
 */
const readOnlyRolloverAls = new AsyncLocalStorage<boolean>()

export class TadaAppkitStore implements Store {
  readonly localStore: LocalStore
  readonly zone: string
  /** POST-FLIP MODE (§7.2 Core-era flip — flip.json present at boot). */
  readonly postFlip: boolean
  private readonly getCoreClient: () => CoreClient | null | undefined
  private readonly redrainQueue: { push(entry: PendingAmend | PendingRetire): Promise<void> } | null
  private readonly triggerDispatch: TadaAppkitStoreOptions['triggerDispatch'] | null
  private readonly noteLane: TadaAppkitStoreOptions['noteLane'] | null

  constructor(opts: TadaAppkitStoreOptions) {
    this.localStore = opts.localStore
    this.zone = opts.zone ?? 'Asia/Singapore'
    this.postFlip = opts.postFlip ?? false
    this.getCoreClient = opts.getCoreClient ?? (() => null)
    this.redrainQueue = opts.redrainQueue ?? null
    this.triggerDispatch = opts.triggerDispatch ?? null
    this.noteLane = opts.noteLane ?? null
    if (this.postFlip && !this.redrainQueue) {
      throw new Error('postFlip requires a redrainQueue — drained-record edits must queue a redrain amend (or conversion retire)')
    }
  }

  // -- §7.2 scoped flag -------------------------------------------------------

  /**
   * Run `fn` in read-only-rollover mode: automatic store writes made by the
   * dispatcher's rollover sweep skip already-drained records instead of
   * throwing, so non-mutating ops (list/show/search/review/chains/tags/
   * inventory) never crash on offline drained stores. Undrained writes still
   * land normally.
   */
  async withReadOnlyRollover<T>(fn: () => Promise<T>): Promise<T> {
    return await readOnlyRolloverAls.run(true, fn)
  }

  // -- items -------------------------------------------------------------------

  async getItem(uid: string): Promise<Item | null> {
    const record = await this.localStore.getEntity(TASK_TYPE, uid)
    if (!record) return null
    return this.withFactNotes(entityToItem(record), uid)
  }

  async listItems(): Promise<Item[]> {
    const items = await this.listMapped(TASK_TYPE, entityToItem)
    return Promise.all(items.map(async (item) => this.withFactNotes(item, item.uid)))
  }

  async putItem(item: Item): Promise<void> {
    await this.putMapped(item, TASK_TYPE, itemToTaskPayload)
  }

  /** Local delete — only allowed on UNDRAINED records (§7.2; drained removals go through Core). */
  async deleteItem(uid: string): Promise<void> {
    await this.deleteLocal(TASK_TYPE, uid)
  }

  // -- series templates -----------------------------------------------------------

  async getTemplate(uid: string): Promise<Item | null> {
    const record = await this.localStore.getEntity(RECURRENCE_TYPE, uid)
    if (!record) return null
    return this.withFactNotes(entityToTemplate(record), uid)
  }

  async listTemplates(): Promise<Item[]> {
    const templates = await this.listMapped(RECURRENCE_TYPE, entityToTemplate)
    return Promise.all(templates.map(async (item) => this.withFactNotes(item, item.uid)))
  }

  async putTemplate(template: Item): Promise<void> {
    await this.putMapped(template, RECURRENCE_TYPE, templateToRecurrencePayload)
  }

  async deleteTemplate(uid: string): Promise<void> {
    await this.deleteLocal(RECURRENCE_TYPE, uid)
  }

  // -- snapshots (app_local/snapshots/<YYYY-MM-DD>.json) -----------------------

  async getSnapshot(date: LocalDate): Promise<Snapshot | null> {
    return this.localStore.readAppLocalJson<Snapshot>(`snapshots/${date}.json`)
  }

  async appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string): Promise<void> {
    const snap = (await this.getSnapshot(date)) ?? { date, timeZone, entries: [] }
    const have = new Set(snap.entries.map((e) => e.uid))
    snap.entries = [...snap.entries, ...entries.filter((e) => !have.has(e.uid))]
    await this.localStore.writeAppLocalJson(`snapshots/${date}.json`, snap)
  }

  async listSnapshotDates(): Promise<LocalDate[]> {
    const names = await this.localStore.listAppLocalFiles('snapshots')
    return names
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.slice(0, -'.json'.length))
      .sort()
  }

  // -- internals -----------------------------------------------------------------

  private async listMapped(
    type: string,
    map: (record: StoredEntityRecord) => Item,
  ): Promise<Item[]> {
    const uids = await this.localStore.listEntityUuids(type)
    const out: Item[] = []
    for (const uid of uids) {
      const record = await this.localStore.getEntity(type, uid)
      if (record) out.push(map(record))
    }
    return out
  }

  /**
   * The notes read overlay (tada#8, the webapp `withFactNotes` idiom): a
   * NON-BLANK live-note head wins over `app_local.raw` (Core is the truth
   * once the fact exists — another surface's edit converges here on the
   * pull); a blank or absent head leaves the item untouched (the raw
   * notes are the pre-fact local state, lossless per §6.2). Absent lane →
   * untouched (tests, or a lane-less composition).
   */
  private async withFactNotes(item: Item, uid: string): Promise<Item> {
    if (!this.noteLane) return item
    try {
      const notes = await this.noteLane.headTextFor(uid)
      return notes === undefined ? item : { ...item, notes }
    } catch {
      /* a head-read failure degrades to the raw notes */
      return item
    }
  }

  /**
   * The notes write hook (tada#8 + the tada#11 clearing switch): run the
   * live-note decider after every non-conversion put — mint/supersede
   * enqueue + the optimistic cache row; cleared notes → the Relation/remove
   * edge op + the cleared-registry entry (see notes-lane.ts). Conversions
   * are skipped: the fact pair owns the note half at done time (contract
   * §7 — the webapp lane's pushFactPair polarity), and the fact-feeder's
   * collect() owns the retarget. Never fails the store write.
   */
  private async runNoteLane(item: Item, conversion: boolean): Promise<void> {
    if (!this.noteLane || conversion) return
    try {
      await this.noteLane.onPut(item)
    } catch {
      /* a note-lane failure never fails the store write; the next put of
         the item re-runs the decider against the same head */
    }
  }

  private async putMapped(
    item: Item,
    type: string,
    build: (item: Item, zone: string) => Record<string, unknown>,
  ): Promise<void> {
    const payload = build(item, this.zone)
    const globalUuid = await this.localStore.getGlobalUuid(item.uid)
    // Conversion detection (the retire translation, 2026-12-28 — mirrors
    // the webapp lane's retire effect, session-lane.ts translateMutation):
    // a Task that NEWLY carries a terminal verdict against its stored
    // payload (done's completedAt, cancel's 'cancelled') is ending by
    // CONVERSION — the queued redrain op becomes a retire (empty payload;
    // a Task never carries a terminal status, task.yaml RESOLUTION), never
    // a full-mirror status amend. The stored terminal payload (written
    // below on every path) is the applied marker: the same comparison on a
    // replayed put reads "not newly terminal" and queues nothing.
    const prior = await this.localStore.getEntity(type, item.uid)
    const conversion = type === TASK_TYPE && isTerminalConversion(item, prior?.payload)
    if (!globalUuid) {
      // Undrained (or brand new): local write; the store doubles as the
      // outbox — works 100% offline.
      const ts = clientTimestamps(item, this.zone)
      await this.localStore.putEntity({
        internal_uuid: item.uid,
        type,
        payload,
        client_created_at: ts.client_created_at,
        client_updated_at: ts.client_updated_at,
      })
      if (conversion && this.postFlip) {
        // The conversion retire rides the queue even though the create is
        // still pending: the queue releases it only once the create has a
        // remap entry (takeAll's hold-back), and drainNow orders create →
        // retire. Without this, a done on a never-drained item would drain
        // a live Task create and nothing would ever retire it.
        await this.redrainQueue!.push({
          internal_uuid: item.uid,
          type,
          client_updated_at: ts.client_updated_at,
        })
      }
      await this.runNoteLane(item, conversion)
      await this.dispatchPut(item, type)
      return
    }
    if (readOnlyRolloverAls.getStore() === true) {
      // Automatic rollover inside a non-mutating op: skip drained records
      // instead of failing the read (§7.2). Both eras — a sweep write to a
      // drained record would spam redrain amends post-flip.
      return
    }
    if (this.postFlip) {
      // POST-FLIP (C4, §8 ruling 3): "local write + queued redrain" — the
      // edit applies optimistically to the local §6 copy NOW (the record is
      // drained, so refreshDrainedCache is the sanctioned write) and queues
      // a full-mirror amend on the existing app-key drain lane — or a
      // conversion retire when the write is a terminal flip; Core is the
      // truth and the cache converges via the cache-refresh re-pull.
      const ts = clientTimestamps(item, this.zone)
      await this.localStore.refreshDrainedCache({
        internal_uuid: item.uid,
        type,
        payload,
        client_created_at: ts.client_created_at,
        client_updated_at: ts.client_updated_at,
        revision: prior?.revision ?? 1,
      })
      if (conversion) {
        await this.redrainQueue!.push({
          internal_uuid: item.uid,
          type,
          client_updated_at: ts.client_updated_at,
        })
      } else {
        await this.redrainQueue!.push({
          internal_uuid: item.uid,
          type,
          payload: stripAppLocal(payload),
          client_updated_at: ts.client_updated_at,
        })
      }
      await this.runNoteLane(item, conversion)
      await this.dispatchPut(item, type)
      return
    }
    // Explicit mutation of an already-drained record: Core FIRST (§7.2).
    const client = this.getCoreClient()
    if (!client) {
      throw new DrainedRecordReadOnlyError(item.uid, globalUuid)
    }
    try {
      await client.edit(globalUuid, { set: stripAppLocal(payload) })
    } catch {
      // Core unreachable / non-200: fail closed — the local read-only cache
      // is never mutated while offline (§7.2).
      throw new DrainedRecordReadOnlyError(item.uid, globalUuid)
    }
    // 200 OK → refresh the read-only local cache so it mirrors Core truth.
    const ts = clientTimestamps(item, this.zone)
    await this.localStore.refreshDrainedCache({
      internal_uuid: item.uid,
      type,
      payload,
      client_created_at: ts.client_created_at,
      client_updated_at: ts.client_updated_at,
      revision: prior?.revision ?? 1,
    })
    await this.runNoteLane(item, conversion)
    await this.dispatchPut(item, type)
  }

  /** The notify → Trigger coupling point (Slice B half 2): every
   *  successful application of an item/template feeds the dispatcher.
   *  AWAITED — the effect must be durably queued before the store write
   *  returns (offline-queued like the write itself); the dispatcher's
   *  flush stays backgrounded. Never on read-only-rollover sweeps
   *  (unreached: they return above). */
  private async dispatchPut(item: Item, type: string): Promise<void> {
    try {
      await this.triggerDispatch?.onPut(item, type === RECURRENCE_TYPE)
    } catch {
      /* a dispatch hook failure never fails the store write */
    }
  }

  private async deleteLocal(type: string, uid: string): Promise<void> {
    const globalUuid = await this.localStore.getGlobalUuid(uid)
    if (globalUuid) {
      throw new DrainedRecordReadOnlyError(uid, globalUuid)
    }
    await this.localStore.deleteEntity(type, uid)
    try {
      await this.triggerDispatch?.onDelete(uid, type === RECURRENCE_TYPE)
    } catch {
      /* a dispatch hook failure never fails the store write */
    }
  }
}
