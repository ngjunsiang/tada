import type { Item, Snapshot, SnapshotEntry, LocalDate } from './types.js'

/**
 * Storage port (PRD §9.2). The dispatcher calls only this; v1 ships
 * FileStore over the §5.4 layout. All implementations must write atomically
 * and must never delete — history is append-only.
 */
export interface Store {
  // --- live + historical items (data/items/<uid>.json) ---
  getItem(uid: string): Promise<Item | null>
  putItem(item: Item): Promise<void>
  listItems(): Promise<Item[]>

  // --- series templates (data/series/<uid>.json) ---
  getTemplate(uid: string): Promise<Item | null>
  putTemplate(item: Item): Promise<void>
  listTemplates(): Promise<Item[]>

  // --- snapshots (data/snapshots/<date>.json), append-only ---
  getSnapshot(date: LocalDate): Promise<Snapshot | null>
  /** Merge entries into the day's snapshot; entries whose uid already exists are skipped. */
  appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string): Promise<void>
  listSnapshotDates(): Promise<LocalDate[]>
}
