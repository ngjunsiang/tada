import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { FileStore } from '../src/file-store.js'
import { newUid, type Item } from '@tada/core'

async function tmpStore(): Promise<{ store: FileStore; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-store-test-'))
  return { store: await FileStore.open(dir), dir }
}

function fakeItem(overrides: Partial<Item> = {}): Item {
  const uid = newUid()
  return {
    uid,
    kind: 'task',
    title: 'Test item',
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: '2026-10-10T09:00',
    updatedAt: '2026-10-10T09:00',
    ...overrides,
  }
}

test('putItem/getItem round-trips through disk', async () => {
  const { store } = await tmpStore()
  const item = fakeItem({ title: 'Round trip', start: '2026-10-11T09:00', duration: 'PT30M' })
  await store.putItem(item)
  const back = await store.getItem(item.uid)
  assert.ok(back)
  assert.equal(back.title, 'Round trip')
  assert.equal(back.start, '2026-10-11T09:00')
  assert.equal(await store.getItem(newUid()), null)
})

test('snapshot append is idempotent per uid', async () => {
  const { store } = await tmpStore()
  const item = fakeItem({ completedAt: '2026-10-10T16:45' })
  const entry = {
    uid: item.uid,
    kind: item.kind,
    title: item.title,
    outcome: 'done' as const,
    at: item.completedAt as string,
    tags: [],
  }
  await store.appendSnapshotEntries('2026-10-10', [entry], 'Asia/Singapore')
  await store.appendSnapshotEntries('2026-10-10', [{ ...entry }], 'Asia/Singapore')
  const snap = await store.getSnapshot('2026-10-10')
  assert.ok(snap)
  assert.equal(snap.entries.length, 1)
  assert.deepEqual(await store.listSnapshotDates(), ['2026-10-10'])
  assert.equal(await store.getSnapshot('2026-10-11'), null)
})

test('snapshot entries are outcome + at (§10.58); pre-collapse files need the backfill', async () => {
  const { store, dir } = await tmpStore()
  await fs.mkdir(path.join(dir, 'snapshots'), { recursive: true })

  // a done and a cancelled entry round-trip on one day, outcome carrying the
  // meaning of `at`
  await store.appendSnapshotEntries(
    '2026-10-10',
    [
      { uid: newUid(), kind: 'task', title: 'Finished', outcome: 'done', at: '2026-10-10T09:00', tags: [] },
      { uid: newUid(), kind: 'task', title: 'Dropped', outcome: 'cancelled', at: '2026-10-10T18:04', tags: [] },
    ],
    'Asia/Singapore',
  )
  const back = await store.getSnapshot('2026-10-10')
  assert.ok(back)
  assert.equal(back.entries.find((e) => e.title === 'Dropped')?.at, '2026-10-10T18:04')
  assert.equal(back.entries.find((e) => e.title === 'Finished')?.outcome, 'done')
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'snapshots', '2026-10-10.json'), 'utf8'))
  assert.ok(raw.entries.every((e: { at?: string; completedAt?: string; cancelledAt?: string }) => e.at && !e.completedAt && !e.cancelledAt))

  // a pre-§10.58 two-timestamp row no longer parses — reads fail loudly until
  // scripts/backfill-snapshot-at.mjs migrates the file (the migration contract)
  const legacyUid = newUid()
  await fs.writeFile(
    path.join(dir, 'snapshots', '2026-10-11.json'),
    JSON.stringify({
      date: '2026-10-11',
      timeZone: 'Asia/Singapore',
      entries: [{ uid: legacyUid, kind: 'task', title: 'Old done', completedAt: '2026-10-11T09:00', tags: [] }],
    }),
  )
  await assert.rejects(() => store.getSnapshot('2026-10-11'))
})

test('files are pretty-printed JSON and no temp files leak', async () => {
  const { store, dir } = await tmpStore()
  await store.putItem(fakeItem())
  await store.putTemplate(fakeItem({ title: 'Template' }))
  const itemsDir = path.join(dir, 'items')
  const file = (await fs.readdir(itemsDir))[0]
  const raw = await fs.readFile(path.join(itemsDir, file), 'utf8')
  assert.ok(raw.startsWith('{\n  "uid"'), 'expected 2-space pretty JSON')
  assert.deepEqual(JSON.parse(raw).title, 'Test item')
  for (const sub of ['items', 'series', 'snapshots']) {
    const names = await fs.readdir(path.join(dir, sub))
    assert.ok(names.every((n) => !n.includes('.tmp-')), `temp file leaked in ${sub}: ${names}`)
  }
})

test('templates and items live in separate directories', async () => {
  const { store, dir } = await tmpStore()
  const t = fakeItem({ title: 'Series', recurrenceRule: 'FREQ=DAILY' })
  await store.putTemplate(t)
  assert.equal(await store.getItem(t.uid), null)
  const back = await store.getTemplate(t.uid)
  assert.ok(back)
  assert.equal(back.recurrenceRule, 'FREQ=DAILY')
  assert.equal((await fs.readdir(path.join(dir, 'series'))).length, 1)
  assert.equal((await fs.readdir(path.join(dir, 'items'))).length, 0)
})
