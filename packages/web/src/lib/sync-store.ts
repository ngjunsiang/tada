/**
 * LocalStore — the browser-side replica of the tada store that runs @tada/core's
 * exact query + command logic against in-memory Maps hydrated from IndexedDB
 * (offline-first Layer 2). All reads go through core's own query handlers, so
 * detail cards, day views, search, review, chains, and tags work identically
 * offline (warm or cold boot).
 *
 * Mutations go through core's command handlers against THIS store, then
 * mirror the written rows into IndexedDB — the same shape a server replay
 * will produce, so the post-flush sync.pull converges cleanly.
 */
import {
  dispatch,
  nowNaive,
  defaultZone,
  ItemSchema,
  SnapshotSchema,
  type Command,
  type CommandResult,
  type Ctx,
  type Item,
  type Snapshot,
  type Store,
  type SyncPullResult,
} from '@tada/core'
import {
  idbAllItems,
  idbAllSeries,
  idbAllSnapshotDates,
  idbAllSnapshots,
  idbClearSnapshots,
  idbDeleteItems,
  idbDeleteSeries,
  idbGetMeta,
  idbGetSnapshot,
  idbGetTemplate,
  idbGetItem,
  idbPutItems,
  idbPutSeries,
  idbPutSnapshots,
  idbSetMeta,
  outboxAll,
  outboxCount,
} from './offline-db.js'

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'pending' | 'auth-expired' | 'error'

interface StoreListener {
  (): void
}

export interface LocalStoreSnapshot {
  ready: boolean
  syncStatus: SyncStatus
  pendingCount: number
  syncError: string | null
}

function zone(): string {
  return defaultZone()
}

function ctxNow(): Ctx {
  const z = zone()
  return { zone: z, now: nowNaive(z) }
}

/**
 * MemoryStore implements @tada/core's Store interface over Maps. Both the
 * memory layer and the IDB mirror are written together by LocalStore.
 */
class MemoryStore implements Store {
  readonly items = new Map<string, Item>()
  readonly series = new Map<string, Item>()
  readonly snapshots = new Map<string, Snapshot>()

  async getItem(uid: string): Promise<Item | null> {
    return this.items.get(uid) ?? null
  }
  async putItem(item: Item): Promise<void> {
    this.items.set(item.uid, item)
  }
  async listItems(): Promise<Item[]> {
    return [...this.items.values()]
  }
  async getTemplate(uid: string): Promise<Item | null> {
    return this.series.get(uid) ?? null
  }
  async putTemplate(item: Item): Promise<void> {
    this.series.set(item.uid, item)
  }
  async listTemplates(): Promise<Item[]> {
    return [...this.series.values()]
  }
  async getSnapshot(date: string): Promise<Snapshot | null> {
    return this.snapshots.get(date) ?? null
  }
  async appendSnapshotEntries(date: string, entries: Snapshot['entries'], timeZone: string): Promise<void> {
    const snap = this.snapshots.get(date) ?? { date, timeZone, entries: [] }
    const have = new Set(snap.entries.map((e) => e.uid))
    snap.entries = [...snap.entries, ...entries.filter((e) => !have.has(e.uid))]
    this.snapshots.set(date, snap)
  }
  async listSnapshotDates(): Promise<string[]> {
    return [...this.snapshots.keys()].sort()
  }
}

