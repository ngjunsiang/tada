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
  idbDeleteItems,
  idbDeleteSeries,
  idbDeleteSnapshots,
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
import { isElectronRuntime, type AppkitStatus } from './electron-bridge.js'
import { dispatchFactBacked } from './fact-backed.js'

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'pending' | 'auth-expired' | 'error'

/**
 * Which lane the current `syncError` came from (dead-letter ruling,
 * 2026-12-17): `retryable` errors are transport-class (the chip's retry
 * button is meaningful); `dead-letter` errors inform about terminal
 * `rejected` journal entries (no remediation path — the chip drops the
 * retry button and auto-retires the letters after 15 s). Meaningful only
 * while `syncError !== null`.
 */
export type SyncErrorKind = 'retryable' | 'dead-letter'

interface StoreListener {
  (): void
}

/** UX-P8 progressive hydration: live walk progress, surfaced by sessionPull
 *  while the companion walk is applying its durable chunks (newest-first) to
 *  the visible store. Null = no walk in progress. */
export interface WalkProgress {
  /**
   * P4: the pull's mode — 'delta' pairs the chip's numbers as changes
   * applied / total changes, absent/'full' pairs facts applied / total
   * facts (pre-P4 callers never set it). The copy is the same plain
   * `syncing … (a/b)` for both (operator ruling 2026-12-17).
   */
  mode?: 'full' | 'delta'
  /** Entity types are still walking (`facts` from the first journal flush on). */
  phase: 'entities' | 'facts'
  /** Fact rows applied to the visible store so far (the accumulated chunks). */
  factsApplied: number
  /**
   * The walk's known total: full walks = the probe's fact-journal total,
   * delta walks = the delta's total change count (probe-derived: changed
   * rows + the vanished drop list). Null when unknown — the chip then
   * renders bare `syncing …`.
   */
  factsTotal: number | null
  /** Distinct `metadata.day`s hydrated so far (debug-surface material —
   *  no longer part of the chip copy). */
  daysHydrated: number
  /**
   * P4 delta mode only: chunk rows applied so far — the delta chip's
   * numerator (the vanished drops are not chunk rows and never count in).
   */
  changesApplied?: number
}

export interface LocalStoreSnapshot {
  ready: boolean
  syncStatus: SyncStatus
  pendingCount: number
  syncError: string | null
  /** The syncError's lane ({@link SyncErrorKind}) — retryable vs dead-letter. */
  syncErrorKind: SyncErrorKind
  /** Non-null while a session-lane walk is progressively applying (UX-P8). */
  walkProgress: WalkProgress | null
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

  /** Dirty-key tracking (M2): the rows written since the last `resetDirty()`.
   *  LocalStore persists ONLY these to IndexedDB — a mutation is 1–2 rows,
   *  never a 12k-row rewrite of the whole replica. */
  readonly dirtyItems = new Set<string>()
  readonly dirtySeries = new Set<string>()
  readonly dirtySnapshots = new Set<string>()

  /** Reset the dirty sets — called before every dispatch so each dispatch
   *  persists exactly the rows IT touched. */
  resetDirty(): void {
    this.dirtyItems.clear()
    this.dirtySeries.clear()
    this.dirtySnapshots.clear()
  }

