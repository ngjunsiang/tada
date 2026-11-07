import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { addItem, makeCtx, run } from './util.js'

test('review reports the day honestly across outcomes', async () => {
  const store = new InMemoryStore()

  // yesterday: an event that happened (untouched), an event cancelled, a task missed (will float)
  const yctx = makeCtx('2026-10-09T08:00')
  const happened = await run(store, { op: 'add', args: { title: 'Standup', kind: 'event', start: '2026-10-09T09:00' } }, yctx)
  if (happened.type !== 'item') throw new Error('bad type')
  const dentist = await run(store, { op: 'add', args: { title: 'Dentist', kind: 'event', start: '2026-10-09T14:00' } }, yctx)
  if (dentist.type !== 'item') throw new Error('bad type')
  await run(store, { op: 'cancel', args: { ref: dentist.item.uid } }, yctx)
  const missed = await run(store, { op: 'add', args: { title: 'Missed task', start: '2026-10-09T16:00' } }, yctx)
  if (missed.type !== 'item') throw new Error('bad type')
  await run(store, { op: 'done', args: { ref: missed.item.uid } }, makeCtx('2026-10-09T17:00'))

  // reschedule an event to next week
  const move = await run(store, { op: 'add', args: { title: 'Physio', kind: 'event', start: '2026-10-09T18:00' } }, yctx)
  if (move.type !== 'item') throw new Error('bad type')
  await run(store, { op: 'schedule', args: { ref: move.item.uid, when: '2026-10-13T09:00' } }, yctx)

  // a task that will auto-float at rollover
  const float = await run(store, { op: 'add', args: { title: 'Buy stamps', start: '2026-10-09T11:00' } }, yctx)
  if (float.type !== 'item') throw new Error('bad type')

  const r = await run(store, { op: 'review', args: { date: '2026-10-09' } }, makeCtx('2026-10-10T08:00'))
  if (r.type !== 'review') throw new Error('bad type')
  const by = (title: string) => r.report.events.find((e) => e.item.title === title)
  assert.equal(by('Standup')?.outcome, 'unreviewed')
  assert.equal(by('Dentist')?.outcome, 'cancelled')
  assert.equal(by('Missed task')?.outcome, 'done')
  assert.equal(by('Physio')?.outcome, 'rescheduled')
  assert.equal(by('Physio')?.rescheduledTo, '2026-10-13T09:00')

  assert.equal(r.report.floated.length, 1)
  assert.equal(r.report.floated[0].item.title, 'Buy stamps')
  assert.equal(r.report.floated[0].was, '2026-10-09T11:00')

  // §10.57: the done section is the day's snapshot — done and cancelled
  // interleave by resolution time (dentist decision 08:00, task check-off 17:00)
  assert.equal(r.report.done.length, 2)
  assert.equal(r.report.done[0].title, 'Dentist')
  assert.equal(r.report.done[0].outcome, 'cancelled')
  assert.equal(r.report.done[0].cancelledAt, '2026-10-09T08:00')
  assert.equal(r.report.done[1].title, 'Missed task')
  assert.equal(r.report.done[1].outcome, 'done')
  assert.equal(r.report.done[1].completedAt, '2026-10-09T17:00')

  // json shape stable
  const j = await run(store, { op: 'review', args: { date: '2026-10-09' } }, makeCtx('2026-10-10T08:00'))
  assert.equal(j.type, 'review')
})

test('search spans live items, series templates, and snapshots', async () => {
  const store = new InMemoryStore()
  await addItem(store, 'Draft garden plan', { notes: 'measure the north bed', tags: ['yard'] })
  await addItem(store, 'Weekly garden watering', { rrule: 'FREQ=WEEKLY', start: '2026-10-05T08:00' })
  const t = await addItem(store, 'Garden cleanup')
  await run(store, { op: 'done', args: { ref: t.uid } }, makeCtx('2026-10-09T10:00'))

  const r = await run(store, { op: 'search', args: { query: 'garden' } })
  if (r.type !== 'search') throw new Error('bad type')
  // 'Draft garden plan' (live) + 'Garden cleanup' (done, live record kept) + series + snapshot
  assert.deepEqual(r.hits.map((h) => h.source).sort(), ['item', 'item', 'series', 'snapshot'])
  const snap = r.hits.find((h) => h.source === 'snapshot')
  assert.equal(snap?.date, '2026-10-09')

  // AND semantics
  // AND semantics across fields: 'garden' in title, 'north' in notes
  const narrow = await run(store, { op: 'search', args: { query: 'garden north' } })
  if (narrow.type !== 'search') throw new Error('bad type')
  assert.equal(narrow.hits.length, 1)
  assert.equal(narrow.hits[0].title, 'Draft garden plan')

  // tags are searchable
  const byTag = await run(store, { op: 'search', args: { query: 'yard' } })
  if (byTag.type !== 'search') throw new Error('bad type')
  assert.equal(byTag.hits.length, 1)

  // the done item's live record AND its snapshot both surface
  const done = await run(store, { op: 'search', args: { query: 'cleanup' } })
  if (done.type !== 'search') throw new Error('bad type')
  assert.deepEqual(done.hits.map((h) => h.source).sort(), ['item', 'snapshot'])
  assert.equal(done.hits.find((h) => h.source === 'snapshot')?.date, '2026-10-09')
})

test('tags scan counts tags across live items and templates (§10.34)', async () => {
  const store = new InMemoryStore()
  const ctx = makeCtx('2026-10-21T09:00')
  await run(store, { op: 'add', args: { title: 'Milk', tags: ['errand', 'buy'] } }, ctx)
  await run(store, { op: 'add', args: { title: 'Keys', tags: ['errand'] } }, ctx)
  // a series template's tags count too — occurrences inherit them
  await run(store, { op: 'add', args: { title: 'Bin day', tags: ['errand'], rrule: 'FREQ=WEEKLY;BYDAY=MO' } }, ctx)

  const r = await run(store, { op: 'tags', args: {} }, ctx)
  if (r.type !== 'tags') throw new Error('bad type')
  assert.deepEqual(r.counts, { errand: 3, buy: 1 })
})
