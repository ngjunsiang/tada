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

test('chains blocked map: an open predecessor blocks, done/cancelled/dangling do not (§10.74)', async () => {
  const store = new InMemoryStore()
  const open = await addItem(store, 'Open pred')
  const doneP = await addItem(store, 'Done pred')
  const cancelP = await addItem(store, 'Cancelled pred')
  await run(store, { op: 'done', args: { ref: doneP.uid } })
  await run(store, { op: 'cancel', args: { ref: cancelP.uid } })

  const s1 = await run(store, { op: 'add', args: { title: 'S open', followsFrom: open.uid } })
  if (s1.type !== 'item') throw new Error('bad type')
  await run(store, { op: 'add', args: { title: 'S of done', followsFrom: doneP.uid } })
  await run(store, { op: 'add', args: { title: 'S of cancelled', followsFrom: cancelP.uid } })
  // dangling link: the predecessor file vanished after the add (sync removal)
  const gone = await addItem(store, 'Vanishing pred')
  await run(store, { op: 'add', args: { title: 'S dangling', followsFrom: gone.uid } })
  store.items.delete(gone.uid)

  const r = await run(store, { op: 'chains', args: {} })
  if (r.type !== 'chains') throw new Error('bad type')
  assert.deepEqual(r.blocked, { [s1.item.uid]: 'Open pred' })
})

test('followon attach stamps the link on the successor only', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await addItem(store, 'B')
  const r = await run(store, { op: 'followon', args: { ref: b.uid, after: a.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.followedFrom, a.uid)
  const shown = await run(store, { op: 'show', args: { ref: a.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.item.followedFrom, undefined) // predecessor untouched
  assert.deepEqual(shown.followons?.map((f) => f.uid), [b.uid])
})

test('followon attach: templates rejected on both ends, self-link rejected', async () => {
  const store = new InMemoryStore()
  const item = await addItem(store, 'Item')
  await run(store, { op: 'add', args: { title: 'S', rrule: 'FREQ=DAILY', start: '2026-10-12T09:00' } })
  const [tpl] = await store.listTemplates()
  await expectThrows(() => run(store, { op: 'followon', args: { ref: tpl.uid, after: item.uid } }), 'series template')
  await expectThrows(() => run(store, { op: 'followon', args: { ref: item.uid, after: tpl.uid } }), 'series template')
  await expectThrows(() => run(store, { op: 'followon', args: { ref: item.uid, after: item.uid } }), 'cannot follow on from itself')
})

test('followon attach: same link idempotent, different predecessor conflicts', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await addItem(store, 'B')
  const c = await addItem(store, 'C')
  await run(store, { op: 'followon', args: { ref: b.uid, after: a.uid } })
  const again = await run(store, { op: 'followon', args: { ref: b.uid, after: a.uid } })
  if (again.type !== 'item') throw new Error('bad type')
  assert.equal(again.item.followedFrom, a.uid) // quiet no-op
  await expectThrows(() => run(store, { op: 'followon', args: { ref: b.uid, after: c.uid } }), 'already follows')
})

test('followon attach rejects cycles: direct and transitive', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await addItem(store, 'B')
  const c = await addItem(store, 'C')
  await run(store, { op: 'followon', args: { ref: b.uid, after: a.uid } }) // A -> B
  await run(store, { op: 'followon', args: { ref: c.uid, after: b.uid } }) // A -> B -> C
  await expectThrows(() => run(store, { op: 'followon', args: { ref: a.uid, after: b.uid } }), 'circular chain')
  await expectThrows(() => run(store, { op: 'followon', args: { ref: a.uid, after: c.uid } }), 'circular chain')
  // unrelated attach still works after the rejected ones
  const d = await addItem(store, 'D')
  const r = await run(store, { op: 'followon', args: { ref: d.uid, after: c.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.followedFrom, c.uid)
})

test('followon attach works on done/cancelled successors (link is tada-native metadata, not content)', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const doneItem = await addItem(store, 'Done one')
  await run(store, { op: 'done', args: { ref: doneItem.uid } })
  const cancelled = await addItem(store, 'Cancelled one')
  await run(store, { op: 'cancel', args: { ref: cancelled.uid } })
  const r1 = await run(store, { op: 'followon', args: { ref: doneItem.uid, after: a.uid } })
  if (r1.type !== 'item') throw new Error('bad type')
  assert.equal(r1.item.followedFrom, a.uid)
  const r2 = await run(store, { op: 'followon', args: { ref: cancelled.uid, after: a.uid } })
  if (r2.type !== 'item') throw new Error('bad type')
  assert.equal(r2.item.followedFrom, a.uid)
})

test('followon detach removes the link, idempotent, works on dangling links', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await addItem(store, 'B')
  await run(store, { op: 'followon', args: { ref: b.uid, after: a.uid } })
  const off = await run(store, { op: 'followon', args: { ref: b.uid, detach: true } })
  if (off.type !== 'item') throw new Error('bad type')
  assert.equal(off.item.followedFrom, undefined)
  const again = await run(store, { op: 'followon', args: { ref: b.uid, detach: true } })
  if (again.type !== 'item') throw new Error('bad type') // idempotent no-op

  // dangling: the predecessor vanished (sync removal) — detach still cleans up
  await run(store, { op: 'followon', args: { ref: b.uid, after: a.uid } })
  store.items.delete(a.uid)
  const dangling = await run(store, { op: 'followon', args: { ref: b.uid, detach: true } })
  if (dangling.type !== 'item') throw new Error('bad type')
  assert.equal(dangling.item.followedFrom, undefined)
})

test('followon arg validation: exactly one of after/detach/insert is required', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  await expectThrows(() => run(store, { op: 'followon', args: { ref: a.uid } }), 'nothing to do')
  await expectThrows(
    () => run(store, { op: 'followon', args: { ref: a.uid, after: a.uid, detach: true } }),
    'exactly one',
  )
  await expectThrows(
    () => run(store, { op: 'followon', args: { ref: a.uid, insert: 'N', detach: true } }),
    'exactly one',
  )
  await expectThrows(
    () => run(store, { op: 'followon', args: { ref: a.uid, insert: 'N', after: a.uid } }),
    'exactly one',
  )
})

