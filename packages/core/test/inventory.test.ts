import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { addItem, expectThrows, makeCtx, run } from './util.js'

const NOW = '2026-11-19T09:00'

async function makeStore() {
  const store = new InMemoryStore()
  // Open items — always in inventory.
  await addItem(store, 'Buy earplugs')
  await addItem(store, 'Water plants', { rrule: 'FREQ=DAILY;INTERVAL=2', start: '2026-11-15T09:00' })
  // Resolved 1 day before NOW — inside the default 2-day window.
  const fresh = await addItem(store, 'Fresh resolution')
  await run(store, { op: 'done', args: { ref: fresh.uid } }, makeCtx('2026-11-18T10:00'))
  // Resolved 4 days before NOW — outside the default window, inside 7.
  const stale = await addItem(store, 'Stale resolution')
  await run(store, { op: 'done', args: { ref: stale.uid } }, makeCtx('2026-11-15T10:00'))
  return store
}

test('inventory returns open items plus window-resolved, and every template', async () => {
  const store = await makeStore()
  const r = await run(store, { op: 'inventory', args: {} }, makeCtx(NOW))
  if (r.type !== 'items') throw new Error(`expected items, got ${r.type}`)
  const titles = r.items.map((i) => i.title).sort()
  // 'Water plants' is a series template (series/), not a live item —
  // it rides `templates`, not `items`.
  assert.deepEqual(titles, ['Buy earplugs', 'Fresh resolution'])
  // The 4-day-old completion stays out of the default window.
  assert.ok(!titles.includes('Stale resolution'))
  // Fresh resolution carries its completedAt (the conversion lane's etag-adjacent state).
  const fresh = r.items.find((i) => i.title === 'Fresh resolution')
  assert.equal(fresh?.completedAt, '2026-11-18T10:00')
  // Every series template rides along.
  assert.equal(r.templates?.length, 1)
  assert.equal(r.templates?.[0]?.recurrenceRule, 'FREQ=DAILY;INTERVAL=2')
})

test('resolvedWithin widens the trailing window', async () => {
  const store = await makeStore()
  const r = await run(store, { op: 'inventory', args: { resolvedWithin: 7 } }, makeCtx(NOW))
  if (r.type !== 'items') throw new Error(`expected items, got ${r.type}`)
  const titles = r.items.map((i) => i.title).sort()
  assert.deepEqual(titles, [
    'Buy earplugs',
    'Fresh resolution',
    'Stale resolution',
  ])
})

test('resolvedWithin bounds: 0 and 400 rejected, 1 and 365 accepted', async () => {
  const store = await makeStore()
  await expectThrows(() => run(store, { op: 'inventory', args: { resolvedWithin: 0 } }, makeCtx(NOW)), 'resolvedWithin')
  await expectThrows(() => run(store, { op: 'inventory', args: { resolvedWithin: 400 } }, makeCtx(NOW)), 'resolvedWithin')
  const low = await run(store, { op: 'inventory', args: { resolvedWithin: 1 } }, makeCtx(NOW))
  if (low.type !== 'items') throw new Error('bad type')
  const high = await run(store, { op: 'inventory', args: { resolvedWithin: 365 } }, makeCtx(NOW))
  if (high.type !== 'items') throw new Error('bad type')
})

test('inventory is read-only: repeated calls agree, store unchanged', async () => {
  const store = await makeStore()
  const first = await run(store, { op: 'inventory', args: {} }, makeCtx(NOW))
  const second = await run(store, { op: 'inventory', args: {} }, makeCtx(NOW))
  if (first.type !== 'items' || second.type !== 'items') throw new Error('bad type')
  assert.deepEqual(first.items.map((i) => i.uid), second.items.map((i) => i.uid))
  assert.deepEqual(first.templates?.map((t) => t.uid), second.templates?.map((t) => t.uid))
  // The store still holds all three live items (done items are not removed).
  const all = await store.listItems()
  assert.equal(all.length, 3)
  assert.equal((await store.listTemplates()).length, 1)
})
