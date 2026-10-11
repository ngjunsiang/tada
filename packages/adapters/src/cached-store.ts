import type { Store } from '@tada/core'
import type { Item, Snapshot, SnapshotEntry, LocalDate } from '@tada/core'

/**
 * Read-through cache over a Store, for the serve process (PRD §9.3): while the
 * server runs it is the single writer, so cached reads can only be invalidated
 * by writes through this same object. Any mutation drops the affected cache;
 * 10k-item full scans (rollover + queries) then cost one scan per write burst
 * instead of one per read.
 */
export class CachedStore implements Store {
  private items: Item[] | null = null
  private templates: Item[] | null = null
  private snapshots = new Map<LocalDate, Snapshot | null>()
  private snapshotDates: LocalDate[] | null = null

  private constructor(private readonly inner: Store) {}

  static over(inner: Store): CachedStore {
    return inner instanceof CachedStore ? inner : new CachedStore(inner)
  }

  async getItem(uid: string): Promise<Item | null> {
    return this.inner.getItem(uid)
  }

  async putItem(item: Item): Promise<void> {
    await this.inner.putItem(item)
    this.items = null
  }

  async listItems(): Promise<Item[]> {
    return (this.items ??= await this.inner.listItems())
  }

  async getTemplate(uid: string): Promise<Item | null> {
    return this.inner.getTemplate(uid)
  }

  async putTemplate(item: Item): Promise<void> {
    await this.inner.putTemplate(item)
    this.templates = null
  }

  async listTemplates(): Promise<Item[]> {
    return (this.templates ??= await this.inner.listTemplates())
  }

  async getSnapshot(date: LocalDate): Promise<Snapshot | null> {
    if (!this.snapshots.has(date)) this.snapshots.set(date, await this.inner.getSnapshot(date))
    return this.snapshots.get(date)!
  }

  async appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string): Promise<void> {
    await this.inner.appendSnapshotEntries(date, entries, timeZone)
    this.snapshots.delete(date)
    this.snapshotDates = null
  }

  async listSnapshotDates(): Promise<LocalDate[]> {
    return (this.snapshotDates ??= await this.inner.listSnapshotDates())
  }

  /** Drop every cached read (used after out-of-band store surgery, e.g. the sync tool). */
  invalidateAll(): void {
    this.items = null
    this.templates = null
    this.snapshots.clear()
    this.snapshotDates = null
  }
}
