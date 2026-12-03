import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore, newUid, type Item } from '@tada/core'
import { CachedStore } from '../src/cached-store.js'

function fakeItem(title: string): Item {
  return {
    uid: newUid(),
    kind: 'task',
    title,
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: '2026-10-11T09:00',
    updatedAt: '2026-10-11T09:00',
  }
}

test('cold sync.pull answers a full snapshot with cursor bookkeeping', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  const a = fakeItem('a')
  const t = fakeItem('template')
  t.recurrenceRule = 'FREQ=DAILY'
  await store.putItem(a)
  await store.putTemplate(t)
  await store.appendSnapshotEntries('2026-10-11', [
    { uid: a.uid, kind: 'task', title: 'a', outcome: 'done', at: '2026-10-11T10:00', tags: [] },
  ], 'Asia/Singapore')

  const full = await store.pullSync({}, 'Asia/Singapore')
  assert.equal(full.type, 'sync')
  assert.equal(full.full, true)
  assert.equal(full.items.length, 1)
  assert.equal(full.series.length, 1)
  assert.equal(full.snapshots.length, 1)
  assert.equal(full.hasMore, false)
  assert.equal(full.nextCursor, null)
  assert.equal(full.syncCursor, store.writes)
  assert.ok(full.dbEpoch)
  assert.equal(full.zone, 'Asia/Singapore')
})

test('full sync paginates with hasMore + nextCursor across pages', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  for (let i = 0; i < 5; i++) await store.putItem(fakeItem(`item-${i}`))
  for (let i = 0; i < 2; i++) {
    const t = fakeItem(`template-${i}`)
    t.recurrenceRule = 'FREQ=DAILY'
    await store.putTemplate(t)
  }

  const page1 = await store.pullSync({ limit: 4 }, 'Asia/Singapore')
  assert.equal(page1.full, true)
  assert.equal(page1.items.length, 4)
  assert.equal(page1.series.length, 0)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.nextCursor, 4)

  const page2 = await store.pullSync({ pageOffset: page1.nextCursor!, limit: 4 }, 'Asia/Singapore')
  assert.equal(page2.full, true)
  assert.equal(page2.items.length, 1)
  assert.equal(page2.series.length, 2)
  assert.equal(page2.hasMore, false)
  assert.equal(page2.nextCursor, null)
})

test('incremental pull returns only rows changed after the cursor', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  const a = fakeItem('a')
  await store.putItem(a)
  const baseline = await store.pullSync({}, 'Asia/Singapore')
  const cursor = baseline.syncCursor
  const epoch = baseline.dbEpoch

  // mutate a, add b, append a snapshot — nothing else changes
  await store.putItem({ ...a, title: 'a2' })
  const b = fakeItem('b')
  await store.putItem(b)
  await store.appendSnapshotEntries('2026-10-12', [
    { uid: b.uid, kind: 'task', title: 'b', outcome: 'done', at: '2026-10-12T10:00', tags: [] },
  ], 'Asia/Singapore')

  const delta = await store.pullSync({ cursor, dbEpoch: epoch }, 'Asia/Singapore')
  assert.equal(delta.full, false)
  assert.deepEqual(delta.items.map((i) => i.uid).sort(), [a.uid, b.uid].sort())
  assert.equal(delta.items.find((i) => i.uid === a.uid)?.title, 'a2')
  assert.deepEqual(delta.series, [])
  assert.equal(delta.snapshots.length, 1)
  assert.deepEqual(delta.deletedItems, [])
  assert.equal(delta.syncCursor, store.writes)
})

