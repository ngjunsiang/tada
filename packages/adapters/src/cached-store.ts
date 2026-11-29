import type { Store } from '@tada/core'
import type { Item, Snapshot, SnapshotEntry, LocalDate } from '@tada/core'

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

  private constructor(private readonly inner: Store) {}

  static over(inner: Store): CachedStore {
    return inner instanceof CachedStore ? inner : new CachedStore(inner)
  }

  /** Monotonic count of writes through this store (also bumped by
   *  invalidateAll, since /reload stands in for out-of-band file writes). */
  get writes(): number {
    return this.writeCount
  }

  async getItem(uid: string): Promise<Item | null> {
    return this.inner.getItem(uid)
  }

  async putItem(item: Item): Promise<void> {
    await this.inner.putItem(item)
    this.writeCount++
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

  /** Drop every cached read (used after out-of-band store surgery, e.g. the sync tool). */
  invalidateAll(): void {
    this.items = null
    this.templates = null
    this.snapshots.clear()
    this.snapshotDates = null
    this.writeCount++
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
