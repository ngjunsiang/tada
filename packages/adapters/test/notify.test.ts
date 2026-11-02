import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { InMemoryStore, newUid, type Item } from '@tada/core'
import {
  dueReminders,
  ensureVapid,
  heartbeat,
  listSubscriptions,
  staleTrayTags,
  subscribe,
  sweepReminders,
  unsubscribe,
  type PushPayload,
  type PushSubscriptionLike,
  type SendOptions,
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
  // the ref is what the SW's Done action replays against /cmd
  assert.equal(due[0].payload.ref, due[0].payload.uid)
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
  // a series slot's ref must use done's "<uid>@<start>" form — the payload uid
  // alone is the template, which done rejects
  assert.equal(due[0].payload.ref, `${template.uid}@2026-10-14T09:00`)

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
  assert.equal(due[0].payload.ref, occ.uid)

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

test('sweepRetract: a done-after-fire retract retries on backoff inside a 24h window, then stops', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const item = fakeItem({ title: 'Due', start: '2026-10-14T09:50', notify: true })
  await store.putItem(item)
  await subscribe(root, fakeSub())

  const sent: { payload: PushPayload; opts?: SendOptions }[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload, opts?: SendOptions) => {
    sent.push({ payload, opts })
  }

  const r1 = await sweepReminders(store, { root, now: NOW, send: record })
  assert.equal(r1.fired, 1)

  await store.putItem({ ...item, completedAt: '2026-10-14T10:05' })
  const r2 = await sweepReminders(store, { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r2.fired, 0)
  assert.equal(r2.retracted, 1)
  assert.deepEqual(sent[1], {
    payload: { type: 'retract', tags: [`${item.uid}|2026-10-14T09:50`] },
    // fresh retracts are worth a device wake and die of age before the next retry
    opts: { TTL: 3600, urgency: 'high' },
  })
  assert.equal(sent[0].opts, undefined) // reminders carry no pinned transport options

  // the first retry is due 5 minutes after the first attempt
  const r3 = await sweepReminders(store, { root, now: '2026-10-14T10:22', send: record })
  assert.equal(r3.retracted, 0)
  const r4 = await sweepReminders(store, { root, now: '2026-10-14T10:25', send: record })
  assert.equal(r4.retracted, 1)

  // the gap doubles with each attempt: 10 minutes after the second try, not yet
  const r5 = await sweepReminders(store, { root, now: '2026-10-14T10:30', send: record })
  assert.equal(r5.retracted, 0)
  const r6 = await sweepReminders(store, { root, now: '2026-10-14T10:35', send: record })
  assert.equal(r6.retracted, 1)

  // deep into the window it still retries — the stranded device keeps getting chances
  const r7 = await sweepReminders(store, { root, now: '2026-10-15T09:00', send: record })
  assert.equal(r7.retracted, 1)

  // past the window (10:20 + 24h) the mark goes quiet for good
  const r8 = await sweepReminders(store, { root, now: '2026-10-15T10:30', send: record })
  assert.equal(r8.retracted, 0)
  const r9 = await sweepReminders(store, { root, now: '2026-10-15T12:00', send: record })
  assert.equal(r9.retracted, 0)
})

test('staleTrayTags: finished and unknown tags are stale, live slots stay put', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const open = fakeItem({ title: 'Open', start: '2026-10-14T09:50', notify: true })
  const done = fakeItem({
    title: 'Done',
    start: '2026-10-14T09:50',
    notify: true,
    completedAt: '2026-10-14T09:55',
  })
  await store.putItem(open)
  await store.putItem(done)
  await subscribe(root, fakeSub())
  await sweepReminders(store, { root, now: NOW, send: async () => {} }) // stamps both slots fired

  const stale = await staleTrayTags(root, store, NOW, [
    `${open.uid}|2026-10-14T09:50`,
    `${done.uid}|2026-10-14T09:50`,
    'series|never-fired|2026-10-14T09:00', // no mark → the server cannot vouch for it
    42,
    '',
  ])
  assert.deepEqual(stale.sort(), [
    `${done.uid}|2026-10-14T09:50`,
    'series|never-fired|2026-10-14T09:00',
  ].sort())
})

