import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore, dispatch, type Ctx } from '@tada/core'
import { renderResult } from '../src/render.js'

const ZONE = 'Asia/Singapore'
const ctx: Ctx = { zone: ZONE, now: '2026-10-10T21:30' }

async function add(store: InMemoryStore, title: string, args: Record<string, unknown> = {}) {
  const r = await dispatch(store, { op: 'add', args: { title, ...args } } as never, ctx)
  if (r.type !== 'item') throw new Error(`expected item, got ${r.type}`)
  return r.item
}

test('day render: deferred items get their own "surfaces this day" section (§10.33)', async () => {
  const store = new InMemoryStore()
  const d = await add(store, 'Surfaces later', { defer: '2026-10-11' })
  await add(store, 'Timed thing', { start: '2026-10-11T09:00' })

  const day = await dispatch(store, { op: 'list', args: { day: '2026-10-11' } } as never, ctx)
  if (day.type !== 'day') throw new Error('bad type')
  const text = renderResult(day)
  assert.match(text, /deferred — surfaces this day \(1\)/)
  assert.match(text, new RegExp(d.uid.slice(0, 8)))
  // deferred section comes after the scheduled one
  assert.ok(text.indexOf('scheduled (1)') < text.indexOf('deferred — surfaces this day'))
})

test('today render: no deferred section — the frame section already holds them', async () => {
  const store = new InMemoryStore()
  const d = await add(store, 'Afloat on the day itself', { defer: '2026-10-10' })

  const today = await dispatch(store, { op: 'list', args: {} } as never, ctx)
  if (today.type !== 'today') throw new Error('bad type')
  const text = renderResult(today)
  assert.match(text, /floating frame \(1\)/)
  assert.match(text, new RegExp(d.uid.slice(0, 8)))
  assert.doesNotMatch(text, /deferred — surfaces this day/)
  // exactly once: the frame listing, not doubled by a day section
  assert.equal(text.split(d.uid.slice(0, 8)).length - 1, 1)
})

test('day render: cancelled entries read as decisions, not dones (§10.57)', async () => {
  const store = new InMemoryStore()
  const t = await add(store, 'Cancel me', { notes: 'no longer needed' })
  const c = await dispatch(store, { op: 'cancel', args: { ref: t.uid } } as never, ctx)
  // cancel reports where its entry landed, like done does
  if (c.type !== 'item') throw new Error('bad type')
  assert.equal(c.snapshotDate, '2026-10-10')
  assert.match(renderResult(c), /→ snapshot 2026-10-10/)

  const day = await dispatch(store, { op: 'list', args: { day: '2026-10-10' } } as never, ctx)
  if (day.type !== 'day') throw new Error('bad type')
  const text = renderResult(day)
  assert.match(text, /done \(1\)/)
  assert.match(text, /✗ Cancel me/)
  assert.match(text, /cancelled 2026-10-10 21:30/)
  assert.doesNotMatch(text, /done 2026-10-10 21:30/)
})

test('show render: a template lists its occurrence history in start order (§10.62)', async () => {
  const store = new InMemoryStore()
  const series = await add(store, 'Water plants', { rrule: 'FREQ=DAILY;INTERVAL=2', start: '2026-10-01T09:00' })
  // checked out of order; the lines must still read oldest-first
  await dispatch(store, { op: 'done', args: { ref: `${series.uid}@2026-10-03T09:00` } } as never, ctx)
  await dispatch(store, { op: 'done', args: { ref: `${series.uid}@2026-10-01T09:00` } } as never, ctx)

  const r = await dispatch(store, { op: 'show', args: { ref: series.uid } } as never, ctx)
  if (r.type !== 'item') throw new Error('bad type')
  const text = renderResult(r)
  assert.match(text, /series template/)
  assert.match(text, /↻ 2026-10-01 09:00 ✓ 21:30/)
  assert.match(text, /↻ 2026-10-03 09:00/)
  assert.ok(text.indexOf('2026-10-01 09:00') < text.indexOf('2026-10-03 09:00'))
})

test('show render: a start-less occurrence renders as a bare ↻ line (live-data corner)', async () => {
  const store = new InMemoryStore()
  const series = await add(store, 'Odd series', { rrule: 'FREQ=DAILY', start: '2026-10-01T09:00' })
  const r = await dispatch(store, { op: 'show', args: { ref: series.uid } } as never, ctx)
  if (r.type !== 'item') throw new Error('bad type')
  const text = renderResult({ ...r, occurrences: [{ ...r.item, uid: '01a1bdd2aaaa4aaa8aaa111111111111', recurrenceOf: r.item.uid, start: undefined }] })
  assert.match(text, /^↻  01a1bdd2$/m)
})

test('show render: an occurrence prints its parent series (active, ended, missing) (§10.72)', async () => {
  const store = new InMemoryStore()
  const series = await add(store, 'Yuzu deworming', { rrule: 'FREQ=DAILY;INTERVAL=31', start: '2026-10-01T06:00' })
  const done = await dispatch(store, { op: 'done', args: { ref: `${series.uid}@2026-10-01T06:00` } } as never, ctx)
  if (done.type !== 'done') throw new Error('bad type')

  const active = await dispatch(store, { op: 'show', args: { ref: done.item.uid } } as never, ctx)
  assert.match(renderResult(active), new RegExp(`series: Yuzu deworming  ${series.uid.slice(0, 8)}`))

  await dispatch(store, { op: 'cancel', args: { ref: series.uid } } as never, ctx)
  const ended = await dispatch(store, { op: 'show', args: { ref: done.item.uid } } as never, ctx)
  assert.match(renderResult(ended), new RegExp(`series: Yuzu deworming \\(ended\\)  ${series.uid.slice(0, 8)}`))

  if (active.type !== 'item') throw new Error('bad type')
  assert.match(renderResult({ ...active, series: null }), /series: \(missing series\)/)
})
