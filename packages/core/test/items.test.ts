import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore } from '../src/testing.js'
import { SnapshotEntrySchema } from '../src/types.js'
import { newUid } from '../src/ids.js'
import { addItem, expectThrows, makeCtx, run, ZONE } from './util.js'

test('snapshot entry: outcome + a single `at` (§10.58 collapse)', () => {
  const base = { uid: newUid(), kind: 'task' as const, title: 'x', tags: [] }
  // outcome defaults to done; `at` is required whatever the outcome
  const done = SnapshotEntrySchema.parse({ ...base, at: '2026-10-10T09:00' })
  assert.equal(done.outcome, 'done')
  const cancelled = SnapshotEntrySchema.parse({ ...base, outcome: 'cancelled', at: '2026-10-10T18:04' })
  assert.equal(cancelled.at, '2026-10-10T18:04')
  // no resolution time → invalid; pre-§10.58 two-timestamp rows fail the same
  // way (unknown keys strip, `at` missing) — hence the §10.58 backfill
  assert.throws(() => SnapshotEntrySchema.parse({ ...base }))
  assert.throws(() => SnapshotEntrySchema.parse({ ...base, completedAt: '2026-10-10T09:00' }))
})

test('add floating task: no start, stacks newest at top of frame', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'First')
  const b = await addItem(store, 'Second')
  const r = await run(store, { op: 'list', args: { floating: true } })
  assert.equal(r.type, 'floating')
  if (r.type !== 'floating') return
  assert.deepEqual(r.items.map((i) => i.uid), [b.uid, a.uid])
  assert.equal(r.items[0].start, undefined)
})

test('focus sorts to top of frame; focus off returns it to stack position', async () => {
  const store = new InMemoryStore()
  await addItem(store, 'A')
  const b = await addItem(store, 'B')
  await run(store, { op: 'focus', args: { ref: b.uid, on: true } })
  let r = await run(store, { op: 'list', args: { floating: true } })
  if (r.type !== 'floating') throw new Error('bad type')
  assert.equal(r.items[0].title, 'B')
  await run(store, { op: 'focus', args: { ref: b.uid } }) // toggle off
  r = await run(store, { op: 'list', args: { floating: true } })
  if (r.type !== 'floating') throw new Error('bad type')
  // no focus pin left: B leads only by recency, newest pushes everything down
  assert.deepEqual(r.items.map((i) => i.title), ['B', 'A'])
  await addItem(store, 'C')
  r = await run(store, { op: 'list', args: { floating: true } })
  if (r.type !== 'floating') throw new Error('bad type')
  assert.deepEqual(r.items.map((i) => i.title), ['C', 'B', 'A'])
})

test('focus applies to floating items only', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Will schedule')
  await run(store, { op: 'schedule', args: { ref: t.uid, when: '2026-10-11T10:00' } })
  await expectThrows(() => run(store, { op: 'focus', args: { ref: t.uid, on: true } }), 'floating')
})

