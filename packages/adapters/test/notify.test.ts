import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { InMemoryStore, newUid, type Item } from '@tada/core'
import {
  dueReminders,
  ensureVapid,
  listSubscriptions,
  subscribe,
  sweepReminders,
  unsubscribe,
  type PushSubscriptionLike,
} from '../src/notify.js'

const NOW = '2026-10-14T10:00'

function fakeItem(overrides: Partial<Item> = {}): Item {
  return {
    uid: newUid(),
    kind: 'task',
    title: 'Test item',
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    createdAt: '2026-10-10T09:00',
    updatedAt: '2026-10-10T09:00',
    ...overrides,
  }
}

function fakeSub(endpoint = 'https://push.example/abc'): PushSubscriptionLike {
  return { endpoint, keys: { p256dh: 'k', auth: 'a' } }
}

async function tmpRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'tada-notify-test-'))
}

test('dueReminders: window, done/cancelled exclusion', async () => {
  const store = new InMemoryStore()
  await store.putItem(fakeItem({ title: 'Due', start: '2026-10-14T09:50', notify: true }))
  await store.putItem(fakeItem({ title: 'Too early', start: '2026-10-14T11:00', notify: true }))
  await store.putItem(fakeItem({ title: 'Too late', start: '2026-10-14T08:00', notify: true }))
  await store.putItem(fakeItem({ title: 'Done', start: '2026-10-14T09:55', notify: true, completedAt: '2026-10-14T09:56' }))
  await store.putItem(fakeItem({ title: 'Cancelled', start: '2026-10-14T09:55', notify: true, status: 'cancelled' }))
  await store.putItem(fakeItem({ title: 'No flag', start: '2026-10-14T09:55' }))

  const due = await dueReminders(store, NOW)
  assert.deepEqual(due.map((d) => d.payload.body), ['Due — 09:50'])
})

test('dueReminders: notify series fire virtually unless that start is materialized', async () => {
  const store = new InMemoryStore()
  const template = fakeItem({
    title: 'Series',
    start: '2026-10-07T09:00',
    recurrenceRule: 'FREQ=DAILY',
    notify: true,
  })
  await store.putTemplate(template)

  // today's 09:00 occurrence is due at 09:10 (inside the 15-minute grace window)
  let due = await dueReminders(store, '2026-10-14T09:10')
  assert.deepEqual(due.map((d) => d.key), [`series|${template.uid}|2026-10-14T09:00`])

  // a materialized occurrence suppresses the virtual one — the item sweep covers it
  const occ = fakeItem({
    title: 'Materialized',
    start: '2026-10-14T09:00',
    notify: true,
    recurrenceOf: template.uid,
  })
  await store.putItem(occ)
  due = await dueReminders(store, '2026-10-14T09:10')
  assert.deepEqual(due.map((d) => d.key), [`${occ.uid}|2026-10-14T09:00`])

  // done materialized occurrence → covered by neither sweep → silence
  await store.putItem({ ...occ, completedAt: '2026-10-14T08:58' })
  due = await dueReminders(store, '2026-10-14T09:10')
  assert.deepEqual(due, [])
})

test('sweepReminders fires once per slot across restarts and drops dead subscriptions', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  await store.putItem(fakeItem({ title: 'Due', start: '2026-10-14T09:50', notify: true }))
  await subscribe(root, fakeSub('https://push.example/live'))
  await subscribe(root, fakeSub('https://push.example/gone'))

  const sent: string[] = []
  const r1 = await sweepReminders(store, {
    root,
    now: NOW,
    send: async (sub, payload) => {
      if (sub.endpoint.includes('gone')) {
        throw Object.assign(new Error('gone'), { statusCode: 410 })
      }
      sent.push(`${sub.endpoint}:${payload.body}`)
    },
  })
  assert.equal(r1.fired, 1)
  assert.equal(r1.droppedSubscriptions, 1)
  assert.deepEqual(sent, ['https://push.example/live:Due — 09:50'])
  assert.deepEqual((await listSubscriptions(root)).map((s) => s.endpoint), ['https://push.example/live'])

  // second pass: state.json marks the slot fired — nothing re-sends
  const r2 = await sweepReminders(store, { root, now: NOW, send: async () => sent.push('again') })
  assert.equal(r2.fired, 0)
  assert.deepEqual(sent, ['https://push.example/live:Due — 09:50'])
})

test('subscribe validates and unsubscribes idempotently', async () => {
  const root = await tmpRoot()
  await assert.rejects(() => subscribe(root, { endpoint: 'https://x', keys: {} as never }))
  await subscribe(root, fakeSub())
  await subscribe(root, fakeSub()) // upsert by endpoint, no duplicate
  assert.equal((await listSubscriptions(root)).length, 1)
  assert.equal(await unsubscribe(root, 'https://push.example/abc'), true)
  assert.equal(await unsubscribe(root, 'https://push.example/abc'), false)
})

test('ensureVapid generates once and is stable', async () => {
  const root = await tmpRoot()
  const a = await ensureVapid(root)
  const b = await ensureVapid(root)
  assert.equal(a.publicKey, b.publicKey)
  assert.equal(a.privateKey, b.privateKey)
})