  async getItem(uid: string): Promise<Item | null> {
    return this.items.get(uid) ?? null
  }
  async putItem(item: Item): Promise<void> {
    this.items.set(item.uid, item)
    this.dirtyItems.add(item.uid)
  }
  async listItems(): Promise<Item[]> {
    return [...this.items.values()]
  }
  async getTemplate(uid: string): Promise<Item | null> {
    return this.series.get(uid) ?? null
  }
  async putTemplate(item: Item): Promise<void> {
    this.series.set(item.uid, item)
    this.dirtySeries.add(item.uid)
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
    this.dirtySnapshots.add(date)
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
  /** Bumped by every resetForTests(): an in-flight hydration from BEFORE the
   *  reset must discard itself instead of marking the store ready with stale
   *  rows (a late query/mutation from the previous test otherwise races the
   *  next test's freshReplica seeding). */
  private resetGeneration = 0
  private listeners = new Set<StoreListener>()
  /** Stable external snapshot (useSyncExternalStore requires a cached value —
   *  a fresh object per call re-renders forever). Rebuilt on every emit. */
  private snapshotCache: LocalStoreSnapshot = {
    ready: false,
    syncStatus: 'idle',
    pendingCount: 0,
    syncError: null,
    syncErrorKind: 'retryable',
    walkProgress: null,
  }
  /** Test hook: pin the dispatch clock so component tests can render items in
   *  arbitrary states without the first dispatch's rollover sweep floating them. */
  private testCtx: Ctx | null = null

  syncStatus: SyncStatus = 'idle'
  pendingCount = 0
  syncError: string | null = null
  syncErrorKind: SyncErrorKind = 'retryable'
  /** UX-P8: walk progress for the status chip (null = no walk in progress). */
  walkProgress: WalkProgress | null = null
  /** Cursor bookkeeping for delta sync. */
  syncCursor = 0
  dbEpoch: string | null = null

  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  // ============================================================================
  // F1 (tada#3): walk-scoped emit coalescing. The walk pipeline used to emit
  // per chunk (applySyncPull + setWalkProgress → two full-Shell re-renders
  // per chunk via useLocalStoreVersion) — the measured 160-260ms/chunk
  // contend with every keystroke. sessionPull now wraps a walk in
  // begin/endCoalescedEmits: suppressed emits still rebuild the external
  // snapshot (anyone READING between frames stays current) but defer the
  // listener notification to the walk's coalescer (session-lane.ts), which
  // delivers at ≤4 Hz with a guaranteed final flush at walk end. Callers
  // OUTSIDE a walk keep the immediate notify (non-walk behavior unchanged).
  // ============================================================================
  private coalesceDepth = 0
  private coalescePending = false
  private coalesceNotify: (() => void) | null = null

  /** Begin coalescing emits (walk scope, session-lane.ts only). Every emit
   *  suppressed while the scope is open pings `onSuppressedEmit` — the walk
   *  coalescer's schedule (it owns the cadence). Pairs nest defensively. */
  beginCoalescedEmits(onSuppressedEmit: () => void): void {
    this.coalesceDepth += 1
    this.coalesceNotify = onSuppressedEmit
  }

  /** Close the walk scope: a still-pending notification flushes NOW (the
   *  walk's guaranteed final flush backstop — the coalescer's own flushNow
   *  runs first, this only catches emits that landed in between). */
  endCoalescedEmits(): void {
    this.coalesceDepth = Math.max(0, this.coalesceDepth - 1)
    this.coalesceNotify = null
    if (this.coalesceDepth === 0 && this.coalescePending) {
      this.coalescePending = false
      this.emit(true)
    }
  }

  /** The walk coalescer's flush step: deliver every emit suppressed since
   *  the previous flush as ONE listener notification (useSyncExternalStore
   *  subscribers re-read the fresh snapshot cache). No-op when nothing was
   *  suppressed. */
  flushCoalescedEmits(): void {
    if (this.coalescePending) {
      this.coalescePending = false
      this.emit(true)
    }
  }

  private emit(force = false): void {
    this.snapshotCache = {
      ready: this.ready,
      syncStatus: this.syncStatus,
      pendingCount: this.pendingCount,
      syncError: this.syncError,
      syncErrorKind: this.syncErrorKind,
      walkProgress: this.walkProgress,
    }
    if (!force && this.coalesceDepth > 0) {
      this.coalescePending = true
      this.coalesceNotify?.()
      return
    }
    for (const fn of this.listeners) fn()
  }

  /** UX-P8: publish walk progress (or clear it with null). Each update passes
   *  a FRESH object — emit() rebuilds the snapshot cache, so the chip's
   *  useSyncExternalStore sees a new identity per chunk and re-renders. Under
   *  F1's walk scope the FIELD still updates per chunk (cheap), but the
   *  notification rides the walk coalescer (≤4 Hz) — the chip renders as the
   *  walk progresses without a full-Shell render per chunk. */
  setWalkProgress(progress: WalkProgress | null): void {
    this.walkProgress = progress
    this.emit()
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

  /** Transport-class sync error (retryable lane — the chip keeps its retry button). */
  setSyncError(message: string | null): void {
    this.setError(message, 'retryable')
  }

  /**
   * Dead-letter error (operator UX ruling 2026-12-17): the message renders
   * through the same sync-error chip state, but the kind marks it terminal —
   * the chip drops the retry button and auto-retires the letters. Null
   * clears it exactly like `setSyncError(null)`.
   */
  setSyncDeadLetter(message: string | null): void {
    this.setError(message, 'dead-letter')
  }

  /** Shared error lane: `setSyncError`'s exact status transitions, plus the kind stamp. */
  private setError(message: string | null, kind: SyncErrorKind): void {
    const nextKind: SyncErrorKind = message === null ? 'retryable' : kind
    if (this.syncError !== message || this.syncErrorKind !== nextKind) {
      this.syncError = message
      this.syncErrorKind = nextKind
      if (message !== null && this.syncStatus !== 'auth-expired') this.setSyncStatus('error')
      if (message === null && this.syncStatus === 'error') this.setSyncStatus('idle')
      this.emit()
    }
  }

  /** User dismissed the error banner — clear it (the next failure re-raises). */
  dismissSyncError(): void {
    this.syncError = null
    this.syncErrorKind = 'retryable'
    if (this.syncStatus === 'error') this.syncStatus = 'idle'
    this.emit()
  }

  /** Electron runtime: the main process owns the store — a pushed
   *  `store-changed` event bumps the replica version so the chip and every
   *  `useLocalStoreVersion` subscriber re-render (queries invalidate via the
   *  live bridge in live.ts). */
  bumpVersion(): void {
    this.emit()
  }

  /** Electron runtime: fold a pushed AppkitStatus (the `drain-status` event, or
   *  a drain result) into the sync chip state — the Electron analogue of the
   *  outbox-count/pull bookkeeping the web engine does. An unenrolled store is
   *  fully local-first: the chip shows the clear local-only label ('offline');
   *  enrolled maps pending/error/idle exactly like the web outbox does. */
  applyAppkitStatus(status: AppkitStatus): void {
    this.pendingCount = status.pendingCount
    if (!status.enrolled) {
      this.syncError = null
      this.syncErrorKind = 'retryable'
      this.syncStatus = 'offline'
      this.emit()
      return
    }
    if (status.lastDrainError) {
      this.syncError = status.lastDrainError.message
      this.syncErrorKind = 'retryable'
      this.syncStatus = 'error'
      this.emit()
      return
    }
    this.syncError = null
    this.syncErrorKind = 'retryable'
    this.syncStatus = status.pendingCount > 0 ? 'pending' : 'idle'
    this.emit()
  }

  snapshotState(): LocalStoreSnapshot {
    return this.snapshotCache
  }

  /** Set by beginResetForTests() until completeSeed(): while held, every
   *  ensureReady() caller (including an in-flight flush from the previous
   *  test) waits instead of hydrating the wiped-but-not-yet-reseeded
   *  database — which would mark the store ready with EMPTY memory. */
  private seedLock: Promise<void> | null = null

  async ensureReady(): Promise<void> {
    // Electron runtime: the main process owns the store — the renderer keeps
    // no IndexedDB replica and has nothing to hydrate. Mark ready so the
    // local-backed queries (now IPC calls through the bridge) enable at once.
    if (isElectronRuntime()) {
      if (!this.ready) {
        this.ready = true
        this.emit()
      }
      return
    }
    for (;;) {
      if (this.seedLock) {
        await this.seedLock
        continue
      }
      if (this.ready) return
      const gen = this.resetGeneration
      this.readyPromise ??= this.hydrate()
      await this.readyPromise
      if (gen === this.resetGeneration && this.ready) return
      // A resetForTests() ran while this hydration was in flight — discard
      // it and re-hydrate against the fresh (reseeded) state.
      this.readyPromise = null
    }
  }

  /** Test isolation, phase 1: forget everything. The caller then seeds IDB
   *  rows and calls completeSeed(). Concurrent ensureReady() callers are
   *  parked on the seed lock (see above). */
  beginResetForTests(): void {
    this.memory.items.clear()
    this.memory.series.clear()
    this.memory.snapshots.clear()
    this.memory.resetDirty()
    this.ready = false
    this.readyPromise = null
    this.resetGeneration++
    this.syncCursor = 0
    this.dbEpoch = null
    this.pendingCount = 0
    this.syncError = null
    this.syncErrorKind = 'retryable'
    this.syncStatus = 'idle'
    this.walkProgress = null
    // F1: a walk killed mid-flight in a PREVIOUS test (fake timers discarded
    // under it) must not leak its suppression scope into this one.
    this.coalesceDepth = 0
    this.coalescePending = false
    this.coalesceNotify = null
    this.seedLock = new Promise<void>((resolve) => {
      this.releaseSeedLock = resolve
    })
    this.emit()
  }

  private releaseSeedLock: (() => void) | null = null

  /** Test isolation, phase 2: the IDB seed is written — release the gate and
   *  hydrate fresh (also the re-entry point for the parked callers). */
  async completeSeed(): Promise<void> {
    this.seedLock = null
    this.releaseSeedLock?.()
    this.releaseSeedLock = null
    await this.ensureReady()
  }

  private async hydrate(): Promise<void> {
    const gen = this.resetGeneration
    const [rawItems, rawSeries, rawSnaps] = await Promise.all([
      idbAllItems(),
      idbAllSeries(),
      idbAllSnapshots(),
    ])
    // A resetForTests() during hydration (freshReplica) superseded this pass
    // — filling memory here would resurrect stale rows; ensureReady retries.
    if (gen !== this.resetGeneration) return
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

  /** Apply a sync.pull payload to memory + IDB. A full payload — which the
   *  engine hands over EXACTLY ONCE per sync, with every page accumulated —
   *  replaces the replica atomically (stale uids not in the accumulated set
   *  are gone). An incremental payload writes ONLY the delta rows (M3), never
   *  the whole store. Returns whether anything changed: a zero-delta pull
   *  (S6) must not emit or invalidate downstream queries.
   *
   *  F3 (tada#3): the full replace is an ATOMIC SWAP. The old order cleared
   *  memory synchronously, then awaited the stale rows' IDB deletes before
   *  repopulating — an edit resolving inside that window scanned an EMPTY
   *  map and threw core's `no item matches` (the operator-visible
   *  "no-id-found"). Now the payload is parsed first (pure) and memory
   *  swaps in ONE synchronous block (no awaits inside — a resolve lands
   *  entirely before or after it, never on an empty replica); the IDB
   *  deletes happen after/behind and cover only stale∖incoming, since the
   *  incoming rows are rewritten by the put phase anyway. */
  async applySyncPull(payload: SyncPullResult): Promise<boolean> {
    const full = payload.full
    // Parse the incoming rows FIRST (pure — no memory, no IDB).
    const incomingItems = new Map<string, Item>()
    for (const item of payload.items) {
      const parsed = safeParseItem(item)
      if (parsed) incomingItems.set(parsed.uid, parsed)
    }
    const incomingSeries = new Map<string, Item>()
    for (const template of payload.series) {
      const parsed = safeParseItem(template)
      if (parsed) incomingSeries.set(parsed.uid, parsed)
    }
    const incomingSnaps = new Map<string, Snapshot>()
    for (const snap of payload.snapshots) {
      const parsed = safeParseSnapshot(snap)
      if (parsed) incomingSnaps.set(parsed.date, parsed)
    }
    let staleItemUids: string[] = []
    let staleSeriesUids: string[] = []
    let staleSnapDates: string[] = []
    if (full) {
      // Replace-on-full as the atomic swap (see the doc above): delete the
      // stale∖incoming keys, then set the incoming rows — all in one
      // synchronous block.
      staleItemUids = [...this.memory.items.keys()].filter((uid) => !incomingItems.has(uid))
      staleSeriesUids = [...this.memory.series.keys()].filter((uid) => !incomingSeries.has(uid))
      staleSnapDates = [...this.memory.snapshots.keys()].filter((date) => !incomingSnaps.has(date))
      for (const uid of staleItemUids) this.memory.items.delete(uid)
      for (const item of incomingItems.values()) this.memory.items.set(item.uid, item)
      for (const uid of staleSeriesUids) this.memory.series.delete(uid)
      for (const item of incomingSeries.values()) this.memory.series.set(item.uid, item)
      for (const date of staleSnapDates) this.memory.snapshots.delete(date)
      for (const snap of incomingSnaps.values()) this.memory.snapshots.set(snap.date, snap)
    }
    const parsedItems: Item[] = [...incomingItems.values()]
    const parsedSeries: Item[] = [...incomingSeries.values()]
    const parsedSnaps: Snapshot[] = [...incomingSnaps.values()]
    if (!full) {
      // Incremental (M3): write ONLY the delta rows into memory — the full
      // path's swap above already did.
      for (const item of parsedItems) this.memory.items.set(item.uid, item)
      for (const item of parsedSeries) this.memory.series.set(item.uid, item)
      for (const snap of parsedSnaps) this.memory.snapshots.set(snap.date, snap)
    }
    // The IDB deletes happen AFTER the swap (behind the awaits), and a full
    // replace deletes only stale∖incoming (F3) — the incoming rows are
    // rewritten by the put phase below anyway.
    if (full) {
      if (staleItemUids.length > 0) await idbDeleteItems(staleItemUids)
      if (staleSeriesUids.length > 0) await idbDeleteSeries(staleSeriesUids)
      if (staleSnapDates.length > 0) await idbDeleteSnapshots(staleSnapDates)
    }
    if (payload.deletedItems.length > 0) {
      for (const uid of payload.deletedItems) this.memory.items.delete(uid)
      await idbDeleteItems(payload.deletedItems)
    }
    if (payload.deletedSeries.length > 0) {
      for (const uid of payload.deletedSeries) this.memory.series.delete(uid)
      await idbDeleteSeries(payload.deletedSeries)
    }
    // M3: persist exactly the payload rows — incremental pulls NEVER rewrite
    // every replica row, and a full pull writes the accumulated snapshot once.
    if (full) {
      await idbPutItems([...this.memory.items.values()])
      await idbPutSeries([...this.memory.series.values()])
      await idbPutSnapshots([...this.memory.snapshots.values()])
    } else {
      if (parsedItems.length > 0) await idbPutItems(parsedItems)
      if (parsedSeries.length > 0) await idbPutSeries(parsedSeries)
      if (parsedSnaps.length > 0) await idbPutSnapshots(parsedSnaps)
    }
    const rowsTouched =
      parsedItems.length + parsedSeries.length + parsedSnaps.length + payload.deletedItems.length + payload.deletedSeries.length
    const metaChanged = this.syncCursor !== payload.syncCursor || this.dbEpoch !== payload.dbEpoch
    this.syncCursor = payload.syncCursor
    this.dbEpoch = payload.dbEpoch
    if (metaChanged) {
      await idbSetMeta('syncCursor', this.syncCursor)
      await idbSetMeta('dbEpoch', this.dbEpoch)
    }
    // S6: a zero-delta incremental pull changed nothing — skip the emit so
    // chip subscribers don't churn (the engine skips query invalidation too).
    const changed = full || rowsTouched > 0
    if (changed) this.emit()
    return changed
  }

  /** Force the next sync.pull into a full snapshot (S3): after a quarantine
   *  the replica is diverged from server truth — dropping the cursor makes
   *  the next pull replace it cleanly. Local rows stay readable meanwhile. */
  async resetSyncCursorForResync(): Promise<void> {
    this.syncCursor = 0
    this.dbEpoch = null
    await idbSetMeta('syncCursor', this.syncCursor)
    await idbSetMeta('dbEpoch', this.dbEpoch)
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
   *  mutations both, so offline behavior is byte-identical to the server's.
   *  Only the rows THIS dispatch touched (dirty tracking, M2) mirror into IDB:
   *  typically 1–2 rows, never the whole store. Query dispatches persist
   *  nothing unless the boot rollover sweep actually floated something.
   *
   *  S1 (retirement recon §6 item 2): a resolve miss on a uid the snapshot
   *  journal still holds (a done/cancelled Task retired by the drain — its
   *  timeline row renders from the Event fact) retries against the
   *  fact-backed projection overlay, so `show` resolves the history card and
   *  mutations get core's own alreadyDone / frozen verdicts instead of the
   *  raw `no item matches`. The projection is never persisted (fact-backed.ts
   *  NO RESURRECTION) — the dirty sets below only ever carry live rows. */
  async dispatchLocal(cmd: Command): Promise<CommandResult> {
    await this.ensureReady()
    this.memory.resetDirty()
    const ctx = this.testCtx ?? ctxNow()
    let result: CommandResult
    try {
      result = await dispatch(this.memory, cmd, ctx)
    } catch (err) {
      const backed = await dispatchFactBacked(this.memory, cmd, err, ctx)
      if (backed === null) throw err
      result = backed
    }
    await this.persistDirty()
    return result
  }

  /** Persist the dirty rows (M2). Every set read here was filled by the
   *  dispatch that just ran; empty sets skip their IDB call entirely. */
  private async persistDirty(): Promise<void> {
    const m = this.memory
    if (m.dirtyItems.size > 0) {
      await idbPutItems([...m.items.values()].filter((it) => m.dirtyItems.has(it.uid)))
    }
    if (m.dirtySeries.size > 0) {
      await idbPutSeries([...m.series.values()].filter((it) => m.dirtySeries.has(it.uid)))
    }
    if (m.dirtySnapshots.size > 0) {
      await idbPutSnapshots([...m.snapshots.values()].filter((s) => m.dirtySnapshots.has(s.date)))
    }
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

  /** Test reset (cold-reload simulation): forget everything in memory so the
   *  next ensureReady() re-hydrates from the CURRENT IndexedDB — callers that
   *  also reseed IDB use the beginResetForTests/completeSeed pair instead.
   *  The pinned test clock survives; past-slot seeds rely on it. */
  resetForTests(): void {
    this.memory.items.clear()
    this.memory.series.clear()
    this.memory.snapshots.clear()
    this.memory.resetDirty()
    this.ready = false
    this.readyPromise = null
    this.resetGeneration++
    this.syncCursor = 0
    this.dbEpoch = null
    this.pendingCount = 0
    this.syncError = null
    this.syncErrorKind = 'retryable'
    this.syncStatus = 'idle'
    this.walkProgress = null
    // F1: same leak-guard as beginResetForTests (see there).
    this.coalesceDepth = 0
    this.coalescePending = false
    this.coalesceNotify = null
    this.emit()
  }

  /** Test hook: pin the dispatch clock (see testCtx above). */
  setTestCtx(ctx: Ctx | null): void {
    this.testCtx = ctx
  }

  /** ENTITY-CREATE TEARDOWN (memogarden#35 defer-reject): delete the
   *  optimistic draft rows of DISCARDED dead-letter creates — the UI's own
   *  optimistic view, which the AFLOAT list enumerates. Nothing else ever
   *  removes them: pull walks never delete client-minted rows (they are
   *  not deletion candidates) and the flush feedback never touches
   *  rejected effects, so without this the discarded letter's draft kept
   *  projecting afloat forever while Core held nothing (the
   *  forever-ghost). Items AND series templates (an add-with-rrule mints
   *  a Recurrence draft). Returns true when any row was deleted. */
  async discardDraftItems(uids: string[]): Promise<boolean> {
    const deletedItems: string[] = []
    const deletedSeries: string[] = []
    for (const uid of uids) {
      if (this.memory.items.delete(uid)) deletedItems.push(uid)
      if (this.memory.series.delete(uid)) deletedSeries.push(uid)
    }
    if (deletedItems.length === 0 && deletedSeries.length === 0) return false
    if (deletedItems.length > 0) await idbDeleteItems(deletedItems)
    if (deletedSeries.length > 0) await idbDeleteSeries(deletedSeries)
    this.emit()
    return true
  }
}

export const localStore = new LocalStoreSingleton()

/** UI helper for the dismissible sync-error chip. */
export function setSyncErrorDismissed(): void {
  localStore.dismissSyncError()
}

/** Electron runtime: fold a pushed AppkitStatus into the sync chip (see the
 *  singleton method for the mapping). */
export function applyAppkitStatus(status: AppkitStatus): void {
  localStore.applyAppkitStatus(status)
}

/** Direct IDB reads used by tests and hydration diagnostics. */
export const idbReads = { idbGetItem, idbGetTemplate, idbGetSnapshot, idbAllSnapshotDates }