test('tombstones propagate deletions within the epoch; dbEpoch mismatch forces a full snapshot', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  const a = fakeItem('a')
  const t = fakeItem('t')
  t.recurrenceRule = 'FREQ=DAILY'
  await store.putItem(a)
  await store.putTemplate(t)
  const baseline = await store.pullSync({}, 'Asia/Singapore')

  store.recordDeletedItem(a.uid)
  store.recordDeletedTemplate(t.uid)
  const delta = await store.pullSync({ cursor: baseline.syncCursor, dbEpoch: baseline.dbEpoch }, 'Asia/Singapore')
  assert.equal(delta.full, false)
  assert.deepEqual(delta.deletedItems, [a.uid])
  assert.deepEqual(delta.deletedSeries, [t.uid])

  // a client holding a stale epoch gets the full snapshot instead of a delta
  const stale = await store.pullSync({ cursor: baseline.syncCursor, dbEpoch: 'stale-epoch' }, 'Asia/Singapore')
  assert.equal(stale.full, true)
  assert.notEqual(stale.dbEpoch, 'stale-epoch')

  // /reload bumps the epoch
  const before = store.dbEpoch
  store.invalidateAll()
  assert.notEqual(store.dbEpoch, before)
  const after = await store.pullSync({ cursor: baseline.syncCursor, dbEpoch: baseline.dbEpoch }, 'Asia/Singapore')
  assert.equal(after.full, true, 'old cursor after invalidateAll must full-snapshot')
})

test('a cursor from before the epoch (or out of range) falls back to a full snapshot', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  await store.putItem(fakeItem('a'))
  store.invalidateAll() // epoch reset, minDeltaRev jumps
  await store.putItem(fakeItem('b'))
  const current = await store.pullSync({}, 'Asia/Singapore')

  // cursor 0 predates the current epoch's delta window → full snapshot
  const tooOld = await store.pullSync({ cursor: 0, dbEpoch: current.dbEpoch }, 'Asia/Singapore')
  assert.equal(tooOld.full, true)

  // cursor beyond the current write count is also not incremental
  const tooNew = await store.pullSync({ cursor: current.syncCursor + 99, dbEpoch: current.dbEpoch }, 'Asia/Singapore')
  assert.equal(tooNew.full, true)
})

test('sync.pull limits are clamped to a sane window', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  for (let i = 0; i < 3; i++) await store.putItem(fakeItem(`i-${i}`))
  const huge = await store.pullSync({ limit: 100_000 }, 'Asia/Singapore')
  assert.equal(huge.items.length, 3)
  const garbage = await store.pullSync({ limit: Number.NaN }, 'Asia/Singapore')
  assert.equal(garbage.items.length, 3)
})

/* --- M8: the cursor is snapshotted before any async assembly, so a write
 *       landing mid-pull can never fall between cursor and payload --- */

function gatedSnapshotStore(inner: Store): { store: CachedStore; gate: (date: string) => Promise<void>; release: (date: string) => void } {
  const gates = new Map<string, { resolve: () => void; promise: Promise<void> }>()
  const gated: Store = {
    getItem: (uid) => inner.getItem(uid),
    putItem: (item) => inner.putItem(item),
    listItems: () => inner.listItems(),
    getTemplate: (uid) => inner.getTemplate(uid),
    putTemplate: (item) => inner.putTemplate(item),
    listTemplates: () => inner.listTemplates(),
    getSnapshot: async (date) => {
      const g = gates.get(date)
      if (g) await g.promise
      return inner.getSnapshot(date)
    },
    appendSnapshotEntries: (date, entries, tz) => inner.appendSnapshotEntries(date, entries, tz),
    listSnapshotDates: () => inner.listSnapshotDates(),
  }
  return {
    store: CachedStore.over(gated),
    gate: async (date) => {
      let resolve!: () => void
      const promise = new Promise<void>((r) => {
        resolve = r
      })
      gates.set(date, { resolve, promise })
    },
    release: (date) => {
      gates.get(date)?.resolve()
      gates.delete(date)
    },
  }
}

function snapEntry(uid: string, title: string, at: string) {
  return { uid, kind: 'task' as const, title, outcome: 'done' as const, at, tags: [] as string[] }
}

