import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { InMemoryStore, newUid, type Item, type Store } from '@tada/core'
import { CachedStore } from '../src/cached-store.js'
import { FileStore } from '../src/file-store.js'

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

test('cached reads hit memory; out-of-band writes stay stale until a decorator write patches them in', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)

  const a = fakeItem('a')
  await store.putItem(a)
  assert.deepEqual(await store.listItems().then((l) => l.length), 1)

  // bypass the cache: inner sees the write, cache must not serve stale lists
  const b = fakeItem('b')
  await inner.putItem(b)
  assert.deepEqual(await store.listItems().then((l) => l.length), 1, 'stale cache served')

  // a write through the decorator patches the cache (b was missing → appended)
  await store.putItem(b)
  assert.deepEqual(await store.listItems().then((l) => l.length), 2)
})

function counting(inner: Store, scans: { items: number; templates: number }): Store {
  return {
    getItem: (uid) => inner.getItem(uid),
    putItem: (item) => inner.putItem(item),
    listItems: () => {
      scans.items++
      return inner.listItems()
    },
    getTemplate: (uid) => inner.getTemplate(uid),
    putTemplate: (item) => inner.putTemplate(item),
    listTemplates: () => {
      scans.templates++
      return inner.listTemplates()
    },
    getSnapshot: (date) => inner.getSnapshot(date),
    appendSnapshotEntries: (date, entries, tz) => inner.appendSnapshotEntries(date, entries, tz),
    listSnapshotDates: () => inner.listSnapshotDates(),
  }
}

test('writes patch the cached list in place — no re-scan after a write', async () => {
  const scans = { items: 0, templates: 0 }
  const inner = new InMemoryStore()
  const store = CachedStore.over(counting(inner, scans))

  const a = fakeItem('a')
  await store.putItem(a)
  await store.listItems()
  assert.equal(scans.items, 1)

  // update in place
  const doneAt = '2026-10-12T10:00'
  await store.putItem({ ...a, completedAt: doneAt })
  const list = await store.listItems()
  assert.equal(scans.items, 1, 'write forced a re-scan')
  assert.equal(list.find((i) => i.uid === a.uid)?.completedAt, doneAt)

  // append
  await store.putItem(fakeItem('b'))
  assert.equal((await store.listItems()).length, 2)
  assert.equal(scans.items, 1, 'append forced a re-scan')
})

test('concurrent cold readers share one inner scan', async () => {
  const scans = { items: 0, templates: 0 }
  const inner = new InMemoryStore()
  await inner.putItem(fakeItem('a'))
  const store = CachedStore.over(counting(inner, scans))

  const [x, y] = await Promise.all([store.listItems(), store.listItems()])
  assert.equal(scans.items, 1, 'each concurrent reader scanned on its own')
  assert.equal(x.length, 1)
  assert.equal(y.length, 1)
})

test('a write landing during an in-flight scan is not lost by the scan result', async () => {
  const inner = new InMemoryStore()
  const a = fakeItem('a')
  await inner.putItem(a)
  let release!: () => void
  const gated = new Promise<void>((resolve) => {
    release = resolve
  })
  const slow: Store = {
    getItem: (uid) => inner.getItem(uid),
    putItem: (item) => inner.putItem(item),
    listItems: () => gated.then(() => inner.listItems()),
    getTemplate: (uid) => inner.getTemplate(uid),
    putTemplate: (item) => inner.putTemplate(item),
    listTemplates: () => inner.listTemplates(),
    getSnapshot: (date) => inner.getSnapshot(date),
    appendSnapshotEntries: (date, entries, tz) => inner.appendSnapshotEntries(date, entries, tz),
    listSnapshotDates: () => inner.listSnapshotDates(),
  }
  const store = CachedStore.over(slow)

  const reader = store.listItems()
  const b = fakeItem('b')
  const writer = store.putItem(b) // parks awaiting the same gated scan
  await new Promise((resolve) => setTimeout(resolve, 0)) // let the write reach its await
  release()
  const list = await reader
  await writer
  assert.deepEqual(
    list.map((i) => i.uid).sort(),
    [a.uid, b.uid].sort(),
    'scan result is missing the write that landed during it',
  )
  // the patched array is now the cached one — no further scan
  assert.equal((await store.listItems()).length, 2)
})

test('snapshot caches are per-day and dropped on append', async () => {
  // FileStore semantics: each read re-parses from disk, so a cached copy can
  // genuinely go stale when the inner store changes behind the cache's back.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-cache-test-'))
  const inner = await FileStore.open(dir)
  const store = CachedStore.over(inner)

  const entry = (title: string) => ({ uid: newUid(), kind: 'task' as const, title, outcome: 'done' as const, at: '2026-10-11T10:00', tags: [] as string[] })

  try {
    await store.appendSnapshotEntries('2026-10-11', [entry('x')], 'Asia/Singapore')
    assert.equal((await store.getSnapshot('2026-10-11'))?.entries.length, 1)
    assert.deepEqual(await store.listSnapshotDates(), ['2026-10-11'])

    // write directly to inner; decorator still serves its cached copy
    await inner.appendSnapshotEntries('2026-10-11', [entry('y')], 'Asia/Singapore')
    assert.equal((await store.getSnapshot('2026-10-11'))?.entries.length, 1, 'stale snapshot served')

    // append through the decorator refreshes
    await store.appendSnapshotEntries('2026-10-11', [entry('z')], 'Asia/Singapore')
    assert.equal((await store.getSnapshot('2026-10-11'))?.entries.length, 3)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('CachedStore.over is idempotent', () => {
  const inner = new InMemoryStore()
  const once = CachedStore.over(inner)
  assert.equal(CachedStore.over(once), once)
})

test('writes counts every mutation plus reload-invalidates — the SSE rev signal (§10.68)', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)
  assert.equal(store.writes, 0)

  await store.putItem(fakeItem('a'))
  await store.putItem(fakeItem('b'))
  assert.equal(store.writes, 2)

  await store.putTemplate(fakeItem('t'))
  assert.equal(store.writes, 3)

  // reads never bump — only request paths that actually wrote produce an event
  await store.getItem(fakeItem('a').uid)
  await store.listItems()
  assert.equal(store.writes, 3)

  // /reload stands in for out-of-band file writes: invalidateAll bumps too
  store.invalidateAll()
  assert.equal(store.writes, 4)
})
