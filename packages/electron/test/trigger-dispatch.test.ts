/**
 * TriggerDispatcher tests (Slice B half 2): the notify → Trigger
 * coupling — durable queue, flush-on-resolve, the exact payload values
 * of record (byte-equal to the importer's), the cancelled-re-arm
 * generation dance, ledger-driven cancels with the /mg query fallback,
 * terminal convergence (409/404), and the store hook coupling points.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dispatch, type Ctx } from '@tada/core'
import { LocalStore } from '@memogarden/appkit'
import {
  drainHandler,
  makeItem,
  makeTempRoot,
  makeUid,
  startMockServer,
  type MockServer,
} from './helpers.js'
import {
  TriggerDispatcher,
  TriggerHttpError,
  isConvergedCancel,
  itemSourceKey,
  itemTriggerPayload,
  seriesSourceKey,
  seriesTriggerPayload,
} from '../src/trigger-dispatch.js'
import { TadaAppkitStore } from '../src/tada-store.js'

const CTX: Ctx = { zone: 'Asia/Singapore', now: '2026-03-05T09:00' }

interface Fixture {
  dispatcher: TriggerDispatcher
  store: TadaAppkitStore
  localStore: LocalStore
  server: MockServer
  cleanup(): Promise<void>
}

async function makeFixture(): Promise<Fixture> {
  const server = await startMockServer()
  const tmp = await makeTempRoot()
  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
  const dispatcher = new TriggerDispatcher({
    localStore,
    getConnection: async () => server.url,
    getApiKey: async () => 'test-key-1',
    log: () => {},
  })
  const store = new TadaAppkitStore({
    localStore,
    zone: 'Asia/Singapore',
    triggerDispatch: dispatcher,
  })
  return {
    dispatcher,
    store,
    localStore,
    server,
    cleanup: async () => {
      await server.close()
      await tmp.cleanup()
    },
  }
}

/** The default trigger-verb handler: records upserts/cancels, serves
 *  scripted upsert responses, a /mg query hit, terminal 409/404s. */
function triggerHandler(opts: {
  upserts?: Array<Record<string, unknown>>
  cancelStatuses?: number[]
  queryResult?: { uuid: string } | null
} = {}) {
  const upserts = opts.upserts ?? [{ uuid: 'trg-1', status: 'armed', created: true }]
  const cancels = [...(opts.cancelStatuses ?? [200])]
  return (req: { url: string; method: string }, res: { json(s: number, b: unknown): void }) => {
    if (req.url === '/api/v1/triggers' && req.method === 'POST') {
      const next = upserts.shift() ?? { uuid: 'trg-x', status: 'armed' }
      res.json(201, next)
      return
    }
    if (req.url?.startsWith('/api/v1/triggers/') && req.url.endsWith('/cancel')) {
      const status = cancels.shift() ?? 200
      res.json(status, status === 200 ? { status: 'cancelled' } : { error: { message: 'terminal' } })
      return
    }
    if (req.url === '/mg' && req.method === 'POST') {
      res.json(200, {
        ok: true,
        result: { results: opts.queryResult ? [opts.queryResult] : [] },
      })
      return
    }
    res.json(404, { error: { message: req.url } })
  }
}

async function pendingOf(fixture: Fixture): Promise<Array<{ kind: string; uid: string }>> {
  const raw = await fixture.localStore.readAppLocalJson<Array<{ kind: string; uid: string }>>(
    'trigger-dispatch/pending.json',
  )
  return raw ?? []
}

async function stateOf(fixture: Fixture): Promise<Record<string, { uuid?: string; rearm?: number }>> {
  const raw = await fixture.localStore.readAppLocalJson('trigger-dispatch/state.json')
  return (raw ?? {}) as Record<string, { uuid?: string; rearm?: number }>
}

// ---------------------------------------------------------------------------
// payload values of record (byte-equal to the importer's builders)
// ---------------------------------------------------------------------------

