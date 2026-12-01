import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { addItem, expectThrows, makeCtx, run } from './util.js'

async function weekly(store: InMemoryStore) {
  return addItem(store, 'Water plants', {
    rrule: 'FREQ=DAILY;INTERVAL=2',
    start: '2026-10-01T09:00',
    tags: ['home'],
  })
}

test('series renders virtual occurrences on the right days', async () => {
  const store = new InMemoryStore()
  const series = await weekly(store)
  assert.equal(series.recurrenceRule, 'FREQ=DAILY;INTERVAL=2')

  const on = await run(store, { op: 'list', args: { day: '2026-10-05' } })
  if (on.type !== 'day') throw new Error('bad type')
  assert.deepEqual(on.day.occurrences.map((o) => o.start), ['2026-10-05T09:00'])
  assert.equal(on.day.occurrences[0].templateUid, series.uid)

  const off = await run(store, { op: 'list', args: { day: '2026-10-06' } })
  if (off.type !== 'day') throw new Error('bad type')
  assert.equal(off.day.occurrences.length, 0)
})

test('monthly last-weekday rules expand to each month-end weekday (§10.71)', async () => {
  const store = new InMemoryStore()
  const series = await addItem(store, 'Pay rent', {
    rrule: 'FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH',
    start: '2026-12-01T18:00',
  })
  assert.equal(series.recurrenceRule, 'FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH')

  const on = await run(store, { op: 'list', args: { day: '2026-12-31' } })
  if (on.type !== 'day') throw new Error('bad type')
  assert.deepEqual(on.day.occurrences.map((o) => o.start), ['2026-12-31T18:00'])

  const next = await run(store, { op: 'list', args: { day: '2027-01-28' } })
  if (next.type !== 'day') throw new Error('bad type')
  assert.deepEqual(next.day.occurrences.map((o) => o.start), ['2027-01-28T18:00'])

  // the rrule lib back-counts from month end; nothing fires on plain days
  const before = await run(store, { op: 'list', args: { day: '2026-12-24' } })
  if (before.type !== 'day') throw new Error('bad type')
  assert.equal(before.day.occurrences.length, 0)
})

test('completing an occurrence materializes it; template stays clean', async () => {
  const store = new InMemoryStore()
  const series = await weekly(store)

  const r = await run(store, { op: 'done', args: { ref: `${series.uid.slice(0, 8)}@2026-10-05T09:00` } })
  if (r.type !== 'done') throw new Error('bad type')
  assert.equal(r.materialized, true)
  assert.equal(r.item.recurrenceOf, series.uid)
  assert.equal(r.item.start, '2026-10-05T09:00')
  assert.equal(r.item.completedAt, '2026-10-10T21:30')
  assert.equal(r.snapshotDate, '2026-10-10')

  // template untouched
  const shown = await run(store, { op: 'show', args: { ref: series.uid } })
  if (shown.type !== 'item' || shown.isTemplate !== true) throw new Error('expected template')
  assert.equal(shown.item.completedAt, undefined)

  // the done occurrence now renders as a scheduled item, not a virtual one
  const day = await run(store, { op: 'list', args: { day: '2026-10-05' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.scheduled.length, 1)
  assert.equal(day.day.occurrences.length, 0)

  // other occurrences of the same series still render
  const day2 = await run(store, { op: 'list', args: { day: '2026-10-07' } })
  if (day2.type !== 'day') throw new Error('bad type')
  assert.equal(day2.day.occurrences.length, 1)
})

test('materialized occurrences inherit the template provenance', async () => {
  const store = new InMemoryStore()
  const series = await weekly(store)
  await store.putTemplate({ ...series, source: 'ticktick' })

  const r = await run(store, { op: 'done', args: { ref: `${series.uid.slice(0, 8)}@2026-10-05T09:00` } })
  if (r.type !== 'done') throw new Error('bad type')
  assert.equal(r.item.source, 'ticktick')

  // an unstamped template materializes editable occurrences
  const store2 = new InMemoryStore()
  const local = await weekly(store2)
  const r2 = await run(store2, { op: 'done', args: { ref: `${local.uid.slice(0, 8)}@2026-10-05T09:00` } })
  if (r2.type !== 'done') throw new Error('bad type')
  assert.equal(r2.item.source, undefined)
})

test('virtual occurrences carry the template provenance', async () => {
  const store = new InMemoryStore()
  const series = await weekly(store)
  await store.putTemplate({ ...series, source: 'ticktick' })
  const day = await run(store, { op: 'list', args: { day: '2026-10-05' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.occurrences.length, 1)
  assert.equal(day.day.occurrences[0].source, 'ticktick')
})

test('wrong occurrence start is rejected; bare template ref to done is rejected', async () => {
  const store = new InMemoryStore()
  const series = await weekly(store)
  await expectThrows(
    () => run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-06T09:00` } }),
    'no occurrence',
  )
  await expectThrows(() => run(store, { op: 'done', args: { ref: series.uid.slice(0, 8) } }), 'series template')
})

test('materialized occurrences carry the template notify flag', async () => {
  const store = new InMemoryStore()
  const series = await addItem(store, 'Ping series', {
    rrule: 'FREQ=DAILY;INTERVAL=2',
    start: '2026-10-01T09:00',
    notify: true,
  })
  const r = await run(store, { op: 'done', args: { ref: `${series.uid}@2026-10-05T09:00` } })
  if (r.type !== 'done') throw new Error('bad type')
  assert.equal(r.item.notify, true)
})
