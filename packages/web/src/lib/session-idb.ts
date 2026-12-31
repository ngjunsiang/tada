/**
 * The webapp write lane's IndexedDB binding of appkit's
 * `SessionStorageAdapter` (slice 5.1c C4; spec §5.2 — appkit ships the
 * logic, the browser driver lives with the app). One database,
 * `tada-session`, four stores:
 *
 *   replica — ReplicaRecord rows (keyPath uuid; global uuids from birth,
 *             optimistic pending rows keyed on their client-minted id)
 *   outbox  — OutboxJournalEntry rows (keyPath effect_id; seq-ordered reads)
 *   meta    — small k/v (the seq counter, the last-refresh stamp)
 *   note-clears — the cleared-notes registry entries (tada#11, keyPath uid;
 *             keyed by the cleared head's task uid, survives reload)
 *
 * Modeled on the companion read cache (offline-db.ts): plain native
 * IndexedDB, promise-based single-transaction helpers, `structuredClone`
 * semantics for free (IDB's structured clone = clone-on-write, the
 * mutation-aliasing hazard the appkit storage-swap test pins).
 */

import type { NoteClearEntry } from '@memogarden/appkit/session'
import type {
  OutboxJournalEntry,
  ReplicaRecord,
  SessionStorageAdapter,
} from '@memogarden/appkit/session'

export const SESSION_DB_NAME = 'tada-session'
export const SESSION_DB_VERSION = 2

let dbPromise: Promise<IDBDatabase> | null = null

function openOnce(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SESSION_DB_NAME, SESSION_DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('replica')) db.createObjectStore('replica', { keyPath: 'uuid' })
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'effect_id' })
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' })
      if (!db.objectStoreNames.contains('note-clears')) {
        db.createObjectStore('note-clears', { keyPath: 'uid' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('failed to open tada-session db'))
    req.onblocked = () => reject(new Error('tada-session db open blocked'))
  })
}

/** A versionless bare `indexedDB.open(name)` (an inspector, a stray probe) —
 *  or an upgrade interrupted on a mobile engine — can leave the database
 *  EXISTING at the current version with ZERO stores. Re-opening at the same
 *  version then fires no upgrade, every transaction fails with
 *  "One of the specified object stores was not found", and the whole write
 *  lane dies (replica walks never persist) while the viewer path keeps
 *  working — the lane looks broken with no recovery path. Detect the
 *  store-less shape and rebuild the schema once, bounded (a foreign handle
 *  that blocks the delete for a second surfaces the original error instead
 *  of hanging). */
async function openDatabase(): Promise<IDBDatabase> {
  const db = await openOnce()
  if (
    db.objectStoreNames.contains('replica') &&
    db.objectStoreNames.contains('outbox') &&
    db.objectStoreNames.contains('meta') &&
    db.objectStoreNames.contains('note-clears')
  ) {
    return db
  }
  db.close()
  resetSessionDbConnection()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1000)
    const req = indexedDB.deleteDatabase(SESSION_DB_NAME)
    req.onsuccess = () => {
      clearTimeout(timer)
      resolve()
    }
    req.onerror = () => {
      clearTimeout(timer)
      resolve() // rebuild attempt is best-effort; the retry surfaces the truth
    }
    req.onblocked = () => {
      /* onsuccess fires once the foreign handle releases; the timer is the net */
    }
  })
  return openOnce()
}

/** Reset the memoized connection (tests). */
export function resetSessionDbConnection(): void {
  dbPromise = null
}

async function getDb(): Promise<IDBDatabase> {
  dbPromise ??= openDatabase().then((db) => {
    db.onversionchange = () => {
      db.close()
      resetSessionDbConnection()
    }
    return db
  })
  return dbPromise
}

async function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'))
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'))
  })
}

async function reqAs<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('request error'))
  })
}

/** The real IDB backend for the session lane's replica + outbox journal. */
export class IdbSessionStorage implements SessionStorageAdapter {
  // -- replica rows -----------------------------------------------------------

  async putReplicaRecord(record: ReplicaRecord): Promise<void> {
    const db = await getDb()
    const tx = db.transaction('replica', 'readwrite')
    tx.objectStore('replica').put(record)
    await txDone(tx)
  }

  async putReplicaRecords(records: ReplicaRecord[]): Promise<void> {
    if (records.length === 0) return
    const db = await getDb()
    const tx = db.transaction('replica', 'readwrite')
    const store = tx.objectStore('replica')
    for (const record of records) store.put(record)
    await txDone(tx)
  }