test('staleTrayTags: a done series occurrence resolves stale via its template slot', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const template = fakeItem({
    title: 'Chores',
    start: '2026-10-07T09:00',
    recurrenceRule: 'FREQ=DAILY',
    notify: true,
  })
  await store.putTemplate(template)
  await subscribe(root, fakeSub())
  await sweepReminders(store, { root, now: '2026-10-14T09:10', send: async () => {} }) // fires the virtual slot
  const key = `series|${template.uid}|2026-10-14T09:00`
  assert.deepEqual(await staleTrayTags(root, store, '2026-10-14T09:10', [key]), [])

  await store.putItem(
    fakeItem({
      title: 'Chores',
      start: '2026-10-14T09:00',
      recurrenceOf: template.uid,
      completedAt: '2026-10-14T09:30',
    }),
  )
  assert.deepEqual(await staleTrayTags(root, store, '2026-10-14T09:40', [key]), [key])
})

test('staleTrayTags: a virtual occurrence the series no longer generates is stale (§10.51)', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const template = fakeItem({
    title: 'Attendance',
    start: '2026-10-07T09:00',
    recurrenceRule: 'FREQ=DAILY',
    notify: true,
  })
  await store.putTemplate(template)
  await subscribe(root, fakeSub())
  await sweepReminders(store, { root, now: '2026-10-14T09:10', send: async () => {} }) // fires the virtual slot
  const key = `series|${template.uid}|2026-10-14T09:00`
  assert.deepEqual(await staleTrayTags(root, store, '2026-10-14T09:10', [key]), [])

  // the TickTick sync moves the series anchor past the fired time (2026-11-02
  // Check attendance jumped a week 20 minutes after firing): nothing was ever
  // materialized, so the expansion is the only witness — the tray may close it
  await store.putTemplate({ ...template, start: '2026-10-21T09:00', updatedAt: '2026-10-14T09:27' })
  assert.deepEqual(await staleTrayTags(root, store, '2026-10-14T09:40', [key]), [key])
})

test('sweepRetract: an anchor move that un-generates a fired virtual slot retracts it (§10.51)', async () => {
  const root = await tmpRoot()
  await subscribe(root, fakeSub())
  const sent: PushPayload[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload) => {
    sent.push(payload)
  }

  const store = new InMemoryStore()
  const template = fakeItem({
    title: 'Attendance',
    start: '2026-10-07T09:00',
    recurrenceRule: 'FREQ=DAILY',
    notify: true,
  })
  await store.putTemplate(template)
  const key = `series|${template.uid}|2026-10-14T09:00`
  await sweepReminders(store, { root, now: '2026-10-14T09:10', send: record })

  // a benign anchor shift that still generates the fired start keeps the toast
  await store.putTemplate({ ...template, start: '2026-10-06T09:00', updatedAt: '2026-10-14T09:27' })
  const r2 = await sweepReminders(store, { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r2.retracted, 0)

  // jumping the anchor past the fired time strands the slot — the sweep retracts
  await store.putTemplate({ ...template, start: '2026-10-21T09:00', updatedAt: '2026-10-14T09:27' })
  const r3 = await sweepReminders(store, { root, now: '2026-10-14T10:40', send: record })
  assert.equal(r3.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [key] })
})

