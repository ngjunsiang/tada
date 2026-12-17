import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { occurrencesOnDay } from '../src/recurrence.js'
import { addItem, expectThrows, makeCtx, run } from './util.js'

async function daily(store: Parameters<typeof addItem>[0]) {
  return addItem(store, 'Water plants', {
    rrule: 'FREQ=DAILY;INTERVAL=2',
    start: '2026-10-01T09:00',
    notes: 'front porch',
  })
}

test('edit on a tada-created template changes content and re-expands', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)

  const r = await run(store, {
    op: 'edit',
    args: { ref: series.uid, title: 'Water the ferns', recurrenceRule: 'FREQ=WEEKLY;BYDAY=FR', start: '2026-10-02T18:30', notes: '' },
  })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.title, 'Water the ferns')
  assert.equal(r.item.recurrenceRule, 'FREQ=WEEKLY;BYDAY=FR')
  assert.equal(r.item.start, '2026-10-02T18:30')
  assert.equal(r.item.notes, undefined)
  assert.equal(r.item.updatedAt, makeCtx().now)

  const occs = await occurrencesOnDay(store, '2026-10-09')
  assert.deepEqual(occs.map((o) => o.start), ['2026-10-09T18:30'])
})

test('edit a single template field keeps the rest', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  const r = await run(store, { op: 'edit', args: { ref: series.uid, notes: 'back porch' } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.notes, 'back porch')
  assert.equal(r.item.title, 'Water plants')
  assert.equal(r.item.recurrenceRule, 'FREQ=DAILY;INTERVAL=2')
  assert.equal(r.item.start, '2026-10-01T09:00')
})

test('template edit toggles the notify flag', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  const on = await run(store, { op: 'edit', args: { ref: series.uid, notify: true } })
  if (on.type !== 'item') throw new Error('bad type')
  assert.equal(on.item.notify, true)
  const off = await run(store, { op: 'edit', args: { ref: series.uid, notify: false } })
  if (off.type !== 'item') throw new Error('bad type')
  assert.equal(off.item.notify, undefined)
})

test('template edit is tada-mastered for ticktick series (freeze lifted 2026-12-17); bad input still rejected', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  await store.putTemplate({ ...series, source: 'ticktick' })
  // the freeze lift: provenance is metadata, not a gate — the edit lands
  const r = await run(store, { op: 'edit', args: { ref: series.uid, title: 'x' } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.title, 'x')
  assert.equal(r.item.source, 'ticktick') // provenance kept

  const store2 = new InMemoryStore()
  const local = await daily(store2)
  await expectThrows(
    () => run(store2, { op: 'edit', args: { ref: local.uid } }),
    'nothing to edit',
  )
  await expectThrows(() => run(store2, { op: 'edit', args: { ref: local.uid, title: '  ' } }), 'must not be empty')
  await expectThrows(
    () => run(store2, { op: 'edit', args: { ref: local.uid, recurrenceRule: '' } }),
    'recurrence rule',
  )
  await expectThrows(
    () => run(store2, { op: 'edit', args: { ref: local.uid, recurrenceRule: 'FREQ=WEEKLY;BYDAY=XY' } }),
    'invalid recurrence rule',
  )
})

test('invalid recurrence rules are rejected at add time, not stored', async () => {
  const store = new InMemoryStore()
  await expectThrows(
    () => addItem(store, 'Broken', { rrule: 'FREQ=WEEKLY;BYDAY=NOPE', start: '2026-10-01T09:00' }),
    'invalid recurrence rule',
  )
  assert.equal((await store.listTemplates()).length, 0)
})

