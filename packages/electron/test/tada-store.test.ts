/**
 * TadaAppkitStore tests: implements the @tada/core Store contract, full
 * dispatch ops offline, §7.2 read-only-after-drain fail-closed offline,
 * read-only rollover skips drained items, and the online Core-edit lane
 * (edit FIRST, then refreshDrainedCache).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dispatch, type Ctx } from '@tada/core'
import {
  DrainedRecordReadOnlyError,
  LocalStore,
  canonicalJson,
} from '@memogarden/appkit'
import { drainHandler, makeItem, makeTempRoot, makeUid, startMockServer, type MockServer } from './helpers.js'
import { TadaAppkitStore } from '../src/tada-store.js'

const CTX: Ctx = { zone: 'Asia/Singapore', now: '2026-03-05T09:00' }

async function makeStore(opts: { root: string; getCoreClient?: () => unknown }): Promise<{
  store: TadaAppkitStore
  localStore: LocalStore
}> {
  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: opts.root })
  const store = new TadaAppkitStore({
    localStore,
    zone: 'Asia/Singapore',
    ...(opts.getCoreClient ? { getCoreClient: opts.getCoreClient as TadaAppkitStoreOptions_shape } : {}),
  })
  return { store, localStore }
}
type TadaAppkitStoreOptions_shape = () => never

test('TadaAppkitStore implements the Store contract: full dispatch ops offline', async () => {
  const tmp = await makeTempRoot()
  try {
    const { store } = await makeStore({ root: tmp.root })

    const added = await dispatch(store, { op: 'add', args: { title: 'first', tags: ['a'] } }, CTX)
    assert.equal(added.type, 'item')
    const uid = added.item.uid

    // entity file layout: entities/Task/<uid>.json with lossless app_local,
    // and the add write reconstructs SHA-256-identical (checked before the
    // later schedule/done mutations change the stored state)
    const localStore = store.localStore
    const record = await localStore.getEntity('Task', uid)
    assert.ok(record, 'entity record written')
    assert.equal(record?.type, 'Task')
    assert.equal(record?.payload['source_id'], uid)
    const raw = (record?.payload as { app_local: { raw: unknown } })['app_local'].raw as typeof added.item
    assert.equal(canonicalJson(raw), canonicalJson(added.item))

    // schedule + list day + done (snapshot appended to app_local)
    await dispatch(store, { op: 'schedule', args: { ref: uid, when: '2026-03-05' } }, CTX)
    const done = await dispatch(store, { op: 'done', args: { ref: uid } }, CTX)
    assert.equal(done.type, 'done')
    const dates = await store.listSnapshotDates()
    assert.deepEqual(dates, ['2026-03-05'])
    const snap = await store.getSnapshot('2026-03-05')
    assert.ok(snap && snap.entries.length === 1 && snap.entries[0].uid === uid)

    // series template + expansion via list
    const tpl = await dispatch(
      store,
      { op: 'add', args: { title: 'daily stretch', rrule: 'FREQ=DAILY', start: '2026-03-10T06:00' } },
      CTX,
    )
    assert.ok(tpl.item.recurrenceRule)
    const templates = await store.listTemplates()
    assert.equal(templates.length, 1)
    const rec = await localStore.getEntity('Recurrence', tpl.item.uid)
    assert.ok(rec, 'series stored under entities/Recurrence')

    // getItem / getTemplate round-trips losslessly (the template was never
    // mutated by the schedule/done flow above)
    const fetchedTpl = await store.getTemplate(tpl.item.uid)
    assert.equal(canonicalJson(fetchedTpl as object), canonicalJson(tpl.item))
  } finally {
    await tmp.cleanup()
  }
})

test('§7.2: editing a drained record offline fails closed with DrainedRecordReadOnlyError', async () => {
  const tmp = await makeTempRoot()
  try {
    const { store, localStore } = await makeStore({ root: tmp.root })
    const item = makeItem()
    await store.putItem(item)
    await localStore.recordRemap({ [item.uid]: 'core_drained1' })

    await assert.rejects(
      () => store.putItem({ ...item, title: 'offline edit' }),
      (err: unknown) =>
        err instanceof DrainedRecordReadOnlyError &&
        err.internalUuid === item.uid &&
        err.globalUuid === 'core_drained1',
    )
    // local cache NOT mutated
    const after = await store.getItem(item.uid)
    assert.equal(after?.title, item.title)

    // dispatcher lane surfaces the same failure as a failed cmd
    const cmd = await dispatch(store, { op: 'edit', args: { ref: item.uid, title: 'x' } }, CTX).then(
      () => null,
      (err: unknown) => err,
    )
    assert.ok(cmd instanceof DrainedRecordReadOnlyError)

    // deleteItem on drained → refused; undrained → allowed
    await assert.rejects(() => store.deleteItem(item.uid), DrainedRecordReadOnlyError)
    const other = makeItem()
    await store.putItem(other)
    await store.deleteItem(other.uid)
    assert.equal(await store.getItem(other.uid), null)
  } finally {
    await tmp.cleanup()
  }
})

test('read-only rollover: offline drained stores never crash list ops', async () => {
  const tmp = await makeTempRoot()
  try {
    const { store, localStore } = await makeStore({ root: tmp.root })
    // A stale scheduled item that rollover wants to float — already drained.
    const stale = makeItem({ start: '2026-03-01T09:00', notify: true })
    await store.putItem(stale)
    await localStore.recordRemap({ [stale.uid]: 'core_stale1' })

    // rollover sweep (dispatch always runs it) would putItem → drained →
    // skipped silently: nothing is written, and the drained item's FILE keeps
    // its start (the sweep's in-memory float never reaches the store).
    const before = await store.getItem(stale.uid)
    await store.withReadOnlyRollover(async () => {
      const { rolloverSweep } = await import('@tada/core')
      await rolloverSweep(store, { zone: 'Asia/Singapore', now: '2026-03-05T09:00' })
    })
    const after = await store.getItem(stale.uid)
    assert.equal(canonicalJson(after as object), canonicalJson(before as object), 'drained item untouched by the read-only rollover')
    assert.ok(after?.start, 'drained item unchanged (start kept)')

    // undrained stale items still float inside the same scoped run
    const undrained = makeItem({ start: '2026-03-02T09:00' })
    await store.putItem(undrained)
    await store.withReadOnlyRollover(async () => {
      const { rolloverSweep } = await import('@tada/core')
      await rolloverSweep(store, { zone: 'Asia/Singapore', now: '2026-03-05T09:00' })
    })
    const floatedItem = await store.getItem(undrained.uid)
    assert.ok(!floatedItem?.start && floatedItem?.recoveries.length === 1, 'undrained item floats normally')
  } finally {
    await tmp.cleanup()
  }
})

test('online drained edit: Core POST /mg op:"edit" FIRST, then refreshDrainedCache', async () => {
  const server: MockServer = await startMockServer()
  try {
    server.setHandler(drainHandler({}))
    const tmp = await makeTempRoot()
    try {
      const globalUuid = 'core_live1'
      const { store, localStore } = await makeStore({ root: tmp.root })
      const item = makeItem({ title: 'before' })
      await store.putItem(item)
      await localStore.recordRemap({ [item.uid]: globalUuid })

      let coreClient: unknown = null
      const { CoreClient } = await import('@memogarden/appkit')
      coreClient = new CoreClient({
        instanceUrl: server.url,
        getApiKey: async () => 'test-key',
      })

      const online = new TadaAppkitStore({
        localStore,
        zone: 'Asia/Singapore',
        getCoreClient: () => coreClient as never,
      })

      await online.putItem({ ...item, title: 'after' })

      const mgCalls = server.requests.filter((r) => r.url === '/mg')
      assert.equal(mgCalls.length, 1, 'exactly one Core edit')
      assert.equal((mgCalls[0].body as { op: string })['op'], 'edit')
      assert.equal((mgCalls[0].body as { target: string })['target'], globalUuid)
      const set = (mgCalls[0].body as { set: Record<string, unknown> })['set']
      assert.equal(set['title'], 'after')
      assert.ok(!('app_local' in set), 'app_local stripped on the live edit wire')

      // local cache refreshed AFTER the 200 OK
      const refreshed = await online.getItem(item.uid)
      assert.equal(refreshed?.title, 'after')
      const record = await localStore.getEntity('Task', item.uid)
      assert.ok((record?.revision ?? 0) >= 2, 'cache_refresh bumps revision')
    } finally {
      await tmp.cleanup()
    }
  } finally {
    await server.close()
  }
})

test('online drained edit with Core DOWN fails closed and leaves the cache untouched', async () => {
  const tmp = await makeTempRoot()
  try {
    const { store, localStore } = await makeStore({ root: tmp.root })
    const { CoreClient } = await import('@memogarden/appkit')
    const dead = new CoreClient({
      instanceUrl: 'http://127.0.0.1:1', // nothing listens here
      getApiKey: async () => 'k',
    })
    const item = makeItem()
    await store.putItem(item)
    await localStore.recordRemap({ [item.uid]: 'core_dead' })
    const online = new TadaAppkitStore({
      localStore,
      zone: 'Asia/Singapore',
      getCoreClient: () => dead,
    })
    await assert.rejects(() => online.putItem({ ...item, title: 'nope' }), DrainedRecordReadOnlyError)
    const after = await store.getItem(item.uid)
    assert.equal(after?.title, item.title)
  } finally {
    await tmp.cleanup()
  }
})

test('snapshot appends dedupe by uid (FileStore parity)', async () => {
  const tmp = await makeTempRoot()
  try {
    const { store } = await makeStore({ root: tmp.root })
    const entry = { uid: makeUid(), kind: 'task' as const, title: 't', outcome: 'done' as const, at: '2026-03-05T10:00', tags: [] }
    await store.appendSnapshotEntries('2026-03-05', [entry], 'Asia/Singapore')
    await store.appendSnapshotEntries('2026-03-05', [{ ...entry }], 'Asia/Singapore')
    const snap = await store.getSnapshot('2026-03-05')
    assert.equal(snap?.entries.length, 1)
    assert.deepEqual(await store.listSnapshotDates(), ['2026-03-05'])
  } finally {
    await tmp.cleanup()
  }
})
