/**
 * Local IndexedDB replica (offline-first Layer 2) + persistent FIFO outbox
 * (Layer 3). Plain native IndexedDB, no wrapper library — one database,
 * five stores:
 *
 *   items     — live Item rows (keyPath uid)
 *   series    — series template rows (keyPath uid)
 *   snapshots — per-day Snapshot rows (keyPath date)
 *   meta      — sync bookkeeping (syncCursor, dbEpoch, bootVersion…)
 *   outbox    — pending mutations (keyPath seq, autoIncrement; opId index)
 *
 * All operations are promise-based single-transaction helpers; callers own
 * higher-level consistency (the LocalStore in sync-store.ts). Persistence is
 * requested once (`navigator.storage.persist`) so the replica survives
 * eviction pressure.
 */

export const DB_NAME = 'tada-offline'
export const DB_VERSION = 1

export interface OutboxEntry {
  seq?: number
  opId: string
  op: string
  args: Record<string, unknown>
  createdAt: string
  status: 'pending'
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'uid' })
      if (!db.objectStoreNames.contains('series')) db.createObjectStore('series', { keyPath: 'uid' })
      if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots', { keyPath: 'date' })
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' })
      if (!db.objectStoreNames.contains('outbox')) {
        const outbox = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
        outbox.createIndex('by_opId', 'opId', { unique: true })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('failed to open tada-offline db'))
    req.onblocked = () => reject(new Error('tada-offline db open blocked'))
  })
}

/** Reset the memoized connection (tests, forced reopen after versionchange). */
export function resetDbConnection(): void {
  dbPromise = null
}

export async function getDb(): Promise<IDBDatabase> {
  dbPromise ??= openDatabase().then((db) => {
    db.onversionchange = () => {
      db.close()
      resetDbConnection()
    }
    return db
  })
  return dbPromise
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'))
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'))
  })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function reqAs<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('request error'))
  })
}

// Best-effort durability signal — fire and forget.
if (typeof navigator !== 'undefined') {
  try {
    void navigator.storage?.persist?.().catch(() => {})
  } catch {
    /* storage API unavailable */
  }
}

/* ---------------- items / series / snapshots ---------------- */

export async function idbPutItems(items: unknown[]): Promise<void> {
  if (items.length === 0) return
  const db = await getDb()
  const tx = db.transaction('items', 'readwrite')
  const store = tx.objectStore('items')
  for (const item of items) store.put(item)
  await txDone(tx)
}

export async function idbPutSeries(series: unknown[]): Promise<void> {
  if (series.length === 0) return
  const db = await getDb()
  const tx = db.transaction('series', 'readwrite')
  const store = tx.objectStore('series')
  for (const item of series) store.put(item)
  await txDone(tx)
}

export async function idbPutSnapshots(snapshots: unknown[]): Promise<void> {
  if (snapshots.length === 0) return
  const db = await getDb()
  const tx = db.transaction('snapshots', 'readwrite')
  const store = tx.objectStore('snapshots')
  for (const snap of snapshots) store.put(snap)
  await txDone(tx)
}

export async function idbGetItem(uid: string): Promise<unknown | null> {
  const db = await getDb()
  return await reqAs(db.transaction('items').objectStore('items').get(uid))
}

export async function idbGetTemplate(uid: string): Promise<unknown | null> {
  const db = await getDb()
  return await reqAs(db.transaction('series').objectStore('series').get(uid))
}

export async function idbGetSnapshot(date: string): Promise<unknown | null> {
  const db = await getDb()
  return await reqAs(db.transaction('snapshots').objectStore('snapshots').get(date))
}

export async function idbAllItems(): Promise<unknown[]> {
  const db = await getDb()
  return await reqAs(db.transaction('items').objectStore('items').getAll())
}

export async function idbAllSeries(): Promise<unknown[]> {
  const db = await getDb()
  return await reqAs(db.transaction('series').objectStore('series').getAll())
}

export async function idbAllSnapshots(): Promise<unknown[]> {
  const db = await getDb()
  return await reqAs(db.transaction('snapshots').objectStore('snapshots').getAll())
}

export async function idbAllSnapshotDates(): Promise<string[]> {
  const db = await getDb()
  const keys = await reqAs<IDBValidKey[]>(db.transaction('snapshots').objectStore('snapshots').getAllKeys())
  return keys.map(String).sort()
}

export async function idbDeleteItems(uids: string[]): Promise<void> {
  if (uids.length === 0) return
  const db = await getDb()
  const tx = db.transaction('items', 'readwrite')
  const store = tx.objectStore('items')
  for (const uid of uids) store.delete(uid)
  await txDone(tx)
}

