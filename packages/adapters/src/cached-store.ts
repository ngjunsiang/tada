import { newUid, type Item, type LocalDate, type Snapshot, type SnapshotEntry, type Store, type SyncPullArgs, type SyncPullResult } from '@tada/core'

const DEFAULT_SYNC_LIMIT = 2000
const MAX_SYNC_LIMIT = 5000
const MAX_TOMBSTONES = 10_000

/**
 * Read-through cache over a Store, for the serve process (PRD §9.3): while the
 * server runs it is the single writer, so cached reads can only be invalidated
 * by writes through this same object.
 *
 * Two rules keep the read path warm across writes:
 *  - Writes PATCH the cached lists in place instead of dropping them. The store
 *    is append-only (never deletes), so an upsert by uid is always sufficient;
 *    consumers sort anyway, so list order is not semantics.
 *  - Concurrent cold readers share one in-flight scan. `??=` on the resolved
 *    value would make every simultaneous reader run its own full scan — a
 *    refetch wave right after a write would re-scan the whole store N times.
 *
 * Delta sync (Layer 4): tracks a monotonic revision (`writes`) per mutated
 * item/series/snapshot, tombstone revs for deletions, and a `dbEpoch` UUID
 * bumped whenever `invalidateAll()` resets state (e.g. POST /reload after
 * out-of-band sync/CLI writes).
 */
export class CachedStore implements Store {
  private items: Item[] | null = null
  private itemsScan: Promise<Item[]> | null = null
  private templates: Item[] | null = null
  private templatesScan: Promise<Item[]> | null = null
  private snapshots = new Map<LocalDate, Snapshot | null>()
  private snapshotDates: LocalDate[] | null = null
  private snapshotDatesScan: Promise<LocalDate[]> | null = null
  /** Every cache-writing mutation — the SSE live-sync's change signal (§10.68):
   *  serve compares this before/after each request and broadcasts on a bump. */
  private writeCount = 0
  /** Epoch changes on startup and on invalidateAll (/reload), forcing clients
   *  holding a cursor from a previous epoch to perform a full snapshot sync. */
  private _dbEpoch: string = newUid()
  /** Minimum cursor eligible for incremental delta pull within `_dbEpoch`. */
  private minDeltaRev = 0
  private readonly itemRevs = new Map<string, number>()
  private readonly seriesRevs = new Map<string, number>()
  private readonly snapshotRevs = new Map<LocalDate, number>()
  private readonly deletedItems = new Map<string, number>()
  private readonly deletedSeries = new Map<string, number>()

  private constructor(private readonly inner: Store) {}

  static over(inner: Store): CachedStore {
    return inner instanceof CachedStore ? inner : new CachedStore(inner)
  }

  /** Monotonic count of writes through this store (also bumped by
   *  invalidateAll, since /reload stands in for out-of-band file writes). */
  get writes(): number {
    return this.writeCount
  }

  get dbEpoch(): string {
    return this._dbEpoch
  }

  async getItem(uid: string): Promise<Item | null> {
    return this.inner.getItem(uid)
  }

  async putItem(item: Item): Promise<void> {
    await this.inner.putItem(item)
    this.writeCount++
    this.itemRevs.set(item.uid, this.writeCount)
    this.deletedItems.delete(item.uid)
    if (this.items) upsert(this.items, item)
    else if (this.itemsScan) await upsertWhenLanded(this.itemsScan, item)
  }

  async listItems(): Promise<Item[]> {
    if (this.items) return this.items
    this.itemsScan ??= this.inner
      .listItems()
      .then((items) => {
        this.items = items
        return items
      })
      .finally(() => {
        this.itemsScan = null
      })
    return this.itemsScan
  }

  async getTemplate(uid: string): Promise<Item | null> {
    return this.inner.getTemplate(uid)
  }

  async putTemplate(item: Item): Promise<void> {
    await this.inner.putTemplate(item)
    this.writeCount++
    this.seriesRevs.set(item.uid, this.writeCount)
    this.deletedSeries.delete(item.uid)
    if (this.templates) upsert(this.templates, item)
    else if (this.templatesScan) await upsertWhenLanded(this.templatesScan, item)
  }

  async listTemplates(): Promise<Item[]> {
    if (this.templates) return this.templates
    this.templatesScan ??= this.inner
      .listTemplates()
      .then((items) => {
        this.templates = items
        return items
      })
      .finally(() => {
        this.templatesScan = null
      })
    return this.templatesScan
  }

  async getSnapshot(date: LocalDate): Promise<Snapshot | null> {
    if (!this.snapshots.has(date)) this.snapshots.set(date, await this.inner.getSnapshot(date))
    return this.snapshots.get(date)!
  }

