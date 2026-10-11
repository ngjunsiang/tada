import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { InMemoryStore, newUid, type Item } from '@tada/core'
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

test('cached reads hit memory; writes invalidate and re-read fresh', async () => {
  const inner = new InMemoryStore()
  const store = CachedStore.over(inner)

  const a = fakeItem('a')
  await store.putItem(a)
  assert.deepEqual(await store.listItems().then((l) => l.length), 1)

  // bypass the cache: inner sees the write, cache must not serve stale lists
  const b = fakeItem('b')
  await inner.putItem(b)
  assert.deepEqual(await store.listItems().then((l) => l.length), 1, 'stale cache served')

  // a write through the decorator drops the cache
  await store.putItem(b)
  assert.deepEqual(await store.listItems().then((l) => l.length), 2)
})

test('snapshot caches are per-day and dropped on append', async () => {
  // FileStore semantics: each read re-parses from disk, so a cached copy can
  // genuinely go stale when the inner store changes behind the cache's back.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-cache-test-'))
  const inner = await FileStore.open(dir)
  const store = CachedStore.over(inner)

  const entry = (title: string) => ({ uid: newUid(), kind: 'task' as const, title, completedAt: '2026-10-11T10:00', tags: [] as string[] })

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
