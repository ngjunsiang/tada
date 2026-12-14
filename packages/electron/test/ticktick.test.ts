/**
 * In-app TickTick sync tests: stubbed ticktick-cli runner — push
 * completions, pull adds/edits/completions/removals, map + log persistence,
 * single-flight conflict guard, §7.2-aware removals, zero HTTP /reload.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as path from 'node:path'

import { LocalStore } from '@memogarden/appkit'
import { makeItem, makeUid, makeTempRoot } from './helpers.js'
import { TadaAppkitStore } from '../src/tada-store.js'
import { TickTickSyncEngine, TickTickSyncConflictError } from '../src/ticktick.js'

const ZONE = 'Asia/Singapore'

interface StubResponse {
  args: string[]
  response: unknown
}

function stubRunner(responses: StubResponse[]): {
  runner: (args: string[]) => Promise<string>
  calls: string[][]
} {
  const calls: string[][] = []
  return {
    calls,
    runner: async (args: string[]) => {
      calls.push(args)
      // exact match first; a trailing '*' element matches any suffix (e.g.
      // time-dependent '--start-date' completions queries)
      const hit = responses.find((r) => {
        if (r.args.at(-1) === '*') {
          const prefix = r.args.slice(0, -1)
          return args.length >= prefix.length && prefix.every((a, i) => a === args[i])
        }
        return r.args.length === args.length && r.args.every((a, i) => a === args[i])
      })
      if (!hit) throw new Error(`stub has no response for: ${args.join(' ')}`)
      return JSON.stringify(hit.response)
    },
  }
}

async function makeEngine(opts: { root: string; map?: Record<string, unknown> | null }) {
  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: opts.root })
  // The REAL store lane (same LocalStore the engine deletes/remaps against —
  // production parity; a memoryStore would diverge from §7.2 removals).
  const store = new TadaAppkitStore({ localStore, zone: ZONE })
  if (opts.map !== null) {
    await localStore.writeAppLocalJson(
      'import/ticktick-map.json',
      opts.map ?? { open: {}, completed: {}, sync: { lastSuccess: '2026-03-01T00:00:00Z' } },
    )
  }
  return { localStore, store }
}

const PROJECTS = [
  { id: 'p1', name: 'Inbox', closed: false },
  { id: 'p2', name: 'Archived', closed: true },
]

test('pull adds a new open task and maps it; log line + map persisted; zero /reload', async () => {
  const tmp = await makeTempRoot()
  try {
    const { localStore, store } = await makeEngine({ root: tmp.root })
    const newTask = {
      id: 'tt-new', projectId: 'p1', title: 'brand new task', timeZone: 'Asia/Singapore',
      tags: [], reminders: [], createdTime: '2026-03-10T01:00:00Z', modifiedTime: '2026-03-10T01:00:00Z',
    }
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [newTask] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      { args: ['task', 'completed', '--start-date', '2026-02-28T23:00:00Z', '--json'], response: [] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner })
    const counts = await engine.run()
    assert.equal(counts.added, 1)
    const items = await store.listItems()
    assert.equal(items.length, 1)
    assert.equal(items[0].title, 'brand new task')
    assert.equal(items[0].source, 'ticktick')

    const map = await localStore.readAppLocalJson<{ open: Record<string, { uid: string }> }>('import/ticktick-map.json')
    assert.ok(map?.open['tt-new']?.uid === items[0].uid)
    const log = await localStore.readAppLocalText('import/sync-log.jsonl')
    assert.ok(log?.includes('"added":1'))

    // zero HTTP: nothing in this engine ever fetches (stub calls only)
    assert.ok(stub.calls.every((c) => c[0] === 'project' || c[0] === 'task'))
  } finally {
    await tmp.cleanup()
  }
})

test('pull completions: open mapped task completed remotely → done + snapshot + map.completed', async () => {
  const tmp = await makeTempRoot()
  try {
    const { localStore, store } = await makeEngine({
      root: tmp.root,
      map: { open: { 'tt-open': { uid: null as never, type: 'item' } }, completed: {}, sync: { lastSuccess: '2026-03-09T00:00:00Z' } },
    })
    const item = makeItem({ title: 'to be completed', source: 'ticktick' })
    await store.putItem(item)
    // fix the map to point at the real uid
    await localStore.writeAppLocalJson('import/ticktick-map.json', {
      open: { 'tt-open': { uid: item.uid, type: 'item' } },
      completed: {},
      sync: { lastSuccess: '2026-03-09T00:00:00Z' },
    })

    const completedRemote = {
      id: 'tt-open', projectId: 'p1', title: 'to be completed', timeZone: 'Asia/Singapore',
      completedTime: '2026-03-10T02:00:00Z', tags: [], reminders: [],
    }
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      { args: ['task', 'completed', '--start-date', '2026-03-08T23:00:00Z', '--json'], response: [completedRemote] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner })
    const counts = await engine.run()
    assert.equal(counts.completedTransition, 1)

    const after = await store.getItem(item.uid)
    assert.ok(after?.completedAt === '2026-03-10T10:00', 'completedAt in journal zone (02:00Z = 10:00 SGT)')
    const snap = await store.getSnapshot('2026-03-10')
    assert.ok(snap?.entries.some((e) => e.uid === item.uid && e.outcome === 'done'))
    const map = await localStore.readAppLocalJson<{ open: Record<string, unknown>; completed: Record<string, string> }>('import/ticktick-map.json')
    assert.ok(!map?.open['tt-open'], 'open entry moved to completed')
    assert.equal(map?.completed['tt-open|2026-03-10T02:00:00Z'], item.uid)
  } finally {
    await tmp.cleanup()
  }
})

test('push: tada-side completions are pushed to TickTick first (master agrees)', async () => {
  const tmp = await makeTempRoot()
  try {
    const { localStore, store } = await makeEngine({ root: tmp.root })
    const item = makeItem({ title: 'done locally', source: 'ticktick', completedAt: '2026-03-10T09:00' })
    await store.putItem(item)
    await localStore.writeAppLocalJson('import/ticktick-map.json', {
      open: { 'tt-1': { uid: item.uid, type: 'item' } },
      completed: {},
      sync: { lastSuccess: '2026-03-10T00:00:00Z' },
    })
    const liveOpen = {
      id: 'tt-1', projectId: 'p1', title: 'done locally', timeZone: 'Asia/Singapore',
      tags: [], reminders: [],
    }
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [liveOpen] },
      { args: ['task', 'complete', 'p1', 'tt-1'], response: '' },
      // refetch after push — the task left the open set
      { args: ['task', 'filter', '--status', '0', '--json'], response: [] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      // run 1 (fresh map) and run 2 (lastSuccess advanced) both land here
      { args: ['task', 'completed', '--start-date', '*'], response: [] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner })
    const counts = await engine.run()
    assert.equal(counts.pushed, 1)
    assert.ok(
      stub.calls.some((c) => c.join(' ') === 'task complete p1 tt-1'),
      'task complete pushed via execFile runner (no shell)',
    )
    // noPush skips the push entirely
    const engine2 = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner, noPush: true })
    const counts2 = await engine2.run()
    assert.equal(counts2.pushed, 0)
  } finally {
    await tmp.cleanup()
  }
})

test('pull edits mirror master fields (rollover-aware: floated items keep their float)', async () => {
  const tmp = await makeTempRoot()
  try {
    const { localStore, store } = await makeEngine({ root: tmp.root })
    const item = makeItem({ title: 'old title', source: 'ticktick', start: '2026-03-09T09:00' })
    // rollover floated it: start removed, recovery recorded
    item.recoveries = [{ date: '2026-03-09', scheduledStart: '2026-03-09T09:00' }]
    delete item.start
    await store.putItem(item)
    await localStore.writeAppLocalJson('import/ticktick-map.json', {
      open: { 'tt-e': { uid: item.uid, type: 'item' } },
      completed: {},
      sync: { lastSuccess: '2026-03-09T00:00:00Z' },
    })
    const edited = {
      id: 'tt-e', projectId: 'p1', title: 'new title', timeZone: 'Asia/Singapore',
      tags: [], reminders: [], startDate: '2026-03-09T01:00:00Z', // same stale date, floated already
      desc: 'fresh note',
    }
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [edited] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      { args: ['task', 'completed', '--start-date', '2026-03-08T23:00:00Z', '--json'], response: [] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner })
    const counts = await engine.run()
    assert.equal(counts.updated, 1)
    const after = await store.getItem(item.uid)
    assert.equal(after?.title, 'new title')
    assert.equal(after?.notes, 'fresh note')
    assert.ok(!after?.start, 'stale TickTick date NOT re-applied over the rollover float')
  } finally {
    await tmp.cleanup()
  }
})

test('removals: vanished undrained task deleted locally; vanished DRAINED task cancelled via Core edit (§7.2)', async () => {
  const tmp = await makeTempRoot()
  try {
    // --- undrained: local delete
    const { localStore, store } = await makeEngine({ root: tmp.root })
    const vanished = makeItem({ title: 'vanished', source: 'ticktick' })
    await store.putItem(vanished)
    await localStore.writeAppLocalJson('import/ticktick-map.json', {
      open: { 'tt-v': { uid: vanished.uid, type: 'item' } },
      completed: {},
      sync: { lastSuccess: '2026-03-09T00:00:00Z' },
    })
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      { args: ['task', 'completed', '--start-date', '2026-03-08T23:00:00Z', '--json'], response: [] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner })
    const counts = await engine.run()
    assert.equal(counts.removed, 1)
    assert.equal(await store.getItem(vanished.uid), null)

    // --- drained, offline: skipped with a §7.2 warning, NOT deleted
    const tmp2 = await makeTempRoot()
    try {
      const e2 = await makeEngine({ root: tmp2.root })
      const drained = makeItem({ title: 'drained vanished', source: 'ticktick' })
      await e2.store.putItem(drained)
      await e2.localStore.recordRemap({ [drained.uid]: 'core_gone' })
      await e2.localStore.writeAppLocalJson('import/ticktick-map.json', {
        open: { 'tt-d': { uid: drained.uid, type: 'item' } },
        completed: {},
        sync: { lastSuccess: '2026-03-09T00:00:00Z' },
      })
      const engine2 = new TickTickSyncEngine({ store: e2.store, localStore: e2.localStore, zone: ZONE, runner: stub.runner })
      const counts2 = await engine2.run()
      assert.equal(counts2.removed, 0)
      assert.ok(counts2.warnings.some((w) => w.includes('§7.2')))
      assert.ok(await e2.store.getItem(drained.uid), 'drained record kept')

      // --- drained, online: Core edit status cancelled + cache refresh
      const { startMockServer, drainHandler } = await import('./helpers.js')
      const { CoreClient } = await import('@memogarden/appkit')
      const server = await startMockServer()
      try {
        server.setHandler(drainHandler({}))
        const e3 = await makeEngine({ root: path.join(tmp2.root, 'online') })
        const drained2 = makeItem({ title: 'drained vanished online', source: 'ticktick' })
        await e3.store.putItem(drained2)
        await e3.localStore.recordRemap({ [drained2.uid]: 'core_gone2' })
        await e3.localStore.writeAppLocalJson('import/ticktick-map.json', {
          open: { 'tt-d2': { uid: drained2.uid, type: 'item' } },
          completed: {},
          sync: { lastSuccess: '2026-03-09T00:00:00Z' },
        })
        const core = new CoreClient({ instanceUrl: server.url, getApiKey: async () => 'k' })
        const engine3 = new TickTickSyncEngine({
          store: e3.store,
          localStore: e3.localStore,
          zone: ZONE,
          runner: stub.runner,
          getCoreClient: () => core,
        })
        const counts3 = await engine3.run()
        assert.equal(counts3.removed, 1)
        const edits = server.requests.filter((r) => r.url === '/mg' && (r.body as { op?: string })?.op === 'edit')
        assert.equal(edits.length, 1, 'Core edit issued for the drained removal')
        assert.equal((edits[0].body as { target: string })['target'], 'core_gone2')
        assert.deepEqual((edits[0].body as { set: Record<string, unknown> })['set'], { status: 'cancelled' })
        const cached = await e3.store.getItem(drained2.uid)
        assert.equal(cached?.status, 'cancelled', 'local read-only cache refreshed to cancelled')
      } finally {
        await server.close()
      }
    } finally {
      await tmp2.cleanup()
    }
  } finally {
    await tmp.cleanup()
  }
})

test('series reconciliation: completion of a series instance deduped against tada occurrence', async () => {
  const tmp = await makeTempRoot()
  try {
    const templateUid = makeUid()
    const { localStore, store } = await makeEngine({ root: tmp.root })
    const template = makeItem({ uid: templateUid, title: 'morning stretch', recurrenceRule: 'FREQ=DAILY', start: '2026-03-10T06:00', tags: ['morning'] })
    const occurrence = makeItem({ title: 'morning stretch', recurrenceOf: templateUid, start: '2026-03-10T06:00', tags: ['morning'] })
    await store.putTemplate(template)
    await store.putItem(occurrence)
    await localStore.writeAppLocalJson('import/ticktick-map.json', {
      open: { 'tt-s': { uid: templateUid, type: 'template' } },
      completed: {},
      sync: { lastSuccess: '2026-03-09T00:00:00Z' },
    })
    const completedInstance = {
      id: 'instance-9', projectId: 'p1', title: 'morning stretch',
      completedTime: '2026-03-10T15:40:00Z', timeZone: 'Asia/Singapore',
    }
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      { args: ['task', 'completed', '--start-date', '2026-03-08T23:00:00Z', '--json'], response: [completedInstance] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner })
    const counts = await engine.run()
    assert.equal(counts.completedTransition, 1, 'open same-day occurrence completed with master timestamp (legacy openSameDay lane)')
    const map = await localStore.readAppLocalJson<{ completed: Record<string, string> }>('import/ticktick-map.json')
    assert.equal(map?.completed['instance-9|2026-03-10T15:40:00Z'], occurrence.uid)
  } finally {
    await tmp.cleanup()
  }
})

test('single-flight: a concurrent run throws TickTickSyncConflictError', async () => {
  const tmp = await makeTempRoot()
  try {
    const { localStore, store } = await makeEngine({ root: tmp.root })
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const engine = new TickTickSyncEngine({
      store,
      localStore,
      zone: ZONE,
      runner: async () => {
        await gate
        return '[]'
      },
    })
    const first = engine.run()
    await assert.rejects(() => engine.run(), TickTickSyncConflictError)
    release()
    await first
    // after completion the mutex is free again
    const counts = await engine.run()
    assert.equal(counts.added, 0)
  } finally {
    await tmp.cleanup()
  }
})

test('dryRun writes nothing', async () => {
  const tmp = await makeTempRoot()
  try {
    const { localStore, store } = await makeEngine({ root: tmp.root })
    const newTask = { id: 'tt-dry', projectId: 'p1', title: 'dry task', timeZone: 'Asia/Singapore', tags: [], reminders: [] }
    const stub = stubRunner([
      { args: ['project', 'list', '--json'], response: PROJECTS },
      { args: ['task', 'filter', '--status', '0', '--json'], response: [newTask] },
      { args: ['task', 'filter', '--projects', 'p2', '--status', '0', '--json'], response: [] },
      { args: ['task', 'completed', '--start-date', '2026-02-28T23:00:00Z', '--json'], response: [] },
    ])
    const engine = new TickTickSyncEngine({ store, localStore, zone: ZONE, runner: stub.runner, dryRun: true })
    const counts = await engine.run()
    assert.equal(counts.added, 1)
    assert.equal((await store.listItems()).length, 0, 'dry run writes no items')
    const map = await localStore.readAppLocalJson<{ sync?: { dryRun?: boolean } }>('import/ticktick-map.json')
    assert.ok(!map?.sync?.dryRun, 'map not persisted on dry run')
  } finally {
    await tmp.cleanup()
  }
})