test('sweepRetract: deletions and series slots resolve to tags, open items stay quiet', async () => {
  const root = await tmpRoot()
  await subscribe(root, fakeSub())
  const sent: PushPayload[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload) => {
    sent.push(payload)
  }

  // the item file vanished (the TickTick sync removes deleted open tasks)
  const store1 = new InMemoryStore()
  const item = fakeItem({ title: 'Temp', start: '2026-10-14T09:50', notify: true })
  await store1.putItem(item)
  await sweepReminders(store1, { root, now: NOW, send: record })
  const r2 = await sweepReminders(new InMemoryStore(), { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r2.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [`${item.uid}|2026-10-14T09:50`] })

  // the series template was deleted after its virtual occurrence fired
  const store3 = new InMemoryStore()
  const template = fakeItem({
    title: 'Series',
    start: '2026-10-07T09:00',
    recurrenceRule: 'FREQ=DAILY',
    notify: true,
  })
  await store3.putTemplate(template)
  await sweepReminders(store3, { root, now: '2026-10-14T09:10', send: record })
  const r4 = await sweepReminders(new InMemoryStore(), { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r4.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [`series|${template.uid}|2026-10-14T09:00`] })

  // occurrence materialized + done while the template lives — resolved via the occurrence
  const store5 = new InMemoryStore()
  const templateB = fakeItem({
    title: 'Chores',
    start: '2026-10-07T09:00',
    recurrenceRule: 'FREQ=DAILY',
    notify: true,
  })
  await store5.putTemplate(templateB)
  await sweepReminders(store5, { root, now: '2026-10-14T09:10', send: record })
  await store5.putItem(
    fakeItem({
      title: 'Chores',
      start: '2026-10-14T09:00',
      notify: true,
      recurrenceOf: templateB.uid,
      completedAt: '2026-10-14T09:30',
    }),
  )
  const r6 = await sweepReminders(store5, { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r6.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [`series|${templateB.uid}|2026-10-14T09:00`] })

  // same store, one pass later — past every retry window: everything settled
  const r7 = await sweepReminders(store5, { root, now: '2026-10-15T10:40', send: record })
  assert.equal(r7.fired, 0)
  assert.equal(r7.retracted, 0)
})

test('sweepRetract: legacy plain-string state marks normalize — no re-fire, retract still resolves', async () => {
  const root = await tmpRoot()
  const store = new InMemoryStore()
  const item = fakeItem({
    title: 'Done',
    start: '2026-10-14T09:50',
    notify: true,
    completedAt: '2026-10-14T09:55',
  })
  await store.putItem(item)
  const key = `${item.uid}|2026-10-14T09:50`
  await fs.mkdir(path.join(root, 'notify'), { recursive: true })
  await fs.writeFile(
    path.join(root, 'notify', 'state.json'),
    `${JSON.stringify({ [key]: '2026-10-14T09:50' }, null, 2)}\n`,
  )
  await subscribe(root, fakeSub())

  const sent: PushPayload[] = []
  const r = await sweepReminders(store, {
    root,
    now: '2026-10-14T10:10',
    send: async (_sub, payload) => {
      sent.push(payload)
    },
  })
  assert.equal(r.fired, 0) // the legacy mark still suppresses re-firing
  assert.equal(r.retracted, 1) // and the done item still retracts
  assert.deepEqual(sent, [{ type: 'retract', tags: [key] }])
})

test('sweepRetract: a rescheduled item pulls the old slot back and re-arms at the new time', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const item = fakeItem({ title: 'Moved', start: '2026-10-14T09:50', notify: true })
  await store.putItem(item)
  await subscribe(root, fakeSub())
  const sent: PushPayload[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload) => {
    sent.push(payload)
  }

  await sweepReminders(store, { root, now: NOW, send: record })
  await store.putItem({ ...item, start: '2026-10-15T09:00', updatedAt: '2026-10-14T10:05' })
  const r2 = await sweepReminders(store, { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r2.fired, 0) // the new slot is tomorrow — not due yet
  assert.equal(r2.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [`${item.uid}|2026-10-14T09:50`] })

  // the reminder is not lost: it fires fresh at the new time (new slot key).
  // The old slot's retract is still inside its retry window, so this same pass
  // also re-sends it — firing runs before retracting, the reminder lands first.
  const r3 = await sweepReminders(store, { root, now: '2026-10-15T09:05', send: record })
  assert.equal(r3.fired, 1)
  assert.equal(r3.retracted, 1)
  assert.deepEqual(sent.slice(-2), [
    { type: 'reminder', title: 'tada', body: 'Moved — 09:00', tag: `${item.uid}|2026-10-15T09:00`, uid: item.uid, start: '2026-10-15T09:00', ref: item.uid },
    { type: 'retract', tags: [`${item.uid}|2026-10-14T09:50`] },
  ])
})

