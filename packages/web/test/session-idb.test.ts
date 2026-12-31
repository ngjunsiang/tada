/** The real IndexedDB binding of appkit's SessionStorageAdapter (slice 5.1c
 *  C4): replica rows keyed by uuid, the outbox journal keyed by effect_id
 *  with seq-ordered reads, the meta k/v, and clone-on-write semantics (IDB's
 *  structured clone must not alias the caller's objects — the mutation
 *  hazard the appkit storage-swap test pins). Driven through fake-indexeddb
 *  (setup.ts) against the REAL IdbSessionStorage driver. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  deleteSessionDatabase,
  IdbSessionStorage,
  resetSessionDbConnection,
  SESSION_DB_NAME,
} from '../src/lib/session-idb.js'
import type { OutboxJournalEntry, ReplicaRecord } from '@memogarden/appkit/session'

function replicaRow(uuid: string, over: Partial<ReplicaRecord> = {}): ReplicaRecord {
  return {
    uuid,
    kind: 'entity',
    type: 'Task',
    data: { source_id: uuid, title: `row ${uuid}` },
    metadata: null,
    created_at: null,
    updated_at: null,
    ...over,
  }
}

function journalEntry(effectId: string, seq: number, over: Partial<OutboxJournalEntry> = {}): OutboxJournalEntry {
  return {
    effect_id: effectId,
    seq,
    kind: 'entity-create',
    state: 'pending',
    records: [{ internal_uuid: `uid-${seq}`, type: 'Task', op: 'create', payload: {} }],
    enqueued_at: '2026-12-15T00:00:00Z',
    ...over,
  }
}

beforeEach(async () => {
  await deleteSessionDatabase()
})

afterEach(async () => {
  await deleteSessionDatabase()
  resetSessionDbConnection()
})

describe('IdbSessionStorage — the SessionStorageAdapter contract', () => {
  it('replica rows round-trip by uuid; putReplicaRecords upserts in one call', async () => {
    const storage = new IdbSessionStorage()
    await storage.putReplicaRecord(replicaRow('core_a'))
    await storage.putReplicaRecords([replicaRow('core_b', { type: 'Recurrence' }), replicaRow('core_a', { data: { source_id: 'core_a', title: 'updated' } })])
    expect(await storage.getReplicaRecord('core_a')).toMatchObject({ data: { title: 'updated' } })
    expect(await storage.getReplicaRecord('core_b')).toMatchObject({ type: 'Recurrence' })
    expect(await storage.getReplicaRecord('core_missing')).toBeNull()
    const all = await storage.listReplicaRecords()
    expect(all.length).toBe(2)
    await storage.deleteReplicaRecord('core_a')
    expect(await storage.getReplicaRecord('core_a')).toBeNull()
    expect((await storage.listReplicaRecords()).length).toBe(1)
  })

  it('the outbox journal reads in seq order regardless of write order', async () => {
    const storage = new IdbSessionStorage()
    await storage.putOutboxEntry(journalEntry('entity-create:c', 3))
    await storage.putOutboxEntry(journalEntry('entity-create:a', 1))
    await storage.putOutboxEntry(journalEntry('entity-create:b', 2))
    const entries = await storage.listOutboxEntries()
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(await storage.getOutboxEntry('entity-create:b')).toMatchObject({ seq: 2 })
    expect(await storage.getOutboxEntry('nope')).toBeNull()
  })

  it('meta k/v round-trips arbitrary JSON values; absent reads undefined', async () => {
    const storage = new IdbSessionStorage()
    expect(await storage.getMeta('outbox-seq')).toBeUndefined()
    await storage.setMeta('outbox-seq', 7)
    await storage.setMeta('last-refresh-at', '2026-12-15T00:00:00Z')
    expect(await storage.getMeta('outbox-seq')).toBe(7)
    expect(await storage.getMeta('last-refresh-at')).toBe('2026-12-15T00:00:00Z')
  })

  it('clone-on-write: mutating a stored row object afterwards does not corrupt the store', async () => {
    const storage = new IdbSessionStorage()
    const row = replicaRow('core_c')
    await storage.putReplicaRecord(row)
    row.data['title'] = 'MUTATED AFTER PUT'
    row.uuid = 'core_somewhere-else'
    const stored = await storage.getReplicaRecord('core_c')
    expect(stored?.data['title']).toBe('row core_c') // the put-time clone stands
    expect(await storage.getReplicaRecord('core_somewhere-else')).toBeNull()
  })

  it('the driver plugs into the REAL OutboxClient journal discipline (seq persistence)', async () => {
    const { OutboxClient, buildCreateEffect } = await import('@memogarden/appkit/session')
    const storage = new IdbSessionStorage()
    const outbox = new OutboxClient({
      appId: 'tada',
      storage,
      fetch: async () => {
        throw new Error('wire down (expected)')
      },
      getCsrfToken: () => 'tok',
      mintUuid: () => 'batch-1',
    })
    await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-1', type: 'Task', data: {} }))
    const entries = await storage.listOutboxEntries()
    expect(entries.length).toBe(1)
    expect(entries[0].state).toBe('pending')
    expect(await storage.getMeta('outbox-seq')).toBe(1)
    // the flush death recorded last_error on the journaled entry (persist-before-send)
    await outbox.flush().catch(() => {})
    const after = await storage.getOutboxEntry('entity-create:mint-1')
    expect(after?.state).toBe('sent')
    expect(typeof after?.last_error).toBe('string')
  })

  it('deleteSessionDatabase wipes everything (test isolation)', async () => {
    const storage = new IdbSessionStorage()
    await storage.putReplicaRecord(replicaRow('core_wipe'))
    await deleteSessionDatabase()
    const fresh = new IdbSessionStorage()
    expect(await fresh.getReplicaRecord('core_wipe')).toBeNull()
    expect(SESSION_DB_NAME).toBe('tada-session')
  })

  it('a store-less database at the current version self-heals (the bare-open brick)', async () => {
    // The inspector shape: a versionless bare open creates the database with
    // NO stores; a versioned re-open at the same version fires no upgrade, so
    // the lane's every transaction would fail ("object store not found").
    await new Promise<void>((resolve, reject) => {
      const rq = indexedDB.open(SESSION_DB_NAME)
      rq.onsuccess = () => {
        rq.result.close()
        resolve()
      }
      rq.onerror = () => reject(rq.error)
    })
    const before = await new Promise<string[]>((resolve) => {
      const rq = indexedDB.open(SESSION_DB_NAME)
      rq.onsuccess = () => {
        const names = [...rq.result.objectStoreNames]
        rq.result.close()
        resolve(names)
      }
    })
    expect(before).toEqual([])
    // The first real driver use rebuilds the schema and works.
    const storage = new IdbSessionStorage()
    await storage.putReplicaRecord(replicaRow('core_heal'))
    expect(await storage.getReplicaRecord('core_heal')).not.toBeNull()
    const after = await new Promise<string[]>((resolve) => {
      const rq = indexedDB.open(SESSION_DB_NAME)
      rq.onsuccess = () => {
        const names = [...rq.result.objectStoreNames]
        rq.result.close()
        resolve(names)
      }
    })
    expect(after.sort()).toEqual(['meta', 'note-clears', 'outbox', 'replica'])
  })

  it('the cleared-notes registry (tada#11) round-trips keyed by uid and survives the lane reload', async () => {
    const storage = new IdbSessionStorage()
    expect(await storage.getNoteClears()).toEqual([])
    await storage.putNoteClear({ uid: 'uid-a', version: 2, headRef: 'soil_head-a' })
    await storage.putNoteClear({ uid: 'uid-b', version: 0, headRef: 'soil_import-era' })
    await storage.putNoteClear({ uid: 'uid-a', version: 3, headRef: 'soil_head-a2' }) // upsert by uid
    const clears = await storage.getNoteClears()
    expect(clears).toHaveLength(2)
    expect(clears.find((c) => c.uid === 'uid-a')).toEqual({ uid: 'uid-a', version: 3, headRef: 'soil_head-a2' })
    expect(clears.find((c) => c.uid === 'uid-b')).toEqual({ uid: 'uid-b', version: 0, headRef: 'soil_import-era' })
  })
})
