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
