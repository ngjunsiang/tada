/**
 * Replica seeding helpers for web tests. Tests hydrate the REAL offline
 * replica (MemoryStore + fake-indexeddb via setup.ts) instead of mocking the
 * old network `api` module — the queries under test now run @tada/core's own
 * handlers against this store, so seeding it exercises the real code path.
 *
 * Mutations land in the persistent outbox; `pendingOps()` inspects them.
 */
import type { Item, Snapshot } from '@tada/core'
import { localStore } from '../src/lib/sync-store.js'
import {
  deleteDatabase,
  idbPutItems,
  idbPutSeries,
  idbPutSnapshots,
  outboxAll,
  outboxClear,
  type OutboxEntry,
} from '../src/lib/offline-db.js'
import { resetSyncEngine } from '../src/lib/sync-engine.js'

export interface SeedOptions {
  items?: Item[]
  series?: Item[]
  snapshots?: Snapshot[]
}

/** Wipe the database + in-memory replica, then seed and hydrate fresh.
 *  Uses the two-phase reset (begin/completeSeed) so an in-flight flush from
 *  the previous test can never hydrate the wiped-but-not-yet-reseeded
 *  database and mark the store ready with empty memory. */
export async function freshReplica(seed: SeedOptions = {}): Promise<void> {
  resetSyncEngine()
  localStore.beginResetForTests()
  await deleteDatabase()
  await idbPutItems(seed.items ?? [])
  await idbPutSeries(seed.series ?? [])
  await idbPutSnapshots(seed.snapshots ?? [])
  await localStore.completeSeed()
}

/** Pin the dispatch clock so rollover sweeps don't float seeded past slots.
 *  Pass null to restore the real clock. */
export function pinClock(now: string | null, zone = 'Asia/Singapore'): void {
  localStore.setTestCtx(now === null ? null : { zone, now })
}

/** Pending outbox entries, FIFO order. */
export function pendingOps(): Promise<OutboxEntry[]> {
  return outboxAll()
}

export function clearPendingOps(): Promise<void> {
  return outboxClear()
}

/** makeItem — the same default shape the old api-mock helpers built. */
export function makeItem(over: Partial<Item> = {}): Item {
  return {
    uid: 'abcd1234-4d5a-4e6f-8000-000000000001',
    kind: 'task',
    title: 'Finish EOY P1 Q3 marking',
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: '2026-10-13T08:00',
    updatedAt: '2026-10-13T08:00',
    ...over,
  }
}