export async function idbDeleteSeries(uids: string[]): Promise<void> {
  if (uids.length === 0) return
  const db = await getDb()
  const tx = db.transaction('series', 'readwrite')
  const store = tx.objectStore('series')
  for (const uid of uids) store.delete(uid)
  await txDone(tx)
}

/** Delete snapshot rows by DATE (F3, tada#3: replace-on-full deletes only
 *  stale∖incoming days — the incoming days are rewritten by the put phase
 *  anyway; the old idbClearSnapshots churned every row). */
export async function idbDeleteSnapshots(dates: string[]): Promise<void> {
  if (dates.length === 0) return
  const db = await getDb()
  const tx = db.transaction('snapshots', 'readwrite')
  const store = tx.objectStore('snapshots')
  for (const date of dates) store.delete(date)
  await txDone(tx)
}

export async function idbClearAllData(): Promise<void> {
  const db = await getDb()
  const tx = db.transaction(['items', 'series', 'snapshots', 'meta'], 'readwrite')
  tx.objectStore('items').clear()
  tx.objectStore('series').clear()
  tx.objectStore('snapshots').clear()
  tx.objectStore('meta').clear()
  await txDone(tx)
}

/** Clear only the snapshot store (used by replace-on-full sync). */
export async function idbClearSnapshots(): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('snapshots', 'readwrite')
  tx.objectStore('snapshots').clear()
  await txDone(tx)
}

/* ---------------- meta ---------------- */

export async function idbGetMeta<T>(key: string, fallback: T): Promise<T> {
  const db = await getDb()
  const row = (await reqAs(db.transaction('meta').objectStore('meta').get(key))) as { key: string; value: T } | undefined
  return row ? row.value : fallback
}

export async function idbSetMeta(key: string, value: unknown): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('meta', 'readwrite')
  tx.objectStore('meta').put({ key, value })
  await txDone(tx)
}

/* ---------------- outbox (FIFO) ---------------- */

export async function outboxEnqueue(entry: Omit<OutboxEntry, 'seq' | 'status'>): Promise<number> {
  const db = await getDb()
  const tx = db.transaction('outbox', 'readwrite')
  const store = tx.objectStore('outbox')
  const req = store.add({ ...entry, status: 'pending' })
  const seq = await new Promise<number>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as number)
    req.onerror = () => reject(req.error ?? new Error('outbox add failed'))
    tx.onabort = () => reject(tx.error ?? new Error('outbox transaction aborted'))
  })
  await txDone(tx)
  return seq
}

/** All pending entries in insertion (FIFO) order. */
export async function outboxAll(): Promise<OutboxEntry[]> {
  const db = await getDb()
  const rows = await reqAs(db.transaction('outbox').objectStore('outbox').getAll())
  return (rows as OutboxEntry[]).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

export async function outboxCount(): Promise<number> {
  const db = await getDb()
  return await reqAs(db.transaction('outbox').objectStore('outbox').count())
}

export async function outboxDelete(seq: number): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('outbox', 'readwrite')
  tx.objectStore('outbox').delete(seq)
  await txDone(tx)
}

export async function outboxGetByOpId(opId: string): Promise<OutboxEntry | null> {
  const db = await getDb()
  const index = db.transaction('outbox').objectStore('outbox').index('by_opId')
  const row = await reqAs(index.get(opId))
  return (row as OutboxEntry) ?? null
}

/** Used by the reminder-click path to avoid double-enqueue of the same opId. */
export async function outboxHasOpId(opId: string): Promise<boolean> {
  return (await outboxGetByOpId(opId)) !== null
}

/** Test/diagnostic helper: drop every pending entry. */
export async function outboxClear(): Promise<void> {
  const db = await getDb()
  const tx = db.transaction('outbox', 'readwrite')
  tx.objectStore('outbox').clear()
  await txDone(tx)
}

/** Full wipe (tests): close, delete the database, and reset the memoized
 *  connection. The delete must COMPLETE before this resolves — resolving on
 *  `blocked` let the caller's next open bind to the OLD database (seed it)
 *  moments before the pending delete erased it, so hydration served the
 *  previous test's rows. A bounded timeout keeps a wedged foreign handle
 *  from hanging tests forever. */
export async function deleteDatabase(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise
      db.close()
    } catch {
      /* already closed */
    }
  }
  resetDbConnection()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, 1000) // safety net — see onblocked
    const req = indexedDB.deleteDatabase(DB_NAME)
    req.onsuccess = () => {
      clearTimeout(timer)
      resolve()
    }
    req.onerror = () => {
      clearTimeout(timer)
      reject(req.error ?? new Error('failed to delete db'))
    }
    req.onblocked = () => {
      /* a handle outside our memoized connection is still open — onsuccess
         fires once it releases; the timeout above is the last resort */
    }
  })
}