test('cancel ends a series: occurrences vanish and completions 404', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)

  // one occurrence completes before the series ends
  const done = await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-05T09:00` } })
  if (done.type !== 'done') throw new Error('bad type')
  const materializedUid = done.item.uid

  const r = await run(store, { op: 'cancel', args: { ref: series.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.status, 'cancelled')

  const day = await run(store, { op: 'list', args: { day: '2026-10-07' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.occurrences.length, 0)

  await expectThrows(
    () => run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-07T09:00` } }),
    'no occurrence',
  )

  // materialized history is untouched and still renders as a scheduled item
  const kept = await store.getItem(materializedUid)
  assert.equal(kept?.completedAt, '2026-10-10T21:30')
  const doneDay = await run(store, { op: 'list', args: { day: '2026-10-05' } })
  if (doneDay.type !== 'day') throw new Error('bad type')
  assert.equal(doneDay.day.scheduled.length, 1)

  // second cancel is a no-op
  const again = await run(store, { op: 'cancel', args: { ref: series.uid } })
  if (again.type !== 'item') throw new Error('bad type')
  assert.equal(again.item.status, 'cancelled')
})

test('series end on a ticktick-marked template succeeds (freeze lifted 2026-12-17, operator ruling)', async () => {
  // The operator hit this live: the pre-flip freeze routed TickTick-derived
  // series to the (dormant) TickTick lane, so the companion could not end
  // them. tada-mastered now — the cancel lands, provenance kept.
  const store = new InMemoryStore()
  const series = await daily(store)
  await store.putTemplate({ ...series, source: 'ticktick' })
  const r = await run(store, { op: 'cancel', args: { ref: series.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.status, 'cancelled')
  assert.equal(r.item.source, 'ticktick')
  // §10.54: a cancelled series generates no occurrences
  const day = await run(store, { op: 'list', args: { day: '2026-10-07' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.occurrences.length, 0)
})

test('a cancelled template is frozen: no edits, no occurrences', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  await run(store, { op: 'cancel', args: { ref: series.uid } })
  await expectThrows(
    () => run(store, { op: 'edit', args: { ref: series.uid, title: 'x' } }),
    'cancelled and frozen',
  )
  const occs = await occurrencesOnDay(store, '2026-10-05')
  assert.equal(occs.length, 0)
})

test('tags add/remove on a tada-created template; ticktick and cancelled are frozen', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  const added = await run(store, { op: 'tag', args: { ref: series.uid, action: 'add', tag: 'home' } })
  if (added.type !== 'item') throw new Error('bad type')
  assert.deepEqual(added.item.tags, ['home'])
  const removed = await run(store, { op: 'tag', args: { ref: series.uid, action: 'remove', tag: 'home' } })
  if (removed.type !== 'item') throw new Error('bad type')
  assert.deepEqual(removed.item.tags, [])

  await store.putTemplate({ ...series, source: 'ticktick', tags: ['synced'] })
  await expectThrows(
    () => run(store, { op: 'tag', args: { ref: series.uid, action: 'remove', tag: 'synced' } }),
    'imported from TickTick',
  )

  const store2 = new InMemoryStore()
  const local = await daily(store2)
  await run(store2, { op: 'cancel', args: { ref: local.uid } })
  await expectThrows(
    () => run(store2, { op: 'tag', args: { ref: local.uid, action: 'add', tag: 'x' } }),
    'series',
  )
})

test('notify toggles on a template; ticktick series included', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  const on = await run(store, { op: 'notify', args: { ref: series.uid, on: true } })
  if (on.type !== 'item') throw new Error('bad type')
  assert.equal(on.item.notify, true)

  await store.putTemplate({ ...series, source: 'ticktick' })
  const tick = await run(store, { op: 'notify', args: { ref: series.uid } })
  if (tick.type !== 'item') throw new Error('bad type')
  assert.equal(tick.item.notify, true) // flipped from unset — provenance is no bar here

  const store2 = new InMemoryStore()
  const local = await daily(store2)
  await run(store2, { op: 'cancel', args: { ref: local.uid } })
  await expectThrows(() => run(store2, { op: 'notify', args: { ref: local.uid } }), 'cancelled and frozen')
})

test('adopt: a scheduled item becomes its series first occurrence (§10.55)', async () => {
  const store = new InMemoryStore()
  const item = await addItem(store, 'Eat grapes', { start: '2026-10-14T15:00', tags: ['snack'], notes: 'in the fridge' })

  const r = await run(store, {
    op: 'add',
    args: { title: 'Eat grapes', tags: ['snack'], notes: 'in the fridge', rrule: 'FREQ=WEEKLY;BYDAY=WE', adopt: item.uid },
  })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.recurrenceRule, 'FREQ=WEEKLY;BYDAY=WE')
  // anchor defaults to the adopted item's slot
  assert.equal(r.item.start, '2026-10-14T15:00')

  // the item kept its identity, gained the link and nothing else
  const kept = await store.getItem(item.uid)
  assert.equal(kept?.recurrenceOf, r.item.uid)
  assert.equal(kept?.start, '2026-10-14T15:00')
  assert.equal(kept?.title, 'Eat grapes')
  assert.equal(kept?.completedAt, undefined)

  // the anchor day renders the item as scheduled with no virtual duplicate
  const day = await run(store, { op: 'list', args: { day: '2026-10-14' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.scheduled.length, 1)
  assert.equal(day.day.scheduled[0].recurrenceOf, r.item.uid)
  assert.equal(day.day.occurrences.length, 0)

  // later occurrences still generate
  const next = await run(store, { op: 'list', args: { day: '2026-10-21' } })
  if (next.type !== 'day') throw new Error('bad type')
  assert.deepEqual(next.day.occurrences.map((o) => o.start), ['2026-10-21T15:00'])
})

test('adopt: a floating item gains the anchor slot', async () => {
  const store = new InMemoryStore()
  const item = await addItem(store, 'Stretch', {})
  const r = await run(store, {
    op: 'add',
    args: { title: 'Stretch', rrule: 'FREQ=DAILY', start: '2026-10-14T07:30', adopt: item.uid },
  })
  if (r.type !== 'item') throw new Error('bad type')
  const kept = await store.getItem(item.uid)
  assert.equal(kept?.start, '2026-10-14T07:30')
  assert.equal(kept?.recurrenceOf, r.item.uid)
  const day = await run(store, { op: 'list', args: { day: '2026-10-14' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.occurrences.length, 0)
})

test('adopt guards: done, cancelled, linked, template, missing rrule (the ticktick freeze lifted 2026-12-17)', async () => {
  const store = new InMemoryStore()
  const tick = await addItem(store, 'imported', { start: '2026-10-14T09:00' })
  await store.putItem({ ...tick, source: 'ticktick' })
  const done = await addItem(store, 'done one', { start: '2026-10-14T09:00' })
  await store.putItem({ ...done, completedAt: '2026-10-14T10:00' })
  const cancelled = await addItem(store, 'gone', {})
  await store.putItem({ ...cancelled, status: 'cancelled' })
  const template = await addItem(store, 'series', { rrule: 'FREQ=DAILY', start: '2026-10-14T09:00' })
  const occ = await addItem(store, 'occurrence', { start: '2026-10-14T09:00' })
  await store.putItem({ ...occ, recurrenceOf: template.uid })
  const plain = await addItem(store, 'plain', { start: '2026-10-14T09:00' })

  for (const [ref, needle] of [
    [done.uid, 'done and frozen'],
    [cancelled.uid, 'cancelled and frozen'],
    [occ.uid, 'already an occurrence'],
    [template.uid, 'already a template'],
  ] as const) {
    await expectThrows(
      () => run(store, { op: 'add', args: { title: 'x', rrule: 'FREQ=DAILY', adopt: ref } }),
      needle,
    )
  }
  await expectThrows(
    () => run(store, { op: 'add', args: { title: 'x', adopt: plain.uid } }),
    '--adopt needs --rrule',
  )
  // plain survives every rejected attempt
  assert.equal((await store.getItem(plain.uid))?.recurrenceOf, undefined)
  // the ticktick freeze lifted: a TickTick-origin item is adoptable now —
  // tada-mastered in the Core era, provenance kept
  const adopted = await run(store, { op: 'add', args: { title: 'x', rrule: 'FREQ=DAILY', adopt: tick.uid } })
  if (adopted.type !== 'item') throw new Error('bad type')
  assert.equal((await store.getItem(tick.uid))?.recurrenceOf, adopted.item.uid)
  assert.equal((await store.getItem(tick.uid))?.source, 'ticktick')
})

test('show on a template lists its materialized occurrences in start order (§10.62)', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  // checked out of chronological order — the history still reads in start order
  await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-03T09:00` } })
  await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-01T09:00` } })

  const r = await run(store, { op: 'show', args: { ref: series.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  const occs = r.occurrences ?? []
  assert.deepEqual(occs.map((o) => o.start), ['2026-10-01T09:00', '2026-10-03T09:00'])
  for (const o of occs) {
    assert.equal(o.recurrenceOf, series.uid)
    assert.ok(o.completedAt)
  }
})

test('an adopted first occurrence rides the same history, still open', async () => {
  const store = new InMemoryStore()
  // slots ahead of ctx.now (2026-10-10): a stale slot would be floated by the
  // rollover sweep before the adoption anchors on it
  const first = await addItem(store, 'Stretch', { start: '2026-10-11T07:00' })
  const series = await addItem(store, 'Stretch', { rrule: 'FREQ=DAILY', adopt: first.uid })
  await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-13T07:00` } })

  const r = await run(store, { op: 'show', args: { ref: series.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  const occs = r.occurrences ?? []
  assert.deepEqual(occs.map((o) => o.start), ['2026-10-11T07:00', '2026-10-13T07:00'])
  assert.equal(occs[0].completedAt, undefined)
  assert.ok(occs[1].completedAt)
})

test('show on a plain item carries no occurrences field', async () => {
  const store = new InMemoryStore()
  const item = await addItem(store, 'One-off')
  await addItem(store, 'series', { rrule: 'FREQ=DAILY', start: '2026-10-01T09:00' })
  const r = await run(store, { op: 'show', args: { ref: item.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal('occurrences' in r, false)
  assert.equal('series' in r, false)
})

test('show on an occurrence resolves its parent series template (§10.72)', async () => {
  const store = new InMemoryStore()
  const series = await daily(store)
  const done = await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-01T09:00` } })
  if (done.type !== 'done') throw new Error('bad type')

  const r = await run(store, { op: 'show', args: { ref: done.item.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.series?.uid, series.uid)
  assert.equal(r.series?.title, series.title)

  // ending the series keeps the template in the store — occurrences still resolve it
  await run(store, { op: 'cancel', args: { ref: series.uid } })
  const afterEnd = await run(store, { op: 'show', args: { ref: done.item.uid } })
  if (afterEnd.type !== 'item') throw new Error('bad type')
  assert.equal(afterEnd.series?.uid, series.uid)
  assert.equal(afterEnd.series?.status, 'cancelled')
})

test('show on an orphan occurrence returns series: null when the template is gone', async () => {
  const store = new InMemoryStore()
  const occ = await addItem(store, 'Orphan', { start: '2026-10-11T09:00' })
  await store.putItem({ ...occ, recurrenceOf: '01900000-0000-7000-8000-000000000000' })

  const r = await run(store, { op: 'show', args: { ref: occ.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.series, null)
})

test('done with a UTC-suffixed occurrence ref materializes the same slot (core slice B)', async () => {
  const store = new InMemoryStore()
  const series = await daily(store) // 2026-10-01T09:00 Asia/Singapore
  // the notification open_path form: the slot in UTC ISO ("2026-10-05T01:00:00Z")
  const done = await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-05T01:00:00Z` } })
  if (done.type !== 'done') throw new Error('bad type')
  assert.equal(done.item.start, '2026-10-05T09:00')
  assert.equal(done.item.recurrenceOf, series.uid)
  // ...and a plain re-done of that item reports alreadyDone (the slot's
  // completion is idempotent, the materialized item is the one)
  const again = await run(store, { op: 'done', args: { ref: done.item.uid } })
  if (again.type !== 'done') throw new Error('bad type')
  assert.equal(again.alreadyDone, true)
  assert.equal(again.item.uid, done.item.uid)
})
