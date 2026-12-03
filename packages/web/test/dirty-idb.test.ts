import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '@tada/core'
import { freshReplica, makeItem, pinClock } from './replica.js'
import { queueMutation, resetSyncEngine } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'

/** Count the ROWS each IndexedDB write call carried (M2/M3: a mutation must
 *  persist only the 1–2 touched rows, never the whole replica; an incremental
 *  sync.pull must persist only the delta rows). The wrappers call through to
 *  the real fake-indexeddb functions. */
const idbWrites = { items: [] as number[], series: [] as number[], snapshots: [] as number[] }

vi.mock('../src/lib/offline-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/offline-db.js')>()
  return {
    ...actual,
    idbPutItems: async (rows: unknown[]) => {
      if (rows.length === 0) return
      idbWrites.items.push(rows.length)
      return actual.idbPutItems(rows)
    },
    idbPutSeries: async (rows: unknown[]) => {
      if (rows.length === 0) return
      idbWrites.series.push(rows.length)
      return actual.idbPutSeries(rows)
    },
    idbPutSnapshots: async (rows: unknown[]) => {
      if (rows.length === 0) return
      idbWrites.snapshots.push(rows.length)
      return actual.idbPutSnapshots(rows)
    },
  }
})

beforeEach(async () => {
  resetSyncEngine()
  pinClock('2026-10-12T08:00')
  // 50 pre-existing replica rows: the old full-store rewrite would persist
  // 51 rows per mutation; dirty-only persistence must touch 1.
  await freshReplica({
    items: Array.from({ length: 50 }, (_, i) => makeItem({ uid: `dddd0000-0000-4e6f-8000-${String(i).padStart(12, '0')}`, title: `seed ${i}` })),
  })
  idbWrites.items.length = 0
  idbWrites.series.length = 0
  idbWrites.snapshots.length = 0
})

afterEach(() => {
  pinClock(null)
})

describe('M2: dispatchLocal persists only the dirty rows', () => {
  it('adding one item writes exactly 1 item row (not 51)', async () => {
    await queueMutation({ op: 'add', args: { title: 'one row only' } })
    expect(idbWrites.items).toEqual([1])
    expect(idbWrites.series).toEqual([])
    expect(idbWrites.snapshots).toEqual([])
    // the row really is in IndexedDB
    const { idbAllItems } = await import('../src/lib/offline-db.js')
    const rows = (await idbAllItems()) as Item[]
    expect(rows.some((r) => r.title === 'one row only')).toBe(true)
  })

  it('completing an item writes 1 item row + 1 snapshot row', async () => {
    const seed = makeItem({ uid: 'dddd9999-9999-4e6f-8000-000000000099', title: 'finish me' })
    await freshReplica({ items: [seed] })
    idbWrites.items.length = 0
    idbWrites.snapshots.length = 0
    await queueMutation({ op: 'done', args: { ref: seed.uid } })
    expect(idbWrites.items).toEqual([1])
    expect(idbWrites.snapshots).toEqual([1])
    expect(idbWrites.series).toEqual([])
    // durability: the completion survives a cold re-hydration
    localStore.resetForTests()
    await localStore.ensureReady()
    const shown = (await (await import('../src/lib/sync-engine.js')).queryLocal('show', { ref: seed.uid })) as { item: Item }
    expect(shown.item.completedAt).toBeTruthy()
  })

  it('a pure query dispatch writes nothing when nothing changed', async () => {
    await (await import('../src/lib/sync-engine.js')).queryLocal('list', { floating: true })
    expect(idbWrites.items).toEqual([])
    expect(idbWrites.snapshots).toEqual([])
    expect(idbWrites.series).toEqual([])
  })
})

describe('M3: incremental sync.pull persists only the delta rows', () => {
  it('a 1-item delta writes 1 row against a 50-row replica', async () => {
    const delta = {
      type: 'sync' as const,
      full: false,
      dbEpoch: 'epoch-1',
      syncCursor: 5,
      hasMore: false,
      nextCursor: null,
      items: [makeItem({ uid: 'eeee0001-0001-4e6f-8000-000000000001', title: 'delta row' })],
      series: [],
      snapshots: [],
      deletedItems: [],
      deletedSeries: [],
      zone: 'Asia/Singapore',
    }
    await localStore.applySyncPull(delta)
    expect(idbWrites.items).toEqual([1])
    expect(idbWrites.series).toEqual([])
    expect(idbWrites.snapshots).toEqual([])
    // delta row landed alongside the untouched 50
    const { idbAllItems } = await import('../src/lib/offline-db.js')
    const rows = (await idbAllItems()) as Item[]
    expect(rows).toHaveLength(51)
    expect(rows.find((r) => r.uid === 'eeee0001-0001-4e6f-8000-000000000001')?.title).toBe('delta row')
  })

  it('a full snapshot still writes the accumulated set once (replace semantics)', async () => {
    const full = {
      type: 'sync' as const,
      full: true,
      dbEpoch: 'epoch-2',
      syncCursor: 9,
      hasMore: false,
      nextCursor: null,
      items: [makeItem({ uid: 'eeee0002-0002-4e6f-8000-000000000002', title: 'fresh world' })],
      series: [],
      snapshots: [],
      deletedItems: [],
      deletedSeries: [],
      zone: 'Asia/Singapore',
    }
    await localStore.applySyncPull(full)
    // one write of the COMPLETE accumulated set — replaces the replica
    expect(idbWrites.items).toEqual([1])
    const { idbAllItems } = await import('../src/lib/offline-db.js')
    const rows = (await idbAllItems()) as Item[]
    expect(rows).toHaveLength(1)
    expect(rows[0].title).toBe('fresh world')
  })
})