test('sweepRetract: a reschedule inside the grace window swaps the toast — no double entry', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const item = fakeItem({ title: 'Slid', start: '2026-10-14T09:50', notify: true })
  await store.putItem(item)
  await subscribe(root, fakeSub())
  const sent: PushPayload[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload) => {
    sent.push(payload)
  }

  await sweepReminders(store, { root, now: NOW, send: record })
  await store.putItem({ ...item, start: '2026-10-14T10:10', updatedAt: '2026-10-14T10:05' })
  const r2 = await sweepReminders(store, { root, now: '2026-10-14T10:15', send: record })
  assert.equal(r2.fired, 1)
  assert.equal(r2.retracted, 1)
  // sent[0] is sweep 1's reminder for the original slot; sweep 2 swaps the toast
  assert.deepEqual(sent.slice(1), [
    { type: 'reminder', title: 'tada', body: 'Slid — 10:10', tag: `${item.uid}|2026-10-14T10:10`, uid: item.uid, start: '2026-10-14T10:10', ref: item.uid },
    { type: 'retract', tags: [`${item.uid}|2026-10-14T09:50`] },
  ])
})

test('sweepRetract: unscheduling pulls the fired slot back', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  const item = fakeItem({ title: 'Afloat', start: '2026-10-14T09:50', notify: true })
  await store.putItem(item)
  await subscribe(root, fakeSub())
  const sent: PushPayload[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload) => {
    sent.push(payload)
  }

  await sweepReminders(store, { root, now: NOW, send: record })
  const { start: _dropped, ...afloat } = item
  await store.putItem({ ...afloat, updatedAt: '2026-10-14T10:05' })
  const r2 = await sweepReminders(store, { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r2.fired, 0)
  assert.equal(r2.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [`${item.uid}|2026-10-14T09:50`] })
})

test('sweepRetract: defer hides a fired slot; surfacing again (same-day defer) keeps it', async () => {
  const root = await tmpRoot()
  await subscribe(root, fakeSub())
  const sent: PushPayload[] = []
  const record = async (_sub: PushSubscriptionLike, payload: PushPayload) => {
    sent.push(payload)
  }

  const hidden = fakeItem({ title: 'Hidden', start: '2026-10-14T09:50', notify: true })
  const surfaced = fakeItem({ title: 'Surfaced', start: '2026-10-14T09:55', notify: true })
  const store1 = new InMemoryStore()
  await store1.putItem(hidden)
  await store1.putItem(surfaced)
  const r1 = await sweepReminders(store1, { root, now: NOW, send: record })
  assert.equal(r1.fired, 2)

  // hidden defers to tomorrow (out of sight → toast stale); surfaced defers
  // to today (surfaces today → toast still true)
  await store1.putItem({ ...hidden, appearAfter: '2026-10-15', updatedAt: '2026-10-14T10:05' })
  await store1.putItem({ ...surfaced, appearAfter: '2026-10-14', updatedAt: '2026-10-14T10:05' })
  const r2 = await sweepReminders(store1, { root, now: '2026-10-14T10:20', send: record })
  assert.equal(r2.retracted, 1)
  assert.deepEqual(sent.at(-1), { type: 'retract', tags: [`${hidden.uid}|2026-10-14T09:50`] })

  // a later pass past the retry window stays quiet — the surfaced item keeps
  // its toast until it finishes, and the hidden slot's retracts are done
  const r3 = await sweepReminders(store1, { root, now: '2026-10-15T10:40', send: record })
  assert.equal(r3.retracted, 0)
})

test('ensureVapid generates once and is stable', async () => {
  const root = await tmpRoot()
  const a = await ensureVapid(root)
  const b = await ensureVapid(root)
  assert.equal(a.publicKey, b.publicKey)
  assert.equal(a.privateKey, b.privateKey)
})