test('schedule gives default duration and leaves the frame; day view shows it', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Scheduled thing')
  const r = await run(store, { op: 'schedule', args: { ref: t.uid.slice(0, 8), when: '2026-10-11T10:00' } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.start, '2026-10-11T10:00')
  assert.equal(r.item.duration, 'PT1H')

  const frame = await run(store, { op: 'list', args: { floating: true } })
  if (frame.type !== 'floating') throw new Error('bad type')
  assert.equal(frame.items.length, 0)

  const day = await run(store, { op: 'list', args: { day: '2026-10-11' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.deepEqual(day.day.scheduled.map((i) => i.uid), [t.uid])
})

test('rescheduling appends a reschedules entry', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Move me')
  await run(store, { op: 'schedule', args: { ref: t.uid, when: '2026-10-11T10:00' } })
  const r = await run(store, { op: 'schedule', args: { ref: t.uid, when: '2026-10-13 09:00' } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.reschedules.length, 1)
  assert.equal(r.item.reschedules[0].from, '2026-10-11T10:00')
  assert.equal(r.item.reschedules[0].to, '2026-10-13T09:00')
})

test('unschedule floats a task back: start cleared, duration kept, no ↩ marker', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Pull back')
  await run(store, { op: 'schedule', args: { ref: t.uid, when: '2026-10-11T10:00', duration: '45m' } })
  const r = await run(store, { op: 'unschedule', args: { ref: t.uid.slice(0, 6) } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.start, undefined)
  assert.equal(r.item.duration, 'PT45M')
  assert.equal(r.item.recoveries.length, 0)

  const frame = await run(store, { op: 'list', args: { floating: true } })
  if (frame.type !== 'floating') throw new Error('bad type')
  assert.deepEqual(frame.items.map((i) => i.uid), [t.uid])

  const day = await run(store, { op: 'list', args: { day: '2026-10-11' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.scheduled.length, 0)
})

test('unschedule is idempotent on floating items and rejects events', async () => {
  const store = new InMemoryStore()
  const f = await addItem(store, 'Already floating')
  const r = await run(store, { op: 'unschedule', args: { ref: f.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.start, undefined)
  const e = await addItem(store, 'Party', { kind: 'event', start: '2026-10-10T14:00' })
  await expectThrows(() => run(store, { op: 'unschedule', args: { ref: e.uid } }), 'event')
})

test('defer hides item from frame until the date', async () => {
  const store = new InMemoryStore()
  await addItem(store, 'Future', { defer: '2026-10-11' })
  const now = await run(store, { op: 'list', args: { floating: true } })
  if (now.type !== 'floating') throw new Error('bad type')
  assert.equal(now.items.length, 0)
  const later = await run(store, { op: 'list', args: { floating: true } }, makeCtx('2026-10-11T09:00'))
  if (later.type !== 'floating') throw new Error('bad type')
  assert.equal(later.items.length, 1)
})

test('deferred items surface on their date in the day view, outside scheduled (§10.33)', async () => {
  const store = new InMemoryStore()
  const d = await addItem(store, 'Surfaces 11th', { defer: '2026-10-11' })
  await addItem(store, 'Other deferred', { defer: '2026-10-12' })

  // on the date: a deferred row; never in the scheduled list (no slot exists)
  const on = await run(store, { op: 'list', args: { day: '2026-10-11' } })
  if (on.type !== 'day') throw new Error('bad type')
  assert.deepEqual(on.day.deferred.map((i) => i.uid), [d.uid])
  assert.equal(on.day.scheduled.length, 0)

  // before it, or on a day belonging to another deferral: absent
  const before = await run(store, { op: 'list', args: { day: '2026-10-10' } })
  if (before.type !== 'day') throw new Error('bad type')
  assert.equal(before.day.deferred.length, 0)
  const other = await run(store, { op: 'list', args: { day: '2026-10-12' } })
  if (other.type !== 'day') throw new Error('bad type')
  assert.equal(other.day.deferred.length, 1)

  // once scheduled onto the surface date it occupies a slot instead
  await run(store, { op: 'schedule', args: { ref: d.uid, when: '2026-10-11T10:00' } })
  const after = await run(store, { op: 'list', args: { day: '2026-10-11' } })
  if (after.type !== 'day') throw new Error('bad type')
  assert.deepEqual(after.day.scheduled.map((i) => i.uid), [d.uid])
  assert.equal(after.day.deferred.length, 0)

  // done and cancelled items never render as deferred rows
  const doneItem = await addItem(store, 'Done before surfacing', { defer: '2026-10-14' })
  await run(store, { op: 'done', args: { ref: doneItem.uid } })
  const cancelled = await addItem(store, 'Cancelled before surfacing', { defer: '2026-10-14' })
  await run(store, { op: 'cancel', args: { ref: cancelled.uid } })
  const day14 = await run(store, { op: 'list', args: { day: '2026-10-14' } })
  if (day14.type !== 'day') throw new Error('bad type')
  assert.equal(day14.day.deferred.length, 0)
})

test('done: writes snapshot entry, leaves frame, freezes item', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Finish PRD', { tags: ['writing'] })
  const r = await run(store, { op: 'done', args: { ref: t.uid.slice(0, 8) } })
  if (r.type !== 'done') throw new Error('bad type')
  assert.equal(r.snapshotDate, '2026-10-10')
  assert.equal(r.alreadyDone, false)

  const frame = await run(store, { op: 'list', args: { floating: true } })
  if (frame.type !== 'floating') throw new Error('bad type')
  assert.equal(frame.items.length, 0)

  const day = await run(store, { op: 'list', args: { day: '2026-10-10' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.done.length, 1)
  assert.equal(day.day.done[0].title, 'Finish PRD')

  // frozen: no further edits
  await expectThrows(() => run(store, { op: 'schedule', args: { ref: t.uid, when: '2026-10-11' } }), 'frozen')
  await expectThrows(() => run(store, { op: 'cancel', args: { ref: t.uid } }), 'frozen')
  // idempotent second done
  const again = await run(store, { op: 'done', args: { ref: t.uid } })
  if (again.type !== 'done') throw new Error('bad type')
  assert.equal(again.alreadyDone, true)
})

test('done on an event is rejected', async () => {
  const store = new InMemoryStore()
  const e = await addItem(store, 'Party', { kind: 'event' })
  await expectThrows(() => run(store, { op: 'done', args: { ref: e.uid } }), 'event')
})

test('cancel writes a snapshot entry carrying the decision notes (§10.57)', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Deep clean garage', {
    notes: 'too hot this week — redo in December',
    tags: ['home'],
  })
  const r = await run(store, { op: 'cancel', args: { ref: t.uid.slice(0, 8) } }, makeCtx('2026-10-10T18:04'))
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.snapshotDate, '2026-10-10')

  const day = await run(store, { op: 'list', args: { day: '2026-10-10' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.done.length, 1)
  assert.equal(day.day.done[0].title, 'Deep clean garage')
  assert.equal(day.day.done[0].outcome, 'cancelled')
  assert.equal(day.day.done[0].at, '2026-10-10T18:04')
  assert.ok(!('completedAt' in day.day.done[0]) && !('cancelledAt' in day.day.done[0]))
  assert.equal(day.day.done[0].notes, 'too hot this week — redo in December')
  assert.deepEqual(day.day.done[0].tags, ['home'])

  // frozen: one resolved item contributes exactly one entry
  await expectThrows(() => run(store, { op: 'cancel', args: { ref: t.uid } }), 'frozen')
})

test('ending a series writes no snapshot entry (§10.57: templates are not occurrences)', async () => {
  const store = new InMemoryStore()
  const tpl = await addItem(store, 'Water plants', { rrule: 'FREQ=WEEKLY', start: '2026-10-05T08:00' })
  await run(store, { op: 'cancel', args: { ref: tpl.uid } })
  const day = await run(store, { op: 'list', args: { day: '2026-10-10' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.done.length, 0)
})

test('cancel keeps item in day history and freezes it', async () => {
  const store = new InMemoryStore()
  const e = await addItem(store, 'Dentist', { kind: 'event', start: '2026-10-10T14:00' })
  await run(store, { op: 'cancel', args: { ref: e.uid.slice(0, 8) } })
  const day = await run(store, { op: 'list', args: { day: '2026-10-10' } })
  if (day.type !== 'day') throw new Error('bad type')
  assert.equal(day.day.scheduled.length, 1)
  assert.equal(day.day.scheduled[0].status, 'cancelled')
  await expectThrows(() => run(store, { op: 'schedule', args: { ref: e.uid, when: '2026-10-11' } }), 'frozen')
})

test('tags add/remove are idempotent', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Tagged', { tags: ['a'] })
  const added = await run(store, { op: 'tag', args: { ref: t.uid, action: 'add', tag: 'b' } })
  if (added.type !== 'item') throw new Error('bad type')
  assert.deepEqual(added.item.tags, ['a', 'b'])
  const again = await run(store, { op: 'tag', args: { ref: t.uid, action: 'add', tag: 'b' } })
  if (again.type !== 'item') throw new Error('bad type')
  assert.deepEqual(again.item.tags, ['a', 'b'])
  await run(store, { op: 'tag', args: { ref: t.uid, action: 'remove', tag: 'a' } })
  const shown = await run(store, { op: 'show', args: { ref: t.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.deepEqual(shown.item.tags, ['b'])
})

test('tag filter (--tag) requires all given tags', async () => {
  const store = new InMemoryStore()
  await addItem(store, 'Has both', { tags: ['a', 'b'] })
  await addItem(store, 'Has one', { tags: ['a'] })
  const r = await run(store, { op: 'list', args: { floating: true, tags: ['a', 'b'] } })
  if (r.type !== 'floating') throw new Error('bad type')
  assert.deepEqual(r.items.map((i) => i.title), ['Has both'])
})

test('tags on ticktick-imported items are frozen (sync re-stamps them)', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Imported', { tags: ['from ticktick'] })
  await store.putItem({ ...t, source: 'ticktick' })
  await expectThrows(() => run(store, { op: 'tag', args: { ref: t.uid, action: 'remove', tag: 'from ticktick' } }), 'TickTick')
  await expectThrows(() => run(store, { op: 'tag', args: { ref: t.uid, action: 'add', tag: 'local' } }), 'TickTick')
})

test('link builds bidirectional refs among all listed items', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'A')
  const b = await addItem(store, 'B')
  const c = await addItem(store, 'C')
  await run(store, { op: 'link', args: { refs: [a.uid, b.uid, c.uid] } })
  for (const item of [a, b, c]) {
    const shown = await run(store, { op: 'show', args: { ref: item.uid } })
    if (shown.type !== 'item') throw new Error('bad type')
    assert.equal(shown.item.refs.length, 2)
    const peerUids = shown.item.refs.map((r) => r.uid).sort()
    assert.deepEqual(peerUids, [a.uid, b.uid, c.uid].filter((u) => u !== item.uid).sort())
    assert.equal(shown.item.refs[0].rel, 'relates-to')
  }
  // double link does not duplicate
  await run(store, { op: 'link', args: { refs: [a.uid, b.uid] } })
  const shown = await run(store, { op: 'show', args: { ref: a.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.item.refs.length, 2)
})

test('add with --start schedules immediately; events default kind task', async () => {
  const store = new InMemoryStore()
  const e = await addItem(store, 'Standup', { kind: 'event', start: '2026-10-10T09:30', tags: ['work'] })
  assert.equal(e.start, '2026-10-10T09:30')
  assert.equal(e.timeZone, ZONE)
  assert.equal(e.duration, 'PT1H')
})

test('show resolves prefixes and rejects ambiguity', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Solo')
  const shown = await run(store, { op: 'show', args: { ref: t.uid.slice(0, 6) } })
  assert.equal(shown.type, 'item')
  await expectThrows(() => run(store, { op: 'show', args: { ref: 'zzzz' } }), 'no item matches')
})

test('series template is not editable via mutation commands', async () => {
  const store = new InMemoryStore()
  const s = await addItem(store, 'Weekly', { rrule: 'FREQ=WEEKLY;BYDAY=MO', start: '2026-10-05T09:00' })
  await expectThrows(() => run(store, { op: 'defer', args: { ref: s.uid.slice(0, 8), date: '2026-10-11' } }), 'series template')
})

test('add --notify sets the flag; notify op toggles it on scheduled items', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'Ping me', { start: '2026-10-11T09:00', notify: true })
  assert.equal(a.notify, true)

  // toggle off, then back on
  let r = await run(store, { op: 'notify', args: { ref: a.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.notify, undefined)
  r = await run(store, { op: 'notify', args: { ref: a.uid } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.notify, true)
  // explicit --off wins
  r = await run(store, { op: 'notify', args: { ref: a.uid, off: true } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.notify, undefined)
})

test('notify applies to scheduled items only', async () => {
  const store = new InMemoryStore()
  const a = await addItem(store, 'Floating thing')
  await expectThrows(() => run(store, { op: 'notify', args: { ref: a.uid } }), 'scheduled items only')
})

test('edit rewrites title/notes on tada-created items; empty notes clears', async () => {
  const store = new InMemoryStore()
  const t = await addItem(store, 'Typo Titlle', { notes: 'original note' })
  const r = await run(store, { op: 'edit', args: { ref: t.uid.slice(0, 8), title: 'Typo Title', notes: '' } })
  if (r.type !== 'item') throw new Error('bad type')
  assert.equal(r.item.title, 'Typo Title')
  assert.equal(r.item.notes, undefined)

  const shown = await run(store, { op: 'show', args: { ref: t.uid } })
  if (shown.type !== 'item') throw new Error('bad type')
  assert.equal(shown.item.title, 'Typo Title')
  assert.equal(shown.item.notes, undefined)
})

test('edit is tada-mastered for ticktick-origin items (freeze lifted 2026-12-17); done/cancelled stay frozen; empty edit rejected', async () => {
  const store = new InMemoryStore()
  const tt = await addItem(store, 'Imported')
  await store.putItem({ ...tt, source: 'ticktick' })
  // the freeze lift: provenance is metadata, not a gate — the edit lands
  const edited = await run(store, { op: 'edit', args: { ref: tt.uid, title: 'X' } })
  if (edited.type !== 'item') throw new Error('bad type')
  assert.equal(edited.item.title, 'X')
  assert.equal(edited.item.source, 'ticktick') // provenance kept

  const d = await addItem(store, 'Done thing')
  await run(store, { op: 'done', args: { ref: d.uid } })
  await expectThrows(() => run(store, { op: 'edit', args: { ref: d.uid, title: 'X' } }), 'frozen')

  const c = await addItem(store, 'Cancelled thing')
  await run(store, { op: 'cancel', args: { ref: c.uid } })
  await expectThrows(() => run(store, { op: 'edit', args: { ref: c.uid, title: 'X' } }), 'frozen')

  const ok = await addItem(store, 'Editable thing')
  await expectThrows(() => run(store, { op: 'edit', args: { ref: ok.uid } }), 'nothing to edit')
  await expectThrows(() => run(store, { op: 'edit', args: { ref: ok.uid, title: '  ' } }), 'must not be empty')
})
