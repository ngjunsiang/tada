import type { Store } from './store.js'
import type { Item, Snapshot, SnapshotEntry, LocalDate } from './types.js'

/** In-memory Store for tests and future uses (web dev server, etc.). */
export class InMemoryStore implements Store {
  readonly items = new Map<string, Item>()
  readonly series = new Map<string, Item>()
  readonly snapshots = new Map<LocalDate, Snapshot>()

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
  async getSnapshot(date: LocalDate): Promise<Snapshot | null> {
    return this.snapshots.get(date) ?? null
  }
  async appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string): Promise<void> {
    const snap = this.snapshots.get(date) ?? { date, timeZone, entries: [] }
    const have = new Set(snap.entries.map((e) => e.uid))
    snap.entries = [...snap.entries, ...entries.filter((e) => !have.has(e.uid))]
    this.snapshots.set(date, snap)
  }
  async listSnapshotDates(): Promise<LocalDate[]> {
    return [...this.snapshots.keys()].sort()
  }
}
