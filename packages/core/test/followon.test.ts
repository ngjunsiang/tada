import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { addItem, expectThrows, run } from './util.js'

test('add with followsFrom stamps the link and merges tags (deduped, typed first)', async () => {
  const store = new InMemoryStore()
  const pred = await addItem(store, 'Move in', { tags: ['admin'] })
  const r = await run(store, {
    op: 'add',
    args: { title: 'Book mover', tags: ['admin', 'errand'], followsFrom: pred.uid.slice(0, 8) },
  })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.followedFrom, pred.uid)
  assert.deepEqual([...r.item.tags].sort(), ['admin', 'errand'])

  // the predecessor is never written — the link lives on the new item only
  const shown = await run(store, { op: 'show', args: { ref: pred.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.item.followedFrom, undefined)
})

test('follow-ons attach to items, not series templates', async () => {
  const store = new InMemoryStore()
  await run(store, { op: 'add', args: { title: 'Water plants', rrule: 'FREQ=WEEKLY;BYDAY=MO', start: '2026-10-12T09:00' } })
  const [tpl] = await store.listTemplates()
  await expectThrows(
    () => run(store, { op: 'add', args: { title: 'X', followsFrom: tpl.uid.slice(0, 8) } }),
    'series template',
  )
  await expectThrows(
    () => run(store, { op: 'add', args: { title: 'X', rrule: 'FREQ=DAILY', followsFrom: tpl.uid.slice(0, 8) } }),
    'series template cannot be a follow-on',
  )
})

test('done and cancelled predecessors are accepted — only the new item is written', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  await run(store, { op: 'done', args: { ref: a.uid } })
  const b = await run(store, { op: 'add', args: { title: 'B', followsFrom: a.uid } })
  if (b.type !== 'item') throw new Error('bad type')
  assert.equal(b.item.followedFrom, a.uid)

  const c = await addItem(store, 'C')
  await run(store, { op: 'cancel', args: { ref: c.uid } })
  // full uids: same-ms UUIDv7s share 8–13 char prefixes (PRD §10.29 gotcha)
  const d = await run(store, { op: 'add', args: { title: 'D', followsFrom: c.uid } })
  if (d.type !== 'item') throw new Error('bad type')
  assert.equal(d.item.followedFrom, c.uid)
})

test('show returns followons in creation order plus the resolved predecessor', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await run(store, { op: 'add', args: { title: 'B', followsFrom: a.uid } })
  const c = await run(store, { op: 'add', args: { title: 'C', followsFrom: a.uid } })
  if (b.type !== 'item' || c.type !== 'item') throw new Error('bad type')

  const r = await run(store, { op: 'show', args: { ref: a.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  // same-minute createdAt ties break on the (monotonic) uids = insertion order
  assert.deepEqual(r.followons?.map((f) => f.uid), [b.item.uid, c.item.uid])
  assert.equal(r.predecessor, undefined)

  const r2 = await run(store, { op: 'show', args: { ref: b.item.uid } })
  if (r2.type !== 'item') throw new Error('bad type')
  assert.equal(r2.predecessor?.uid, a.uid)
  assert.deepEqual(r2.followons, [])
})

test('a dangling followedFrom resolves to predecessor null (sync removed the file)', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await run(store, { op: 'add', args: { title: 'B', followsFrom: a.uid } })
  if (b.type !== 'item') throw new Error('bad type')
  store.items.delete(a.uid) // what the sync removal pass does to real files

  const r = await run(store, { op: 'show', args: { ref: b.item.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.predecessor, null)
  assert.equal(r.item.followedFrom, a.uid) // the link itself is preserved
})

test('chains counts follow-ons per predecessor uid', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const d = await addItem(store, 'D')
  await run(store, { op: 'add', args: { title: 'B', followsFrom: a.uid } })
  await run(store, { op: 'add', args: { title: 'C', followsFrom: a.uid } })
  await run(store, { op: 'add', args: { title: 'E', followsFrom: d.uid } })
  await addItem(store, 'F') // no chain

  const r = await run(store, { op: 'chains', args: {} })
  if (r.type !== 'chains') throw new Error('bad type')
  assert.deepEqual(r.counts, { [a.uid]: 2, [d.uid]: 1 })
})