  async getReplicaRecord(uuid: string): Promise<ReplicaRecord | null> {
    const db = await getDb()
    const row = await reqAs(db.transaction('replica').objectStore('replica').get(uuid))
    return (row as ReplicaRecord | undefined) ?? null
  }

  async deleteReplicaRecord(uuid: string): Promise<void> {
    const db = await getDb()
    const tx = db.transaction('replica', 'readwrite')
    tx.objectStore('replica').delete(uuid)
    await txDone(tx)
  }

  /** Batch delete (deletion reconciliation): one transaction for the whole
   *  absent set — the first post-fix walk on a stale replica can retire
   *  thousands of leaked rows, and per-row transactions would stall it. */
  async deleteReplicaRecords(uuids: string[]): Promise<void> {
    if (uuids.length === 0) return
    const db = await getDb()
    const tx = db.transaction('replica', 'readwrite')
    const store = tx.objectStore('replica')
    for (const uuid of uuids) store.delete(uuid)
    await txDone(tx)
  }

  async listReplicaRecords(): Promise<ReplicaRecord[]> {
    const db = await getDb()
    const rows = await reqAs(db.transaction('replica').objectStore('replica').getAll())
    return rows as ReplicaRecord[]
  }

  // -- outbox journal -----------------------------------------------------------

  async putOutboxEntry(entry: OutboxJournalEntry): Promise<void> {
    const db = await getDb()
    const tx = db.transaction('outbox', 'readwrite')
    tx.objectStore('outbox').put(entry)
    await txDone(tx)
  }

  async getOutboxEntry(effectId: string): Promise<OutboxJournalEntry | null> {
    const db = await getDb()
    const row = await reqAs(db.transaction('outbox').objectStore('outbox').get(effectId))
    return (row as OutboxJournalEntry | undefined) ?? null
  }

  /** All journal entries in `seq` order (the send/replay order contract). */
  async listOutboxEntries(): Promise<OutboxJournalEntry[]> {
    const db = await getDb()
    const rows = await reqAs(db.transaction('outbox').objectStore('outbox').getAll())
    return (rows as OutboxJournalEntry[]).sort((a, b) => a.seq - b.seq)
  }

  // -- meta k/v -----------------------------------------------------------------

  async getMeta(key: string): Promise<unknown> {
    const db = await getDb()
    const row = (await reqAs(db.transaction('meta').objectStore('meta').get(key))) as
      | { key: string; value: unknown }
      | undefined
    return row ? row.value : undefined
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    const db = await getDb()
    const tx = db.transaction('meta', 'readwrite')
    tx.objectStore('meta').put({ key, value })
    await txDone(tx)
  }

  // -- cleared-notes registry (tada#11; NOT part of the appkit adapter) -----

  /** Every registry entry (the cleared-uuid set the head reads gate on). */
  async getNoteClears(): Promise<NoteClearEntry[]> {
    const db = await getDb()
    const rows = await reqAs(db.transaction('note-clears').objectStore('note-clears').getAll())
    return (rows as NoteClearEntry[]).filter(
      (e) => e !== null && typeof e === 'object' && typeof e.uid === 'string' && typeof e.headRef === 'string',
    )
  }

  /** Upsert one entry at clear time (keyed by uid). */
  async putNoteClear(entry: NoteClearEntry): Promise<void> {
    const db = await getDb()
    const tx = db.transaction('note-clears', 'readwrite')
    tx.objectStore('note-clears').put(entry)
    await txDone(tx)
  }
}

/** Full wipe (tests): close, delete the database, reset the memoized
 *  connection. Bounded like offline-db's deleteDatabase — a wedged foreign
 *  handle must not hang tests forever. */
export async function deleteSessionDatabase(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise
      db.close()
    } catch {
      /* already closed */
    }
  }
  resetSessionDbConnection()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1000)
    const req = indexedDB.deleteDatabase(SESSION_DB_NAME)
    req.onsuccess = () => {
      clearTimeout(timer)
      resolve()
    }
    req.onerror = () => {
      clearTimeout(timer)
      resolve() // tests treat a failed wipe the same as an empty db
    }
    req.onblocked = () => {
      /* onsuccess fires once the foreign handle releases; the timer is the net */
    }
  })
}