test('followon insert splices a floating item between predecessor and successor (§10.53)', async () => {
  const store = new InMemoryStore()
  const p = await addItem(store, 'P', { tags: ['admin'] })
  const c = await run(store, { op: 'add', args: { title: 'C', followsFrom: p.uid } })
  if (c.type !== 'item') throw new Error('bad type')

  const r = await run(store, { op: 'followon', args: { ref: c.item.uid, insert: 'N', tags: ['errand'] } })
  if (r.type !== 'item') throw new Error('bad type')
  // the created item is a floating task following P — typed tags merge with
  // the inherited ones, deduped
  assert.equal(r.item.followedFrom, p.uid)
  assert.equal(r.item.start, undefined)
  assert.deepEqual([...r.item.tags].sort(), ['admin', 'errand'])

  // the successor re-points at the new item; P's only follow-on is now N
  const shown = await run(store, { op: 'show', args: { ref: c.item.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.predecessor?.uid, r.item.uid)
  const shownP = await run(store, { op: 'show', args: { ref: p.uid } })
  if (shownP.type !== 'item') throw new Error('bad type')
  assert.deepEqual(shownP.followons?.map((f) => f.uid), [r.item.uid])

  // P itself is untouched (the link lives on the successor only)
  assert.equal(shownP.item.followedFrom, undefined)
})

test('followon insert: successors of any status insertable, templates rejected', async () => {
  const store = new InMemoryStore()
  const p = await addItem(store, 'P')
  const doneItem = await addItem(store, 'Done one', { followsFrom: p.uid })
  await run(store, { op: 'done', args: { ref: doneItem.uid } })
  const r = await run(store, { op: 'followon', args: { ref: doneItem.uid, insert: 'N' } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.followedFrom, p.uid)
  const shown = await run(store, { op: 'show', args: { ref: doneItem.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.predecessor?.uid, r.item.uid) // the done successor re-points too

  await run(store, { op: 'add', args: { title: 'S', rrule: 'FREQ=DAILY', start: '2026-10-12T09:00' } })
  const [tpl] = await store.listTemplates()
  await expectThrows(() => run(store, { op: 'followon', args: { ref: tpl.uid, insert: 'N' } }), 'series template')
})

test('followon insert: no predecessor or a dangling one conflicts', async () => {
  const store = new InMemoryStore()
  const lone = await addItem(store, 'Lone')
  await expectThrows(
    () => run(store, { op: 'followon', args: { ref: lone.uid, insert: 'N' } }),
    'has no predecessor',
  )

  const p = await addItem(store, 'P')
  const c = await run(store, { op: 'add', args: { title: 'C', followsFrom: p.uid } })
  if (c.type !== 'item') throw new Error('bad type')
  store.items.delete(p.uid) // what the sync removal pass does to real files
  await expectThrows(
    () => run(store, { op: 'followon', args: { ref: c.item.uid, insert: 'N' } }),
    'missing item',
  )
})
