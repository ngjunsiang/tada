/**
 * F3 (tada#3) regressions — the full-replace ATOMIC SWAP. The old
 * applySyncPull(full:true) cleared memory synchronously, then awaited the
 * stale rows' IndexedDB deletes before repopulating: an edit (dispatchLocal
 * → core resolveAny) landing inside that window scanned an EMPTY map and
 * threw core's `no item matches` — the operator-visible "no-id-found" on
 * edits (sweep Q3.1). Now the payload is parsed first and memory swaps in
 * one synchronous block; the IDB deletes happen after/behind and cover only
 * stale∖incoming.
 *
 * Invariants pinned here:
 * - a resolve issued BETWEEN the full-replace start and its IDB completion
 *   finds the INCOMING rows (never an empty replica — the deterministic
 *   interleaving: the swap is synchronous inside the apply call, so the
 *   dispatch issued right after it runs against the swapped maps);
 * - the converged end state is unchanged: stale rows leave memory AND IDB,
 *   incoming rows (with the mid-replace edit on top) are in both;
 * - snapshot dates scope the same way — stale∖incoming dates leave IDB,
 *   incoming days are written (the new idbDeleteSnapshots-by-key lane).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item, Snapshot } from '@tada/core'
import { freshReplica, makeItem, pinClock } from './replica.js'
import { localStore } from '../src/lib/sync-store.js'
import { idbAllItems, idbAllSnapshots } from '../src/lib/offline-db.js'

const STALE_UID = 'cccc0000-0000-4e6f-8000-000000000001'
const INCOMING_UID = 'cccc0000-0000-4e6f-8000-000000000002'

function fullPayload(items: Item[], snapshots: Snapshot[], epoch = 'epoch-f3') {
  return {
    type: 'sync',
    full: true,
    dbEpoch: epoch,
    syncCursor: 7,
    hasMore: false,
    nextCursor: null,
    items,
    series: [],
    snapshots,
    deletedItems: [],
    deletedSeries: [],
    zone: 'Asia/Singapore',
  }
}

beforeEach(async () => {
  pinClock('2026-10-12T08:00')
})

afterEach(() => {
  pinClock(null)
})

describe('applySyncPull full replace — the atomic swap (F3, tada#3)', () => {
  it('an edit resolving during the full replace finds the incoming rows — no empty-replica not_found', async () => {
    // A stale replica the server answer does NOT contain (plus a stale
    // snapshot day the scoping test below shares).
    const stale = makeItem({ uid: STALE_UID, title: 'stale item' })
    await freshReplica({ items: [stale] })

    const incoming = makeItem({ uid: INCOMING_UID, title: 'incoming item' })
    // NOT awaited: the apply suspends at its first IDB delete with memory
    // ALREADY swapped (the F3 contract) — or, pre-F3, with memory emptied.
    const applying = localStore.applySyncPull(fullPayload([incoming], []))
    // The edit issued immediately after the call — the old empty window.
    const edited = await localStore.dispatchLocal({ op: 'edit', args: { ref: INCOMING_UID, title: 'edited mid-replace' } })
    await applying

    expect((edited as { item: Item }).item.title).toBe('edited mid-replace')
    expect(localStore.memory.items.get(INCOMING_UID)?.title).toBe('edited mid-replace')

    // Converged end state: the stale row left, the incoming row (edit on
    // top) is in memory AND IndexedDB.
    expect(localStore.memory.items.has(STALE_UID)).toBe(false)
    const rows = (await idbAllItems()) as Item[]
    expect(rows.some((r) => r.uid === STALE_UID)).toBe(false)
    const persisted = rows.find((r) => r.uid === INCOMING_UID)
    expect(persisted?.title).toBe('edited mid-replace')
  })

  it('stale∖incoming scoping: only the days the answer dropped leave IDB — incoming days are written, not churned', async () => {
    const staleSnap: Snapshot = { date: '2026-01-01', timeZone: 'Asia/Singapore', entries: [] }
    const staleItem = makeItem({ uid: STALE_UID, title: 'stale item' })
    await freshReplica({ items: [staleItem], snapshots: [staleSnap] })

    const incomingItem = makeItem({ uid: INCOMING_UID, title: 'incoming item' })
    const incomingSnap: Snapshot = {
      date: '2026-10-12',
      timeZone: 'Asia/Singapore',
      entries: [{ uid: incomingItem.uid, kind: 'task', title: 'x', outcome: 'done', at: '2026-10-12T09:00', tags: [] }],
    }
    await localStore.applySyncPull(fullPayload([incomingItem], [incomingSnap]))

    // Memory: exactly the incoming set.
    expect([...localStore.memory.items.keys()]).toEqual([INCOMING_UID])
    expect([...localStore.memory.snapshots.keys()]).toEqual(['2026-10-12'])
    // IndexedDB: the stale day and the stale row are GONE; the incoming day
    // and row are persisted (the delete-by-key lane, not a churn-clear).
    const snaps = (await idbAllSnapshots()) as Snapshot[]
    expect(snaps.map((s) => s.date)).toEqual(['2026-10-12'])
    const rows = (await idbAllItems()) as Item[]
    expect(rows.map((r) => r.uid)).toEqual([INCOMING_UID])
  })
})
