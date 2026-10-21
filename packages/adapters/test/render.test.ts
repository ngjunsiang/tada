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
