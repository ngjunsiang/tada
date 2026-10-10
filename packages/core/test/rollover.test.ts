import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { addItem, makeCtx, run } from './util.js'

test('undone task from yesterday auto-floats with a recovery marker', async () => {
  const store = new InMemoryStore()
  // created "yesterday", scheduled yesterday 14:00, never done
  const r = await run(
    store,
    { op: 'add', args: { title: 'Missed task', start: '2026-10-09T14:00' } },
    makeCtx('2026-10-09T08:00'),
  )
  if (r.type !== 'item') throw new Error('bad type')
  const uid = r.item.uid

  // first activity next day: any command sweeps
  const list = await run(store, { op: 'list', args: {} }, makeCtx('2026-10-10T08:00'))
  if (list.type !== 'today') throw new Error('bad type')
  const floated = list.floating.find((i) => i.uid === uid)
  assert.ok(floated, 'task should be back in the frame')
  assert.equal(floated.start, undefined)
  assert.deepEqual(floated.recoveries, [{ date: '2026-10-09', scheduledStart: '2026-10-09T14:00' }])

  // idempotent: second run must not append another recovery
  await run(store, { op: 'list', args: {} }, makeCtx('2026-10-10T09:00'))
  const shown = await run(store, { op: 'show', args: { ref: uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.item.recoveries.length, 1)
})

test('missed events stay on their past day, untouched', async () => {
  const store = new InMemoryStore()
  const r = await run(
    store,
    { op: 'add', args: { title: 'Party', kind: 'event', start: '2026-10-09T19:00' } },
    makeCtx('2026-10-09T08:00'),
  )
  if (r.type !== 'item') throw new Error('bad type')

  await run(store, { op: 'list', args: {} }, makeCtx('2026-10-10T08:00'))
  const day = await run(store, { op: 'list', args: { day: '2026-10-09' } }, makeCtx('2026-10-10T08:00'))
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.scheduled.length, 1)
  assert.equal(day.day.scheduled[0].start, '2026-10-09T19:00')
  assert.equal(day.day.scheduled[0].status, 'confirmed')
})

test('done tasks and today-future tasks are never swept', async () => {
  const store = new InMemoryStore()
  const doneYesterday = await run(
    store,
    { op: 'add', args: { title: 'Done yesterday', start: '2026-10-09T09:00' } },
    makeCtx('2026-10-09T08:00'),
  )
  if (doneYesterday.type !== 'item') throw new Error('bad type')
  await run(store, { op: 'done', args: { ref: doneYesterday.item.uid } }, makeCtx('2026-10-09T10:00'))

  const laterToday = await run(
    store,
    { op: 'add', args: { title: 'Later today', start: '2026-10-10T23:00' } },
    makeCtx('2026-10-10T08:00'),
  )
  if (laterToday.type !== 'item') throw new Error('bad type')

  const list = await run(store, { op: 'list', args: {} }, makeCtx('2026-10-10T12:00'))
  if (list.type !== 'today') throw new Error('bad type')
  assert.equal(list.floating.length, 0)

  // yesterday's day view: the done task keeps its start (timeline block) plus its snapshot
  const yesterday = await run(store, { op: 'list', args: { day: '2026-10-09' } })
  if (yesterday.type !== 'day') throw new Error('bad type')
  assert.equal(yesterday.day.scheduled.length, 1)
  assert.equal(yesterday.day.done.length, 1)

  const day = await run(store, { op: 'list', args: { day: '2026-10-10' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.scheduled.length, 1) // later today only
  assert.equal(day.day.done.length, 0)
})