function safeParseItem(raw: unknown): Item | null {
  const parsed = ItemSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function safeParseSnapshot(raw: unknown): Snapshot | null {
  const parsed = SnapshotSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

class LocalStoreSingleton {
  readonly memory = new MemoryStore()
  ready = false
  private readyPromise: Promise<void> | null = null
  private listeners = new Set<StoreListener>()
  /** Stable external snapshot (useSyncExternalStore requires a cached value —
   *  a fresh object per call re-renders forever). Rebuilt on every emit. */
  private snapshotCache: LocalStoreSnapshot = { ready: false, syncStatus: 'idle', pendingCount: 0, syncError: null }
  /** Test hook: pin the dispatch clock so component tests can render items in
   *  arbitrary states without the first dispatch's rollover sweep floating them. */
  private testCtx: Ctx | null = null

  syncStatus: SyncStatus = 'idle'
  pendingCount = 0
  syncError: string | null = null
  /** Cursor bookkeeping for delta sync. */
  syncCursor = 0
  dbEpoch: string | null = null

  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(): void {
    this.snapshotCache = {
      ready: this.ready,
      syncStatus: this.syncStatus,
      pendingCount: this.pendingCount,
      syncError: this.syncError,
    }
    for (const fn of this.listeners) fn()
  }

  setSyncStatus(status: SyncStatus): void {
    if (this.syncStatus !== status) {
      this.syncStatus = status
      this.emit()
    }
  }

  setPendingCount(n: number): void {
    if (this.pendingCount !== n) {
      this.pendingCount = n
      // Derive a base status: pending beats idle, never overrides active states.
      if (this.syncStatus === 'idle' || this.syncStatus === 'pending') {
        this.syncStatus = n > 0 ? 'pending' : 'idle'
      }
      this.emit()
    }
  }

  setSyncError(message: string | null): void {
    const next = message
    if (this.syncError !== next) {
      this.syncError = next
      if (next !== null && this.syncStatus !== 'auth-expired') this.setSyncStatus('error')
      if (next === null && this.syncStatus === 'error') this.setSyncStatus('idle')
      this.emit()
    }
  }

  /** User dismissed the error banner — clear it (the next failure re-raises). */
  dismissSyncError(): void {
    this.syncError = null
    if (this.syncStatus === 'error') this.syncStatus = 'idle'
    this.emit()
  }

  snapshotState(): LocalStoreSnapshot {
    return this.snapshotCache
  }

  async ensureReady(): Promise<void> {
    if (this.ready) return
    this.readyPromise ??= this.hydrate()
    await this.readyPromise
  }

  private async hydrate(): Promise<void> {
    const [rawItems, rawSeries, rawSnaps] = await Promise.all([
      idbAllItems(),
      idbAllSeries(),
      idbAllSnapshots(),
    ])
    for (const raw of rawItems) {
      const item = safeParseItem(raw)
      if (item) this.memory.items.set(item.uid, item)
    }
    for (const raw of rawSeries) {
      const item = safeParseItem(raw)
      if (item) this.memory.series.set(item.uid, item)
    }
    for (const raw of rawSnaps) {
      const snap = safeParseSnapshot(raw)
      if (snap) this.memory.snapshots.set(snap.date, snap)
    }
    this.syncCursor = await idbGetMeta<number>('syncCursor', 0)
    this.dbEpoch = await idbGetMeta<string | null>('dbEpoch', null)
    this.pendingCount = await outboxCount()
    if (this.pendingCount > 0 && this.syncStatus === 'idle') this.syncStatus = 'pending'
    this.ready = true
    this.emit()
  }

  /** Apply a sync.pull payload to memory + IDB (full or incremental). */
  async applySyncPull(payload: SyncPullResult): Promise<void> {
    if (payload.full) {
      // Replace-on-full: clear memory and delete every IDB row before writing
      // the fresh snapshot's rows.
      const staleItemUids = [...this.memory.items.keys()]
      const staleSeriesUids = [...this.memory.series.keys()]
      this.memory.items.clear()
      this.memory.series.clear()
      this.memory.snapshots.clear()
      await idbDeleteItems(staleItemUids)
      await idbDeleteSeries(staleSeriesUids)
      await idbClearSnapshots()
    }
    for (const item of payload.items) {
      const parsed = safeParseItem(item)
      if (!parsed) continue
      this.memory.items.set(parsed.uid, parsed)
    }
    for (const template of payload.series) {
      const parsed = safeParseItem(template)
      if (!parsed) continue
      this.memory.series.set(parsed.uid, parsed)
    }
    for (const snap of payload.snapshots) {
      const parsed = safeParseSnapshot(snap)
      if (!parsed) continue
      this.memory.snapshots.set(parsed.date, parsed)
    }
    if (payload.deletedItems.length > 0) {
      for (const uid of payload.deletedItems) this.memory.items.delete(uid)
      await idbDeleteItems(payload.deletedItems)
    }
    if (payload.deletedSeries.length > 0) {
      for (const uid of payload.deletedSeries) this.memory.series.delete(uid)
      await idbDeleteSeries(payload.deletedSeries)
    }
    await idbPutItems([...this.memory.items.values()])
    await idbPutSeries([...this.memory.series.values()])
    await idbPutSnapshots([...this.memory.snapshots.values()])
    this.syncCursor = payload.syncCursor
    this.dbEpoch = payload.dbEpoch
    await idbSetMeta('syncCursor', this.syncCursor)
    await idbSetMeta('dbEpoch', this.dbEpoch)
    this.emit()
  }

  /** Persist one locally-mutated item or template to IDB. */
  async persistUpsert(item: Item, isTemplate: boolean): Promise<void> {
    if (isTemplate) await idbPutSeries([item])
    else await idbPutItems([item])
  }

  /** Persist one locally-mutated snapshot day to IDB. */
  async persistSnapshot(date: string): Promise<void> {
    const snap = this.memory.snapshots.get(date)
    if (snap) await idbPutSnapshots([snap])
  }

  async persistOutboxCount(): Promise<void> {
    this.setPendingCount(await outboxCount())
  }

  /** Run one of @tada/core's commands against the local replica — queries and
   *  mutations both, so offline behavior is byte-identical to the server's. */
  async dispatchLocal(cmd: Command): Promise<CommandResult> {
    await this.ensureReady()
    const result = await dispatch(this.memory, cmd, this.testCtx ?? ctxNow())
    // Mirror any rows the command touched into IDB. Cheap approach: persist
    // the full touched row sets (the store is small — typically <10k rows).
    if (MUTATING_OPS.has(cmd.op)) {
      await idbPutItems([...this.memory.items.values()])
      await idbPutSeries([...this.memory.series.values()])
      await idbPutSnapshots([...this.memory.snapshots.values()])
    }
    return result
  }

  /** Diagnostics: raw IDB rows (tests). */
  async idbCounts(): Promise<{ items: number; series: number; snapshots: number; outbox: number }> {
    const [items, series, snapshots, outbox] = await Promise.all([
      idbAllItems(),
      idbAllSeries(),
      idbAllSnapshots(),
      outboxAll(),
    ])
    return { items: items.length, series: series.length, snapshots: snapshots.length, outbox: outbox.length }
  }

  /** Test isolation: forget everything in memory so the next ensureReady()
   *  re-hydrates from (a freshly recreated) IndexedDB. The pinned test clock
   *  survives — seeding happens after reset and past-slot seeds rely on it. */
  resetForTests(): void {
    this.memory.items.clear()
    this.memory.series.clear()
    this.memory.snapshots.clear()
    this.ready = false
    this.readyPromise = null
    this.syncCursor = 0
    this.dbEpoch = null
    this.pendingCount = 0
    this.syncError = null
    this.syncStatus = 'idle'
    this.emit()
  }

  /** Test hook: pin the dispatch clock (see testCtx above). */
  setTestCtx(ctx: Ctx | null): void {
    this.testCtx = ctx
  }
}

const MUTATING_OPS = new Set([
  'add', 'done', 'cancel', 'edit', 'schedule', 'unschedule', 'defer', 'focus', 'notify', 'tag', 'link', 'followon',
])

export const localStore = new LocalStoreSingleton()

/** UI helper for the dismissible sync-error chip. */
export function setSyncErrorDismissed(): void {
  localStore.dismissSyncError()
}

/** Direct IDB reads used by tests and hydration diagnostics. */
export const idbReads = { idbGetItem, idbGetTemplate, idbGetSnapshot, idbAllSnapshotDates }