  async appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string): Promise<void> {
    await this.inner.appendSnapshotEntries(date, entries, timeZone)
    this.writeCount++
    this.snapshotRevs.set(date, this.writeCount)
    this.snapshots.delete(date)
    // Same patch-not-drop contract as putItem: a date appended during an
    // in-flight dates scan must still be in the cached list afterwards.
    if (this.snapshotDates) {
      if (!this.snapshotDates.includes(date)) this.snapshotDates.push(date)
    } else if (this.snapshotDatesScan) {
      this.snapshotDatesScan
        .then((dates) => {
          if (!dates.includes(date)) dates.push(date)
        })
        .catch(() => {})
    }
  }

  async listSnapshotDates(): Promise<LocalDate[]> {
    if (this.snapshotDates) return this.snapshotDates
    this.snapshotDatesScan ??= this.inner
      .listSnapshotDates()
      .then((dates) => {
        this.snapshotDates = dates
        return dates
      })
      .finally(() => {
        this.snapshotDatesScan = null
      })
    return this.snapshotDatesScan
  }

  /** Record an item deletion tombstone in-process (e.g. targeted sync removal
   *  within the current dbEpoch) so incremental sync.pull propagates deletedItems. */
  recordDeletedItem(uid: string): void {
    this.writeCount++
    this.itemRevs.delete(uid)
    this.deletedItems.set(uid, this.writeCount)
    if (this.items) {
      const idx = this.items.findIndex((it) => it.uid === uid)
      if (idx !== -1) this.items.splice(idx, 1)
    }
    this.trimTombstones()
  }

  /** Record a series template deletion tombstone within the current dbEpoch. */
  recordDeletedTemplate(uid: string): void {
    this.writeCount++
    this.seriesRevs.delete(uid)
    this.deletedSeries.set(uid, this.writeCount)
    if (this.templates) {
      const idx = this.templates.findIndex((it) => it.uid === uid)
      if (idx !== -1) this.templates.splice(idx, 1)
    }
    this.trimTombstones()
  }

  /** Drop every cached read (used after out-of-band store surgery, e.g. the sync tool). */
  invalidateAll(): void {
    this.items = null
    this.templates = null
    this.snapshots.clear()
    this.snapshotDates = null
    this.itemRevs.clear()
    this.seriesRevs.clear()
    this.snapshotRevs.clear()
    this.deletedItems.clear()
    this.deletedSeries.clear()
    this.writeCount++
    this.minDeltaRev = this.writeCount
    this._dbEpoch = newUid()
  }

  /**
   * Serve full (paginated) or incremental delta sync payloads for offline-first
   * browser replicas.
   *
   * M8: `snapshotRev` is taken BEFORE any rev-map scan or disk/snapshot fetch.
   * Every returned `syncCursor` is `snapshotRev`, never a live count — so any
   * write landing while the payload assembles gets a rev above it and is
   * guaranteed to arrive on the very next pull.
   */
  async pullSync(args: SyncPullArgs, zone: string): Promise<SyncPullResult> {
    const rawLimit = args.limit ?? DEFAULT_SYNC_LIMIT
    const limit = Math.max(1, Math.min(MAX_SYNC_LIMIT, Math.floor(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_SYNC_LIMIT)))

    const snapshotRev = this.writeCount
    const cursor = args.cursor
    const canIncremental =
      typeof cursor === 'number' &&
      Number.isInteger(cursor) &&
      args.pageOffset === undefined &&
      args.dbEpoch === this._dbEpoch &&
      cursor >= this.minDeltaRev &&
      cursor <= snapshotRev

    if (canIncremental) {
      const changedItemUids: string[] = []
      for (const [uid, rev] of this.itemRevs) {
        if (rev > cursor && rev <= snapshotRev) changedItemUids.push(uid)
      }
      const changedSeriesUids: string[] = []
      for (const [uid, rev] of this.seriesRevs) {
        if (rev > cursor && rev <= snapshotRev) changedSeriesUids.push(uid)
      }
      const changedSnapshotDates: LocalDate[] = []
      for (const [date, rev] of this.snapshotRevs) {
        if (rev > cursor && rev <= snapshotRev) changedSnapshotDates.push(date)
      }
      const deletedItems: string[] = []
      for (const [uid, rev] of this.deletedItems) {
        if (rev > cursor && rev <= snapshotRev) deletedItems.push(uid)
      }
      const deletedSeries: string[] = []
      for (const [uid, rev] of this.deletedSeries) {
        if (rev > cursor && rev <= snapshotRev) deletedSeries.push(uid)
      }

      // S5: a delta larger than the page limit (a long offline gap) would
      // arrive as one unbounded multi-MB response — fall back cleanly to the
      // paginated full snapshot instead.
      const totalChanges =
        changedItemUids.length + changedSeriesUids.length + changedSnapshotDates.length + deletedItems.length + deletedSeries.length
      if (totalChanges > limit) {
        return this.fullSnapshotPage(args, limit, zone, snapshotRev)
      }

      const items: Item[] = []
      if (changedItemUids.length > 0) {
        if (this.items) {
          const byUid = new Map(this.items.map((it) => [it.uid, it]))
          for (const uid of changedItemUids) {
            const it = byUid.get(uid) ?? (await this.inner.getItem(uid))
            if (it) items.push(it)
          }
        } else {
          for (const uid of changedItemUids) {
            const it = await this.inner.getItem(uid)
            if (it) items.push(it)
          }
        }
      }

      const series: Item[] = []
      if (changedSeriesUids.length > 0) {
        if (this.templates) {
          const byUid = new Map(this.templates.map((t) => [t.uid, t]))
          for (const uid of changedSeriesUids) {
            const t = byUid.get(uid) ?? (await this.inner.getTemplate(uid))
            if (t) series.push(t)
          }
        } else {
          for (const uid of changedSeriesUids) {
            const t = await this.inner.getTemplate(uid)
            if (t) series.push(t)
          }
        }
      }

      const snapshots: Snapshot[] = []
      for (const date of changedSnapshotDates) {
        const snap = await this.getSnapshot(date)
        if (snap) snapshots.push(snap)
      }

      return {
        type: 'sync',
        full: false,
        dbEpoch: this._dbEpoch,
        syncCursor: snapshotRev,
        hasMore: false,
        nextCursor: null,
        items,
        series,
        snapshots,
        deletedItems,
        deletedSeries,
        zone,
      }
    }

    // Full snapshot sync (cold boot, dbEpoch mismatch, cursor older than the
    // delta log, or a delta too big for one page — S5)
    return this.fullSnapshotPage(args, limit, zone, snapshotRev)
  }

  /** One page of the full snapshot (M1's counterpart server-side: pages are
   *  pure reads — the CLIENT accumulates them and applies once). */
  private async fullSnapshotPage(args: SyncPullArgs, limit: number, zone: string, snapshotRev: number): Promise<SyncPullResult> {
    const offset = Math.max(0, Math.floor(args.pageOffset ?? 0))
    const allItems = [...(await this.listItems())].sort((a, b) => a.uid.localeCompare(b.uid))
    const allSeries = [...(await this.listTemplates())].sort((a, b) => a.uid.localeCompare(b.uid))
    const allDates = [...(await this.listSnapshotDates())].sort()

    const total = allItems.length + allSeries.length + allDates.length
    const end = Math.min(total, offset + limit)

    const itemsStart = Math.min(offset, allItems.length)
    const itemsEnd = Math.min(end, allItems.length)
    const pageItems = allItems.slice(itemsStart, itemsEnd)

    const seriesBase = allItems.length
    const seriesStart = Math.max(0, Math.min(offset - seriesBase, allSeries.length))
    const seriesEnd = Math.max(0, Math.min(end - seriesBase, allSeries.length))
    const pageSeries = allSeries.slice(seriesStart, seriesEnd)

    const snapBase = seriesBase + allSeries.length
    const snapStart = Math.max(0, Math.min(offset - snapBase, allDates.length))
    const snapEnd = Math.max(0, Math.min(end - snapBase, allDates.length))
    const pageDates = allDates.slice(snapStart, snapEnd)
    const pageSnapshots: Snapshot[] = []
    for (const date of pageDates) {
      const snap = await this.getSnapshot(date)
      if (snap) pageSnapshots.push(snap)
    }

    const hasMore = end < total
    return {
      type: 'sync',
      full: true,
      dbEpoch: this._dbEpoch,
      syncCursor: snapshotRev,
      hasMore,
      nextCursor: hasMore ? end : null,
      items: pageItems,
      series: pageSeries,
      snapshots: pageSnapshots,
      deletedItems: [],
      deletedSeries: [],
      zone,
    }
  }

  private trimTombstones(): void {
    const pruneMap = (map: Map<string, number>) => {
      if (map.size <= MAX_TOMBSTONES) return
      const sorted = [...map.entries()].sort((a, b) => a[1] - b[1])
      const excess = map.size - MAX_TOMBSTONES
      let maxPruned = this.minDeltaRev
      for (let i = 0; i < excess; i++) {
        map.delete(sorted[i][0])
        if (sorted[i][1] > maxPruned) maxPruned = sorted[i][1]
      }
      this.minDeltaRev = maxPruned
    }
    pruneMap(this.deletedItems)
    pruneMap(this.deletedSeries)
  }
}

function upsert<T extends { uid: string }>(list: T[], item: T): void {
  const i = list.findIndex((it) => it.uid === item.uid)
  if (i === -1) list.push(item)
  else list[i] = item
}

/** A write landing while a cold scan is still reading pre-write files: patch
 *  the scan's array once it resolves. If the scan fails, the next read re-scans
 *  and sees the write anyway. */
async function upsertWhenLanded<T extends { uid: string }>(scan: Promise<T[]>, item: T): Promise<void> {
  const list = await scan.catch(() => null)
  if (list) upsert(list, item)
}