test('payload builders match the importer convention of record', () => {
  assert.deepEqual(itemTriggerPayload('abc'), {
    target_uuid: 'core_abc',
    condition: {
      kind: 'at_time',
      at_time: { kind: 'target_field', field: 'start_at' },
      while: { field: 'notify', equals: true },
      on_miss: 'drop',
    },
    action: {
      verb: 'notify.create',
      args: {
        title: 'tada — {target.title}',
        body: '{target.title} — {target.start_at}',
        open_path: 'tada/i/{target.source_id}',
      },
    },
  })
  assert.deepEqual(seriesTriggerPayload('rec'), {
    target_uuid: 'core_rec',
    condition: {
      kind: 'at_time',
      at_time: {
        kind: 'recurrence_slot',
        anchor_field: 'start_at',
        rrule_ref: 'recurrence_of',
      },
      while: { field: 'notify', equals: true },
      on_miss: 'drop',
    },
    action: {
      verb: 'notify.create',
      args: {
        title: 'tada — {target.title}',
        open_path: 'tada/i/{target.source_id}@{slot}',
      },
    },
  })
  assert.equal(itemSourceKey('u1'), 'u1:start')
  assert.equal(seriesSourceKey('t1'), 'series-t1:slot')
})

test('convergence guards classify the terminal statuses', () => {
  assert.equal(isConvergedCancel(new TriggerHttpError(409, 'x')), true)
  assert.equal(isConvergedCancel(new TriggerHttpError(404, 'x')), true)
  assert.equal(isConvergedCancel(new TriggerHttpError(500, 'x')), false)
  assert.equal(isConvergedCancel(new Error('x')), false)
})

// ---------------------------------------------------------------------------
// the store hook coupling
// ---------------------------------------------------------------------------

test('store put of a notify item enqueues an upsert; non-notify does not', async () => {
  const fx = await makeFixture()
  try {
    const notified = makeItem({ notify: true, start: '2026-03-06T09:00' })
    await fx.store.putItem(notified)
    // the flush could not resolve a target (undrained) — stays queued
    await fx.dispatcher.flush()
    const queued = await pendingOf(fx)
    assert.equal(queued.length, 1)
    assert.equal(queued[0].kind, 'upsert')

    const plain = makeItem()
    await fx.store.putItem(plain)
    await fx.dispatcher.flush()
    assert.equal((await pendingOf(fx)).length, 1) // still just the notified one
  } finally {
    await fx.cleanup()
  }
})

test('store put of a completed item enqueues a cancel', async () => {
  const fx = await makeFixture()
  try {
    await fx.store.putItem(makeItem({ completedAt: '2026-03-05T10:00' }))
    const queued = await pendingOf(fx)
    assert.equal(queued.length, 1)
    assert.equal(queued[0].kind, 'cancel')
  } finally {
    await fx.cleanup()
  }
})