test('subscribe stamps lastLive; heartbeat refreshes it; unknown endpoint answers known:false', async () => {
  const root = await tmpRoot()
  await subscribe(root, fakeSub(), '2026-10-14T10:00')
  assert.equal((await listSubscriptions(root))[0].lastLive, '2026-10-14T10:00')

  assert.deepEqual(await heartbeat(root, 'https://push.example/abc', '2026-10-14T10:00'), { known: true })
  assert.deepEqual(await heartbeat(root, 'https://push.example/abc', '2026-10-14T10:30'), { known: true })
  assert.equal((await listSubscriptions(root))[0].lastLive, '2026-10-14T10:30')

  // an endpoint the server does not know: the client re-subscribes on this answer
  assert.deepEqual(await heartbeat(root, 'https://push.example/never', '2026-10-14T10:30'), { known: false })
  await assert.rejects(() => heartbeat(root, '', '2026-10-14T10:30'))
})

test('sweep liveness: pre-liveness rows are stamped, stale rows evicted before firing', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  await store.putItem(fakeItem({ title: 'Due', start: '2026-10-14T09:50', notify: true }))
  await fs.mkdir(path.join(root, 'notify'), { recursive: true })
  // hand-written file: a legacy row (no lastLive), one past the 7-day TTL, one inside it
  await fs.writeFile(
    path.join(root, 'notify', 'subscriptions.json'),
    JSON.stringify(
      [
        { endpoint: 'https://push.example/legacy', keys: { p256dh: 'k', auth: 'a' } },
        { endpoint: 'https://push.example/stale', keys: { p256dh: 'k', auth: 'a' }, lastLive: '2026-10-07T09:59' },
        { endpoint: 'https://push.example/fresh', keys: { p256dh: 'k', auth: 'a' }, lastLive: '2026-10-07T10:01' },
      ],
      null,
      2,
    ),
  )

  const sent: string[] = []
  // cutoff = NOW − 7d = 2026-10-07T10:00; stale (09:59) evicts, fresh (10:01) survives
  const r = await sweepReminders(store, {
    root,
    now: NOW,
    send: async (sub) => {
      sent.push(sub.endpoint)
    },
  })
  assert.equal(r.expired, 1)
  assert.deepEqual(sent, ['https://push.example/legacy', 'https://push.example/fresh'])
  const subs = await listSubscriptions(root)
  assert.deepEqual(subs.map((s) => s.endpoint), ['https://push.example/legacy', 'https://push.example/fresh'])
  assert.equal(subs.find((s) => s.endpoint === 'https://push.example/legacy')?.lastLive, NOW)
  assert.equal(subs.find((s) => s.endpoint === 'https://push.example/fresh')?.lastLive, '2026-10-07T10:01')
})

test('sweep liveness: a successful send does not refresh lastLive — only check-ins do', async () => {
  const store = new InMemoryStore()
  const root = await tmpRoot()
  await subscribe(root, fakeSub(), '2026-10-07T00:00')

  // fires on day 0 and day 6 — deliveries never bump the stamp
  await store.putItem(fakeItem({ title: 'Due d0', start: '2026-10-07T09:50', notify: true }))
  const r1 = await sweepReminders(store, { root, now: '2026-10-07T10:00', send: async () => {} })
  assert.equal(r1.fired, 1)
  assert.equal(r1.expired, 0)
  await store.putItem(fakeItem({ title: 'Due d6', start: '2026-10-13T09:50', notify: true }))
  const r2 = await sweepReminders(store, { root, now: '2026-10-13T10:00', send: async () => {} })
  assert.equal(r2.fired, 1)
  assert.equal(r2.expired, 0)
  assert.equal((await listSubscriptions(root))[0].lastLive, '2026-10-07T00:00')

  // day 7 with zero check-ins: evicted, and the day-7 slot fires to nobody
  await store.putItem(fakeItem({ title: 'Due d7', start: '2026-10-14T09:50', notify: true }))
  const sent: string[] = []
  const r3 = await sweepReminders(store, {
    root,
    now: NOW,
    send: async (sub) => {
      sent.push(sub.endpoint)
    },
  })
  assert.equal(r3.expired, 1)
  assert.deepEqual(sent, [])
  assert.deepEqual(await listSubscriptions(root), [])
})