test('M8 incremental: a write landing during delta assembly is excluded AND picked up by the next pull', async () => {
  const inner = new InMemoryStore()
  const { store, gate, release } = gatedSnapshotStore(inner)
  const a = fakeItem('a')
  await store.putItem(a)
  await store.appendSnapshotEntries('2026-10-11', [snapEntry(a.uid, 'a', '2026-10-11T10:00')], 'Asia/Singapore')
  const baseline = await store.pullSync({}, 'Asia/Singapore')
  const cursor = baseline.syncCursor
  const epoch = baseline.dbEpoch

  // changes BEFORE the pull: item edit (rev c+1) + a NEW snapshot date (c+2,
  // uncached — its fetch is what parks the delta mid-assembly)
  await store.putItem({ ...a, title: 'a2' })
  await store.appendSnapshotEntries('2026-10-12', [snapEntry('pending-uid', 'later', '2026-10-12T10:00')], 'Asia/Singapore')
  await gate('2026-10-12')

  const assembling = store.pullSync({ cursor, dbEpoch: epoch }, 'Asia/Singapore')
  await new Promise((resolve) => setTimeout(resolve, 0)) // let the pull reach the gated fetch
  // a concurrent write lands while the delta assembles — its rev is above
  // the snapshot taken before assembly, so it must NOT ride this payload…
  const b = fakeItem('b')
  await store.putItem(b)
  release('2026-10-12')
  const delta = await assembling

  assert.equal(delta.full, false)
  assert.deepEqual(delta.items.map((i) => i.uid), [a.uid], 'the mid-assembly write leaked into the delta')
  assert.equal(delta.syncCursor, cursor + 2, 'cursor must be the pre-assembly snapshot, not a live count')
  assert.notEqual(delta.syncCursor, store.writes)

  // …and is guaranteed to arrive on the very next pull
  const next = await store.pullSync({ cursor: delta.syncCursor, dbEpoch: epoch }, 'Asia/Singapore')
  assert.equal(next.full, false)
  assert.deepEqual(next.items.map((i) => i.uid), [b.uid])
  assert.equal(next.syncCursor, store.writes)
})

test('M8 full: a write landing during snapshot assembly keeps the cursor below its rev', async () => {
  const inner = new InMemoryStore()
  const { store, gate, release } = gatedSnapshotStore(inner)
  const a = fakeItem('a')
  await store.putItem(a)
  await store.putItem(fakeItem('b'))
  const baseline = await store.pullSync({}, 'Asia/Singapore')
  assert.equal(baseline.full, true)

  // force the FULL path with a new uncached snapshot date to park assembly
  await store.appendSnapshotEntries('2026-10-13', [snapEntry('x', 'x', '2026-10-13T10:00')], 'Asia/Singapore')
  await gate('2026-10-13')
  const assembling = store.pullSync({ cursor: baseline.syncCursor, dbEpoch: 'stale-epoch' }, 'Asia/Singapore')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const c = fakeItem('c')
  await store.putItem(c)
  release('2026-10-13')
  const page = await assembling

  assert.equal(page.full, true)
  assert.equal(page.syncCursor, baseline.syncCursor + 1, 'cursor is the pre-assembly snapshot rev')
  assert.notEqual(page.syncCursor, store.writes)

  // the landing write rides the very next incremental pull
  const next = await store.pullSync({ cursor: page.syncCursor, dbEpoch: page.dbEpoch }, 'Asia/Singapore')
  assert.equal(next.full, false)
  assert.deepEqual(next.items.map((i) => i.uid), [c.uid])
})

/* --- S5: an incremental delta bigger than the page limit falls back to the
 *       paginated full snapshot instead of one unbounded response --- */

test('S5: delta larger than the limit falls back to a paginated full snapshot', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  for (let i = 0; i < 3; i++) await store.putItem(fakeItem(`seed-${i}`))
  const baseline = await store.pullSync({}, 'Asia/Singapore')
  const cursor = baseline.syncCursor
  const epoch = baseline.dbEpoch

  // 4 changes; a limit of 3 cannot carry them incrementally
  for (let i = 0; i < 4; i++) await store.putItem(fakeItem(`changed-${i}`))

  const capped = await store.pullSync({ cursor, dbEpoch: epoch, limit: 3 }, 'Asia/Singapore')
  assert.equal(capped.full, true, 'oversized delta must fall back to the full snapshot path')
  assert.equal(capped.hasMore, true, 'the fallback paginates instead of bursting')
  assert.notEqual(capped.nextCursor, null)

  // at the limit itself, the incremental path still answers
  const fits = await store.pullSync({ cursor, dbEpoch: epoch, limit: 4 }, 'Asia/Singapore')
  assert.equal(fits.full, false)
  assert.equal(fits.items.length, 4)
  assert.equal(fits.hasMore, false)
})