test('store delete enqueues a cancel', async () => {
  const fx = await makeFixture()
  try {
    const item = makeItem()
    await fx.store.putItem(item)
    await fx.store.deleteItem(item.uid)
    const queued = await pendingOf(fx)
    assert.equal(queued.length, 1)
    assert.equal(queued[0].kind, 'cancel')
  } finally {
    await fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// flush: undrained waits, drained fires, payload + key header exact
// ---------------------------------------------------------------------------

test('flush fires the upsert once the target resolves (drain-path parity)', async () => {
  const fx = await makeFixture()
  try {
    const item = makeItem({ notify: true, start: '2026-03-06T09:00' })
    await fx.store.putItem(item)
    await fx.dispatcher.flush()
    assert.equal((await pendingOf(fx)).length, 1) // undrained — waiting

    fx.server.setHandler(triggerHandler())
    await fx.localStore.recordRemap({ [item.uid]: 'core-global-1' })
    await fx.dispatcher.flush()

    const upsert = fx.server.requests.find((r) => r.url === '/api/v1/triggers')
    assert.ok(upsert, 'upsert posted')
    assert.equal(upsert.headers['x-api-key'], 'test-key-1')
    assert.deepEqual(upsert.body, {
      ...itemTriggerPayload('core-global-1'),
      source_key: itemSourceKey(item.uid),
    })
    assert.deepEqual(await pendingOf(fx), [])
    const state = await stateOf(fx)
    assert.equal(state['test' as never] ?? state[itemSourceKey(item.uid)]?.uuid, 'trg-1')
  } finally {
    await fx.cleanup()
  }
})

test('series templates dispatch the recurrence-slot payload', async () => {
  const fx = await makeFixture()
  try {
    const template = makeItem({
      notify: true,
      start: '2026-03-06T09:00',
      recurrenceRule: 'FREQ=DAILY',
    })
    await fx.store.putTemplate(template)
    fx.server.setHandler(triggerHandler())
    await fx.localStore.recordRemap({ [template.uid]: 'core-rec-1' })
    await fx.dispatcher.flush()

    const upsert = fx.server.requests.find((r) => r.url === '/api/v1/triggers')
    assert.ok(upsert)
    assert.deepEqual(upsert.body, {
      ...seriesTriggerPayload('core-rec-1'),
      source_key: seriesSourceKey(template.uid),
    })
    const state = await stateOf(fx)
    assert.equal(state[seriesSourceKey(template.uid)]?.uuid, 'trg-1')
  } finally {
    await fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// the cancelled-re-arm dance
// ---------------------------------------------------------------------------

test('a converged upsert reporting cancelled forces the re-arm generation', async () => {
  const fx = await makeFixture()
  try {
    const item = makeItem({ notify: true, start: '2026-03-06T09:00' })
    await fx.store.putItem(item)
    await fx.localStore.recordRemap({ [item.uid]: 'core-global-2' })
    const upserts = [
      { uuid: 'trg-9', status: 'cancelled', idempotent: true },
      { uuid: 'trg-9', status: 'armed', idempotent: false },
    ]
    fx.server.setHandler(triggerHandler({ upserts }))
    await fx.dispatcher.flush()

    const posts = fx.server.requests.filter((r) => r.url === '/api/v1/triggers')
    assert.equal(posts.length, 2)
    assert.equal('refs' in posts[0].body, false)
    assert.deepEqual((posts[1].body as Record<string, unknown>)['refs'], { tada: { rearm: '1' } })
    const state = await stateOf(fx)
    assert.equal(state[itemSourceKey(item.uid)]?.rearm, 1)
  } finally {
    await fx.cleanup()
  }
})

test('after a re-arm, later upserts keep the generation (converged etag)', async () => {
  const fx = await makeFixture()
  try {
    const item = makeItem({ notify: true, start: '2026-03-06T09:00' })
    await fx.store.putItem(item)
    await fx.localStore.recordRemap({ [item.uid]: 'core-global-3' })
    fx.server.setHandler(
      triggerHandler({
        upserts: [
          { uuid: 'trg-9', status: 'cancelled', idempotent: true },
          { uuid: 'trg-9', status: 'armed', idempotent: false },
          { uuid: 'trg-9', status: 'armed', idempotent: true },
        ],
      }),
    )
    await fx.dispatcher.flush() // the re-arm
    // a later sync's upsert (the store path is covered elsewhere; queue
    // the effect the way a put would after the record is drained)
    await fx.localStore.writeAppLocalJson('trigger-dispatch/pending.json', [
      { kind: 'upsert', uid: item.uid, isTemplate: false, enqueued_at: '2026-03-05T10:00:00Z' },
    ])
    await fx.dispatcher.flush() // the later converged sync

    const posts = fx.server.requests.filter((r) => r.url === '/api/v1/triggers')
    assert.equal(posts.length, 3)
    assert.deepEqual((posts[2].body as Record<string, unknown>)['refs'], { tada: { rearm: '1' } })
  } finally {
    await fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// cancels: ledger, query fallback, terminal convergence, transport retry
// ---------------------------------------------------------------------------

test('cancel rides the ledger uuid then forgets', async () => {
  const fx = await makeFixture()
  try {
    const item = makeItem({ completedAt: '2026-03-05T10:00' })
    await fx.store.putItem(item)
    await fx.localStore.recordRemap({ [item.uid]: 'core-global-4' })
    // pre-seed the ledger as a previous upsert would have
    await fx.localStore.writeAppLocalJson('trigger-dispatch/state.json', {
      [itemSourceKey(item.uid)]: { uuid: 'trg-ledger', rearm: 0 },
    })
    fx.server.setHandler(triggerHandler())
    await fx.dispatcher.flush()

    const cancel = fx.server.requests.find((r) => r.url?.endsWith('/cancel'))
    assert.ok(cancel)
    assert.equal(cancel.url, '/api/v1/triggers/trg-ledger/cancel')
    assert.deepEqual(await pendingOf(fx), [])
    const state = await stateOf(fx)
    assert.equal(state[itemSourceKey(item.uid)], undefined)
  } finally {
    await fx.cleanup()
  }
})

test('cancel without a ledger falls back to the /mg query', async () => {
  const fx = await makeFixture()
  try {
    // handlers BEFORE the put — the enqueue's background flush must meet
    // the scripted handler, not the mock's default 404
    fx.server.setHandler(
      triggerHandler({ cancelStatuses: [200], queryResult: { uuid: 'trg-found' } }),
    )
    const item = makeItem({ completedAt: '2026-03-05T10:00' })
    await fx.store.putItem(item)
    await fx.dispatcher.flush()

    const query = fx.server.requests.find((r) => r.url === '/mg')
    assert.ok(query)
    assert.deepEqual(query.body?.filters, {
      _type: 'Trigger',
      creator: 'tada',
      source_key: itemSourceKey(item.uid),
    })
    const cancel = fx.server.requests.find((r) => r.url?.endsWith('/cancel'))
    assert.equal(cancel?.url, '/api/v1/triggers/trg-found/cancel')
  } finally {
    await fx.cleanup()
  }
})

test('cancel with nothing found converges quietly', async () => {
  const fx = await makeFixture()
  try {
    fx.server.setHandler(triggerHandler({ queryResult: null }))
    const item = makeItem({ completedAt: '2026-03-05T10:00' })
    await fx.store.putItem(item)
    await fx.dispatcher.flush()
    assert.deepEqual(await pendingOf(fx), [])
    const state = await stateOf(fx)
    assert.equal(state[itemSourceKey(item.uid)], undefined)
  } finally {
    await fx.cleanup()
  }
})

test('cancel 409/404 converge; 500 stays queued', async () => {
  const fx = await makeFixture()
  try {
    fx.server.setHandler(triggerHandler({ cancelStatuses: [409] }))
    const item = makeItem({ completedAt: '2026-03-05T10:00' })
    await fx.store.putItem(item)
    await fx.localStore.writeAppLocalJson('trigger-dispatch/state.json', {
      [itemSourceKey(item.uid)]: { uuid: 'trg-term', rearm: 0 },
    })
    await fx.dispatcher.flush()
    assert.deepEqual(await pendingOf(fx), []) // terminal — converged

    // two scripted 500s: the enqueue's background flush and the explicit
    // flush both hit the transport failure (default fallback is 200)
    fx.server.setHandler(triggerHandler({ cancelStatuses: [500, 500] }))
    await fx.localStore.writeAppLocalJson('trigger-dispatch/state.json', {
      [itemSourceKey(item.uid)]: { uuid: 'trg-term', rearm: 0 },
    })
    await fx.store.putItem(makeItem({ uid: item.uid, completedAt: '2026-03-05T10:00' }))
    await fx.dispatcher.flush()
    assert.equal((await pendingOf(fx)).length, 1) // transport — retry later
  } finally {
    await fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// offline posture + dispatch-loop immunity
// ---------------------------------------------------------------------------

test('an unreachable server keeps effects queued (offline-queued)', async () => {
  const fx = await makeFixture()
  try {
    const item = makeItem({ notify: true, start: '2026-03-06T09:00' })
    await fx.store.putItem(item)
    await fx.dispatcher.flush()
    // still undrained → still queued even before any network posture
    assert.equal((await pendingOf(fx)).length, 1)
    await fx.localStore.recordRemap({ [item.uid]: 'core-global-5' })
    await fx.server.close() // "offline"
    await fx.dispatcher.flush()
    assert.equal((await pendingOf(fx)).length, 1)
  } finally {
    await fx.cleanup()
  }
})

test('dispatch hooks never fail the store write and never self-trigger', async () => {
  const fx = await makeFixture()
  try {
    // a dispatcher whose hooks throw — the store write must still succeed
    const hostile: TadaAppkitStoreOptions_triggerDispatch = {
      onPut: () => {
        throw new Error('hook boom')
      },
      onDelete: () => {
        throw new Error('hook boom')
      },
    }
    const localStore2 = await LocalStore.open({ appSlug: 'tada', rootDir: (await makeTempRoot()).root })
    const store2 = new TadaAppkitStore({ localStore: localStore2, triggerDispatch: hostile })
    const added = await dispatch(store2, { op: 'add', args: { title: 'x', notify: true } }, CTX)
    assert.equal(added.type, 'item')
  } finally {
    await fx.cleanup()
  }
})

type TadaAppkitStoreOptions_triggerDispatch = NonNullable<
  ConstructorParameters<typeof TadaAppkitStore>[0]['triggerDispatch']
>
