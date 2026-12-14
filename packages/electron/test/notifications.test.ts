/**
 * Notification engine tests: 20s sweep fires for a due task AND a due
 * virtual series occurrence; FireMark persistence (no double-fire across
 * restart); click → navigate ref; Done action → done dispatch; retract of
 * finished/rescheduled/deferred items + retry backoff.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { LocalStore } from '@memogarden/appkit'
import { memoryStore, makeItem, makeUid, makeTempRoot, fakeNotificationFactory } from './helpers.js'
import { ElectronNotificationEngine } from '../src/notifications.js'
import { expandOccurrences } from '@tada/core'

const ZONE = 'Asia/Singapore'

async function makeEngine(opts: {
  root: string
  items?: ReturnType<typeof memoryStore>['items']
  templates?: ReturnType<typeof memoryStore>['templates']
  now?: Date
}) {
  const store = memoryStore(opts.items ?? [], opts.templates ?? [])
  const ls = await LocalStore.open({ appSlug: 'tada', rootDir: opts.root })
  const fake = fakeNotificationFactory()
  const navigated: string[] = []
  const dones: string[] = []
  const engine = new ElectronNotificationEngine({
    store,
    localStore: ls,
    zone: ZONE,
    clock: () => opts.now ?? new Date('2026-03-10T06:29:00+08:00'),
    createNotification: (o) => fake.create(o as never),
    onNavigate: (ref) => navigated.push(ref),
    onDoneAction: (ref) => dones.push(ref),
  })
  return { engine, store, localStore: ls, fake, navigated, dones }
}

test('sweep fires for a due task and a due virtual series occurrence; marks persist (no double-fire on restart)', async () => {
  const tmp = await makeTempRoot()
  try {
    const templateUid = makeUid()
    const template = makeItem({
      uid: templateUid,
      title: 'daily stretch',
      recurrenceRule: 'FREQ=DAILY',
      start: '2026-03-10T06:15',
      duration: 'PT30M',
      notify: true,
    })
    const dueTask = makeItem({ title: 'meeting', start: '2026-03-10T06:20', notify: true })
    const { engine, store, localStore, fake } = await makeEngine({
      root: tmp.root,
      items: [dueTask],
      templates: [template],
    })

    const now = new Date('2026-03-10T06:29:00+08:00')
    const outcome = await engine.sweepNow(now)
    assert.equal(outcome.fired, 2, 'due task + due virtual occurrence both fire')

    const firedTags = fake.created.map((n) => n.opts.tag)
    assert.ok(firedTags.includes(`${dueTask.uid}|2026-03-10T06:20`), 'task fireKey')
    assert.ok(
      firedTags.includes(`series|${templateUid}|2026-03-10T06:15`),
      'virtual occurrence fireKey (expandOccurrences parity)',
    )
    assert.ok(fake.created.every((n) => n.opts.actions?.some((a) => a.type === 'button' && a.text === 'Done')))

    // state persisted in app_local/notify/state.json
    const state = await localStore.readAppLocalJson<Record<string, { sentAt: string }>>('notify/state.json')
    assert.equal(Object.keys(state ?? {}).length, 2)
    assert.ok(state?.[`${dueTask.uid}|2026-03-10T06:20`]?.sentAt)

    // RESTART: a fresh engine over the same localStore must NOT double-fire
    const engine2 = new ElectronNotificationEngine({
      store,
      localStore,
      zone: ZONE,
      clock: () => now,
      createNotification: (o) => fake.create(o as never),
    })
    const createdBefore = fake.created.length
    const outcome2 = await engine2.sweepNow(now)
    assert.equal(outcome2.fired, 0, 'no double-fire after restart')
    assert.equal(fake.created.length, createdBefore)
  } finally {
    await tmp.cleanup()
  }
})

test('click emits navigate with the payload ref; Done action invokes onDoneAction', async () => {
  const tmp = await makeTempRoot()
  try {
    const item = makeItem({ title: 'meeting', start: '2026-03-10T06:20', notify: true })
    const { engine, fake, navigated, dones } = await makeEngine({ root: tmp.root, items: [item] })
    await engine.sweepNow(new Date('2026-03-10T06:29:00+08:00'))
    assert.equal(fake.created.length, 1)
    fake.created[0].emit('click')
    assert.deepEqual(navigated, [item.uid], 'click → navigate ref (controller renders /i/<ref>)')
    fake.created[0].emit('action', 0)
    assert.deepEqual(dones, [item.uid], 'Done action → ref')
    // status carries the event ring
    const status = await engine.getStatus()
    assert.ok(status.recentEvents.some((e) => e.kind === 'click' && e.ref === item.uid))
    assert.ok(status.recentEvents.some((e) => e.kind === 'done' && e.ref === item.uid))
    assert.equal(status.enabled, true)
    assert.equal(status.supported, true)
    assert.equal(status.activeCount, 1)
  } finally {
    await tmp.cleanup()
  }
})

test('next sweep retracts finished (done) items: handle closed + retractedAt persisted', async () => {
  const tmp = await makeTempRoot()
  try {
    const item = makeItem({ title: 'meeting', start: '2026-03-10T06:20', notify: true })
    const { engine, store, localStore, fake } = await makeEngine({ root: tmp.root, items: [item] })
    const now = new Date('2026-03-10T06:29:00+08:00')
    await engine.sweepNow(now)
    assert.equal((await engine.getStatus()).activeCount, 1)

    // Item finishes (done) — the item's start removed by the done flow.
    const idx = store.items.findIndex((i) => i.uid === item.uid)
    store.items[idx] = { ...store.items[idx], completedAt: '2026-03-10T06:25' }

    const outcome = await engine.sweepNow(new Date('2026-03-10T06:35:00+08:00'))
    assert.equal(outcome.retracted, 1)
    assert.equal(fake.created[0].closed, true, 'live handle closed')
    assert.equal((await engine.getStatus()).activeCount, 0)
    const state = await localStore.readAppLocalJson<Record<string, { retractedAt?: string }>>('notify/state.json')
    assert.ok(state?.[`${item.uid}|2026-03-10T06:20`]?.retractedAt)
  } finally {
    await tmp.cleanup()
  }
})

test('retraction also covers rescheduled (moved off the fired time) and deferred-out-of-sight items', async () => {
  const tmp = await makeTempRoot()
  try {
    const moved = makeItem({ title: 'moved', start: '2026-03-10T06:20', notify: true })
    const deferred = makeItem({ title: 'deferred', start: '2026-03-10T06:20', notify: true, appearAfter: '2026-03-11' })
    const { engine, store, fake } = await makeEngine({ root: tmp.root, items: [moved, deferred] })
    const now = new Date('2026-03-10T06:29:00+08:00')
    await engine.sweepNow(now)
    assert.equal(fake.created.length, 2)

    // moved: start changed to a later slot (reschedule); deferred: appearAfter pushes it out of sight
    const idx = store.items.findIndex((i) => i.uid === moved.uid)
    store.items[idx] = { ...store.items[idx], start: '2026-03-10T08:00' }

    const outcome = await engine.sweepNow(new Date('2026-03-10T06:40:00+08:00'))
    // The already-deferred item retracts in the FIRST sweep (fire + retract in
    // one pass — legacy parity); the rescheduled one retracts in this pass.
    assert.equal(outcome.retracted, 1, 'rescheduled item retracts once finished')
    assert.equal(fake.created[0].closed && fake.created[1].closed, true, 'both handles end up closed (finished predicate parity)')
  } finally {
    await tmp.cleanup()
  }
})

test('retract-retry: close() failure records attempts and honors doubling backoff', async () => {
  const tmp = await makeTempRoot()
  try {
    const item = makeItem({ title: 'meeting', start: '2026-03-10T06:20', notify: true })
    const { engine, store, localStore, fake } = await makeEngine({ root: tmp.root, items: [item] })
    const now = new Date('2026-03-10T06:29:00+08:00')
    await engine.sweepNow(now)
    const handle = fake.created[0]
    handle.close = () => {
      throw new Error('close failed')
    }

    // item finished → retract attempt fails → retried, not retracted
    const idx = store.items.findIndex((i) => i.uid === item.uid)
    store.items[idx] = { ...store.items[idx], completedAt: '2026-03-10T06:25' }
    const outcome = await engine.sweepNow(new Date('2026-03-10T06:35:00+08:00'))
    assert.equal(outcome.retried, 1)
    assert.equal(outcome.retracted, 0)
    let mark = (await localStore.readAppLocalJson<Record<string, { retractAttempts?: number; retractedAt?: string }>>('notify/state.json'))?.[`${item.uid}|2026-03-10T06:20`]
    assert.equal(mark?.retractAttempts, 1)
    assert.ok(!mark?.retractedAt)

    // backoff: first retry after 5min — a sweep BEFORE the gap does nothing
    const tooSoon = await engine.sweepNow(new Date('2026-03-10T06:36:00+08:00'))
    assert.equal(tooSoon.retried, 0)
    // after 5min: retry lands (attempt 2)
    const later = await engine.sweepNow(new Date('2026-03-10T06:41:00+08:00'))
    assert.equal(later.retried, 1)
    mark = (await localStore.readAppLocalJson<Record<string, { retractAttempts?: number }>>('notify/state.json'))?.[`${item.uid}|2026-03-10T06:20`]
    assert.equal(mark?.retractAttempts, 2)
  } finally {
    await tmp.cleanup()
  }
})

test('disabled engine skips firing but still retracts open handles', async () => {
  const tmp = await makeTempRoot()
  try {
    const item = makeItem({ title: 'meeting', start: '2026-03-10T06:20', notify: true })
    const { engine, store, fake } = await makeEngine({ root: tmp.root, items: [item] })
    const now = new Date('2026-03-10T06:29:00+08:00')
    await engine.sweepNow(now)
    assert.equal(fake.created.length, 1)

    await engine.setEnabled(false)
    const idx = store.items.findIndex((i) => i.uid === item.uid)
    store.items[idx] = { ...store.items[idx], completedAt: '2026-03-10T06:25' }
    const outcome = await engine.sweepNow(new Date('2026-03-10T06:40:00+08:00'))
    assert.equal(outcome.fired, 0, 'disabled → no firing')
    assert.equal(outcome.retracted, 1, 'disabled → retracts still run')
    assert.equal(fake.created[0].closed, true)
  } finally {
    await tmp.cleanup()
  }
})

test('start/stop: interval sweep runs and stops cleanly (unref-safe)', async () => {
  const tmp = await makeTempRoot()
  try {
    const { engine, fake } = await makeEngine({ root: tmp.root, items: [] })
    engine.start(50)
    await new Promise((r) => setTimeout(r, 180))
    engine.stop()
    // an empty store fires nothing, but the loop must have run without error
    const status = await engine.getStatus()
    assert.equal(status.activeCount, 0)
    assert.equal(fake.created.length, 0)
  } finally {
    await tmp.cleanup()
  }
})

test('virtual occurrence bound to template rule: stale series slot retracts (§10.51 parity)', async () => {
  const tmp = await makeTempRoot()
  try {
    const templateUid = makeUid()
    const template = makeItem({
      uid: templateUid,
      recurrenceRule: 'FREQ=DAILY',
      start: '2026-03-10T06:15',
      notify: true,
    })
    const { engine, store, fake } = await makeEngine({ root: tmp.root, templates: [template] })
    const now = new Date('2026-03-10T06:29:00+08:00')
    await engine.sweepNow(now)
    const firedTag = `series|${templateUid}|2026-03-10T06:15`
    assert.ok(fake.created.length === 1 && fake.created[0].opts.tag === firedTag)

    // The sync moves the anchor past the fired start: the fired time no longer
    // generates → the toast is stale.
    const idx = store.templates.findIndex((t) => t.uid === templateUid)
    store.templates[idx] = { ...store.templates[idx], start: '2026-03-12T07:00' }
    const outcome = await engine.sweepNow(new Date('2026-03-10T06:40:00+08:00'))
    assert.equal(outcome.retracted, 1, 'anchor-moved virtual slot retracts')
  } finally {
    await tmp.cleanup()
  }
})

test('expandOccurrences parity sanity: the fired slot is what the shared helper generates', () => {
  const template = makeItem({ recurrenceRule: 'FREQ=DAILY', start: '2026-03-10T06:15' })
  assert.deepEqual(expandOccurrences(template, '2026-03-10', '2026-03-10'), ['2026-03-10T06:15'])
})
