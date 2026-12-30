/**
 * Drain client tests (client-platform spec §7.2–§7.5): topological
 * ordering + cycle deferral, app_local strip + collision guard + orphan
 * relation omission, chunking, simulated `kill -9` mid-drain crash
 * recovery (zero duplicates, zero losses), remap-loss fail-closed and
 * reconciliation, pinned instance_id fail-closed, amend lane, triggers.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fsp } from 'node:fs'
import * as path from 'node:path'

import { LocalStore } from '../src/store.js'
import {
  AppkitError,
  DrainCollisionError,
  InstanceIdMismatchError,
  PlatformHttpError,
  RemapReconciliationError,
} from '../src/errors.js'
import {
  DrainClient,
  assertNoPayloadCollision,
  orderRecordsTopologically,
  stripAppLocal,
  toDrainRecord,
} from '../src/drain.js'
import { CoreClient } from '../src/core.js'
import { ConnectionRegistry } from '../src/connection.js'
import type { DrainRecord } from '../src/types.js'
import {
  makeCoreState,
  makeDrainHandler,
  makeHealthHandler,
  makeTempRoot,
  routeHandlers,
  startMockServer,
  type MockServer,
} from './helpers.js'

interface Harness {
  store: LocalStore
  server: MockServer
  state: ReturnType<typeof makeCoreState>
  registry: ConnectionRegistry
  registryPath: string
  cleanup(): Promise<void>
}

async function makeHarness(opts: { healthInstanceId?: string } = {}): Promise<Harness> {
  const { root, cleanup } = await makeTempRoot()
  const store = await LocalStore.open({ appSlug: 'tada', rootDir: path.join(root, 'store') })
  const state = makeCoreState()
  const server = await startMockServer(
    routeHandlers([
      { url: '/mg/drain', handler: makeDrainHandler(state) },
      { url: '/-/health', handler: makeHealthHandler({ instance_id: opts.healthInstanceId ?? 'inst-fixed' }) },
    ]),
  )
  const registryPath = path.join(root, 'instances.json')
  const registry = new ConnectionRegistry({ configPath: registryPath })
  return {
    store,
    server,
    state,
    registry,
    registryPath,
    cleanup: async () => {
      await server.close()
      await cleanup()
    },
  }
}

function makeClient(
  h: Harness,
  opts: Partial<ConstructorParameters<typeof DrainClient>[0]> & { fetch?: any } = {},
): DrainClient {
  return new DrainClient({
    store: h.store,
    appId: 'tada',
    deviceLabel: 'test-laptop',
    getConnection: async () => h.server.url,
    getApiKey: async () => 'mgk_test_key',
    fetch: globalThis.fetch,
    ...opts,
  })
}

/**
 * Settle wait for the real-timer trigger lanes: `stopPeriodic()` clears
 * future ticks, but a run already IN FLIGHT at the stop completes
 * afterwards — its POST and its onDrainComplete callback land after the
 * stop, so a quiescence snapshot taken before that would race them (the
 * drain.test.ts periodic-stop flake). Poll until the client reports no run
 * in flight (busy is set/cleared synchronously around each run, and with
 * the timer stopped no new run can start) AND the counters have held
 * steady for ~2 interval periods. Throws on timeout so a hung settle fails
 * loudly instead of leaking into the quiescence assertions.
 */
async function waitForDrainSettle(opts: {
  isBusy(): boolean
  posts(): number
  completions(): number
  intervalMs: number
}): Promise<void> {
  const stableMs = 2 * opts.intervalMs
  const deadline = Date.now() + 5000
  let lastPosts = -1
  let lastCompletions = -1
  let stableSince = -1
  for (;;) {
    const posts = opts.posts()
    const completions = opts.completions()
    if (posts !== lastPosts || completions !== lastCompletions) {
      lastPosts = posts
      lastCompletions = completions
      stableSince = Date.now()
    } else if (!opts.isBusy() && Date.now() - stableSince >= stableMs) {
      return
    }
    if (Date.now() > deadline) {
      throw new Error('drain activity did not settle (run in flight or counters still moving)')
    }
    await new Promise((r) => setTimeout(r, 5))
  }
}

// ============================================================================
// Pure helpers: strip / collision / relation rewrite / topological order
// ============================================================================

test('stripAppLocal removes only the app_local namespace', () => {
  const payload = { title: 'x', app_local: { secret: true }, keep: 1 }
  assert.deepEqual(stripAppLocal(payload), { title: 'x', keep: 1 })
  // input untouched
  assert.deepEqual(payload, { title: 'x', app_local: { secret: true }, keep: 1 })
})

test('collision guard rejects drain-owned namespaces locally', () => {
  assert.throws(() => assertNoPayloadCollision('u1', { drain: {} }, 'tada'), DrainCollisionError)
  assert.throws(
    () => assertNoPayloadCollision('u1', { refs: { tada: 'u1', other: 'x' } }, 'tada'),
    (err: DrainCollisionError) => err.code === 'drain_payload_collision' && err.collisionKey === 'refs.tada',
  )
  // other apps' refs are fine; no drain key is fine
  assertNoPayloadCollision('u1', { refs: { other: 'x' } }, 'tada')
  assertNoPayloadCollision('u1', { title: 'plain' }, 'tada')
})

test('toDrainRecord rewrites relations via remap and omits orphans; raw fields untouched', () => {
  const remap = { 'target-1': 'core_target1' }
  const knownInternal = new Set(['pending-1'])
  const record = toDrainRecord(
    {
      internal_uuid: 'src-1',
      type: 'Task',
      payload: {
        title: 'raw stays',
        recurrenceOf: 'target-1',
        relations: [
          { relation_type: 'recurrence_of', target: 'target-1' }, // remapped → global
          { relation_type: 'follows_from', target: 'pending-1' }, // in-batch → stays internal
          { relation_type: 'orphan', target: 'ghost-uid' }, // neither → omitted
          { relation_type: 'global', target: 'core_already' }, // global → passthrough
        ],
      },
      client_created_at: '2026-12-14T00:00:00.000Z',
      client_updated_at: '2026-12-14T01:00:00.000Z',
    },
    { appId: 'tada', remap, knownInternal, op: 'create' },
  )
  assert.equal(record.op, 'create')
  assert.equal(record.payload['recurrenceOf'], 'target-1', 'raw string fields preserved')
  const relations = record.payload['relations'] as any[]
  assert.deepEqual(
    relations.map((r) => r.target),
    ['core_target1', 'pending-1', 'core_already'],
  )
  // all relations orphaned → key omitted entirely
  const empty = toDrainRecord(
    { internal_uuid: 's2', type: 'Task', payload: { relations: [{ target: 'ghost' }] } },
    { appId: 'tada', remap, knownInternal, op: 'create' },
  )
  assert.equal('relations' in empty.payload, false)
})

test('topological order: referenced before referencing, deterministic tie-break, cycle breaks', () => {
  const mk = (uuid: string, targets: string[] = [], createdAt = '2026-12-14T00:00:00Z'): DrainRecord => ({
    internal_uuid: uuid,
    type: 'Task',
    op: 'create',
    payload: {
      relations: targets.map((target) => ({ relation_type: 'rel', target })),
    },
    client_created_at: createdAt,
  })
  // chain: c depends on b, b depends on a → a, b, c
  const chain = orderRecordsTopologically([mk('c', ['b']), mk('b', ['a']), mk('a')])
  assert.deepEqual(chain.map((r) => r.internal_uuid), ['a', 'b', 'c'])

  // tree: z depends on r (recurrence first), plus independent t
  const tree = orderRecordsTopologically([mk('z', ['r']), mk('r'), mk('t')])
  const order = tree.map((r) => r.internal_uuid)
  assert.ok(order.indexOf('r') < order.indexOf('z'))

  // deterministic tie-break by (client_created_at, internal_uuid)
  const tied = orderRecordsTopologically([mk('beta', [], '2026-01-01'), mk('alpha', [], '2026-01-01')])
  assert.deepEqual(tied.map((r) => r.internal_uuid), ['alpha', 'beta'])

  // cycle: x ↔ y → deterministic break, no crash, both present
  const cycle = orderRecordsTopologically([mk('y', ['x']), mk('x', ['y'])])
  assert.deepEqual(
    cycle.map((r) => r.internal_uuid).sort(),
    ['x', 'y'],
  )
})

// ============================================================================
// Integrated drain: ordering, strip, orphan omission over the wire
// ============================================================================

test('drainNow: Recurrence drains before dependent Task; app_local stripped on the wire', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({
      internal_uuid: 'rec-uuid',
      type: 'Recurrence',
      payload: { title: 'daily', rrule: 'FREQ=DAILY', app_local: { series: 'private' } },
    })
    await h.store.putEntity({
      internal_uuid: 'task-uuid',
      type: 'Task',
      payload: {
        title: 'follows the recurrence',
        recurrenceOf: 'rec-uuid',
        relations: [{ relation_type: 'recurrence_of', target: 'rec-uuid' }],
        app_local: { ui: { collapsed: true } },
      },
    })
    const summary = await makeClient(h).drainNow()
    assert.equal(summary.drained, 2)
    assert.equal(summary.duplicates, 0)
    assert.equal(summary.deferred, 0)
    assert.deepEqual(summary.rejected, [])
    assert.equal(summary.batchesSent, 1)
    assert.equal(summary.replayedBatches, 0)
    // topological: recurrence processed first (§7.3)
    assert.deepEqual(h.state.receivedOrder, ['rec-uuid', 'task-uuid'])
    // app_local stripped at the wire (§6.2)
    assert.equal('app_local' in h.state.receivedPayloads.get('rec-uuid'), false)
    assert.equal('app_local' in h.state.receivedPayloads.get('task-uuid'), false)
    // relation remapped in-batch: Task's relation target arrived as the internal uuid
    // (referenced-before-referencing lets Core resolve it via the overlay)
    const taskPayload = h.state.receivedPayloads.get('task-uuid')
    assert.deepEqual(taskPayload.relations, [{ relation_type: 'recurrence_of', target: 'rec-uuid' }])
    // remap persisted at ack time
    const remap = await h.store.getRemap()
    assert.ok(remap['rec-uuid']?.startsWith('core_'))
    assert.ok(remap['task-uuid']?.startsWith('core_'))
    // wire auth
    const drainReq = h.server.requests.find((r) => r.url === '/mg/drain')!
    assert.equal(drainReq.headers['x-api-key'], 'mgk_test_key')
    assert.equal((drainReq.body as any).app_id, 'tada')
    assert.equal((drainReq.body as any).device_label, 'test-laptop')
    assert.ok((drainReq.body as any).batch_id)
  } finally {
    await h.cleanup()
  }
})

test('drainNow: orphan relation target omitted (never defers forever); record still mapped', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({
      internal_uuid: 'orphan-src',
      type: 'Task',
      payload: {
        title: 'ancient ticktick ref',
        followsFrom: 'ghost-from-2024',
        relations: [{ relation_type: 'follows_from', target: 'ghost-from-2024' }],
      },
    })
    const summary = await makeClient(h).drainNow()
    assert.equal(summary.drained, 1)
    assert.equal(summary.deferred, 0)
    const payload = h.state.receivedPayloads.get('orphan-src')
    assert.equal('relations' in payload, false)
    assert.equal(payload.relations, undefined)
    assert.equal(payload['followsFrom'], 'ghost-from-2024')
  } finally {
    await h.cleanup()
  }
})

test('drainNow: payload collisions are rejected locally with ZERO server traffic', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'bad-1', type: 'Task', payload: { drain: { forged: true } } })
    await h.store.putEntity({ internal_uuid: 'bad-2', type: 'Task', payload: { refs: { tada: 'bad-2' } } })
    const client = makeClient(h)
    await assert.rejects(client.drainNow(), DrainCollisionError)
    assert.equal(h.state.drainPostCount, 0)
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Chunking (wire cap 1000)
// ============================================================================

test('drainNow chunks batches to maxBatchSize; capped at the wire max of 1000', async () => {
  const h = await makeHarness()
  try {
    for (let i = 0; i < 1001; i++) {
      await h.store.putEntity({
        internal_uuid: `bulk-${i}`,
        type: 'Task',
        payload: { title: `bulk ${i}` },
      })
    }
    const summary = await makeClient(h).drainNow()
    assert.equal(summary.drained, 1001)
    assert.equal(summary.batchesSent, 2)
    assert.deepEqual(h.state.batchSizes, [1000, 1])
    // a larger client-side setting cannot exceed the wire cap (§7.3)
    const capped = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'k',
      maxBatchSize: 5000,
    })
    assert.equal(capped.maxBatchSize, 1000)
  } finally {
    await h.cleanup()
  }
})

test('drainNow respects a smaller configured maxBatchSize', async () => {
  const h = await makeHarness()
  try {
    for (let i = 0; i < 7; i++) {
      await h.store.putEntity({ internal_uuid: `s-${i}`, type: 'Task', payload: { n: i } })
    }
    const summary = await makeClient(h, { maxBatchSize: 3 }).drainNow()
    assert.equal(summary.drained, 7)
    assert.deepEqual(h.state.batchSizes, [3, 3, 1])
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// §7.5 crash resume — the ratification criterion
// ============================================================================

test('kill -9 mid-drain: replay restores remap with ZERO duplicate mints and ZERO losses', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({
      internal_uuid: 'crash-rec',
      type: 'Recurrence',
      payload: { rrule: 'FREQ=WEEKLY' },
    })
    await h.store.putEntity({
      internal_uuid: 'crash-task',
      type: 'Task',
      payload: {
        relations: [{ relation_type: 'recurrence_of', target: 'crash-rec' }],
      },
    })

    // Crash fetch: the request REACHES the server and is applied, then the
    // process dies before the client persists remap/ack.
    let armed = true
    const crashFetch = async (url: any, init: any) => {
      const res = await fetch(url, init)
      if (armed && String(url).endsWith('/mg/drain')) {
        armed = false
        throw new Error('kill -9 mid-drain (simulated)')
      }
      return res
    }
    const doomed = makeClient(h, { fetch: crashFetch })
    await assert.rejects(doomed.drainNow(), (err: PlatformHttpError) => err.status === 0)
    // Server applied the batch; client persisted nothing.
    assert.equal(h.state.mappings.size, 2)
    assert.deepEqual(Object.keys(await h.store.getRemap()), [])
    const log = await h.store.readDrainLog()
    assert.equal(log.filter((e) => e.state === 'sent').length, 1)
    assert.equal(log.filter((e) => e.state === 'acked').length, 0)
    const globalsBefore = [...h.state.mappings.entries()].sort()

    // Recovery: fresh client against the SAME store.
    const recovered = makeClient(h)
    const summary = await recovered.drainNow()
    assert.equal(summary.replayedBatches, 1)
    assert.equal(summary.duplicates, 2, 'replay returns duplicate (idempotent success)')
    assert.equal(summary.drained, 0, 'no record minted twice')
    assert.equal(summary.deferred, 0)
    assert.deepEqual(summary.rejected, [])
    // Zero duplicate mints: same global uuids, no new counter consumption.
    const globalsAfter = [...h.state.mappings.entries()].sort()
    assert.deepEqual(globalsAfter, globalsBefore)
    assert.deepEqual(Object.keys(await h.store.getRemap()).sort(), ['crash-rec', 'crash-task'])
    const remap = await h.store.getRemap()
    assert.equal(remap['crash-rec'], h.state.mappings.get('crash-rec'))
    assert.equal(remap['crash-task'], h.state.mappings.get('crash-task'))
    // acked entry now on record
    const log2 = await h.store.readDrainLog()
    assert.equal(log2.filter((e) => e.state === 'acked').length, 1)
    assert.equal(log2.filter((e) => e.state === 'sent').length, 1, 'same batch_id replayed, no second sent entry')
  } finally {
    await h.cleanup()
  }
})

test('kill -9 between remap write and ack write: replay merges identical mappings', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'half-ack', type: 'Task', payload: { title: 'x' } })
    // Crash window: server applied; client wrote remap but not the ack.
    let armed = true
    const crashFetch = async (url: any, init: any) => {
      const res = await fetch(url, init)
      if (armed && String(url).endsWith('/mg/drain')) {
        armed = false
        // Persist remap the way the client would have, then "die".
        await h.store.recordRemap(
          Object.fromEntries(h.state.mappings.entries()) as Record<string, string>,
        )
        throw new Error('kill -9 before ack write (simulated)')
      }
      return res
    }
    await assert.rejects(makeClient(h, { fetch: crashFetch }).drainNow())
    assert.deepEqual(Object.keys(await h.store.getRemap()), ['half-ack'])
    const summary = await makeClient(h).drainNow()
    assert.equal(summary.replayedBatches, 1)
    assert.equal(summary.duplicates, 1)
    assert.equal((await h.store.getRemap())['half-ack'], h.state.mappings.get('half-ack'))
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// §7.4 remap-loss: fail closed / reconcile from log / reconcile from Core
// ============================================================================

async function stripGlobalsFromLog(rootStoreFile: string): Promise<void> {
  const logFile = path.join(rootStoreFile, 'drain_log.ndjson')
  const lines = (await fsp.readFile(logFile, 'utf8')).split('\n').filter((l) => l.trim())
  const rewritten = lines.map((l) => {
    const entry = JSON.parse(l)
    if (entry.state === 'acked' && Array.isArray(entry.results)) {
      entry.results = entry.results.map((r: any) => ({
        internal_uuid: r.internal_uuid,
        status: r.status,
        ...(r.reason ? { reason: r.reason } : {}),
        // global_uuid dropped — simulate an old-format log
      }))
    }
    return JSON.stringify(entry)
  })
  await fsp.writeFile(logFile, rewritten.join('\n') + '\n')
}

async function drainOnce(h: Harness): Promise<void> {
  await h.store.putEntity({ internal_uuid: 'lost-1', type: 'Task', payload: { title: 'lost remap' } })
  await makeClient(h).drainNow()
}

test('remap loss + old-format log + failing Core lookup → RemapReconciliationError, no drain POST', async () => {
  const h = await makeHarness()
  try {
    await drainOnce(h)
    const postsBefore = h.state.drainPostCount
    await fsp.rm(path.join(path.join(h.registryPath, '..', 'store'), 'remap.json'))
    await stripGlobalsFromLog(path.join(h.registryPath, '..', 'store'))
    const failingCore = new CoreClient({
      instanceUrl: h.server.url,
      getApiKey: async () => 'k',
      fetch: async () => {
        throw new Error('core is down')
      },
    })
    await assert.rejects(makeClient(h, { core: failingCore }).drainNow(), RemapReconciliationError)
    assert.equal(h.state.drainPostCount, postsBefore, 'refused before sending anything new')
  } finally {
    await h.cleanup()
  }
})

test('remap loss: acked results with global uuids reconcile cleanly from drain_log alone', async () => {
  const h = await makeHarness()
  try {
    await drainOnce(h)
    await fsp.rm(path.join(path.join(h.registryPath, '..', 'store'), 'remap.json'))
    const failingCore = new CoreClient({
      instanceUrl: h.server.url,
      getApiKey: async () => 'k',
      fetch: async () => {
        throw new Error('core is down')
      },
    })
    const summary = await makeClient(h, { core: failingCore }).drainNow()
    assert.equal(summary.drained, 0, 'nothing re-minted')
    const remap = await h.store.getRemap()
    assert.equal(remap['lost-1'], h.state.mappings.get('lost-1'))
  } finally {
    await h.cleanup()
  }
})

test('remap loss: Core-side lookup re-derives the table when the log lacks globals', async () => {
  const h = await makeHarness()
  try {
    await drainOnce(h)
    const storeDir = path.join(h.registryPath, '..', 'store')
    await fsp.rm(path.join(storeDir, 'remap.json'))
    await stripGlobalsFromLog(storeDir)
    // POST /mg query returns the drained entity with its refs.<app_id> mapping.
    h.server.setHandler(
      routeHandlers([
        { url: '/mg/drain', handler: makeDrainHandler(h.state) },
        {
          url: '/mg',
          handler: (_req, res) => {
            res.json(200, {
              ok: true,
              actor: 'agn_x',
              timestamp: 't',
              result: {
                results: [
                  {
                    uuid: h.state.mappings.get('lost-1'),
                    type: 'Task',
                    data: { refs: { tada: 'lost-1' } },
                  },
                ],
              },
            })
          },
        },
      ]),
    )
    const core = new CoreClient({ instanceUrl: h.server.url, getApiKey: async () => 'k' })
    const summary = await makeClient(h, { core }).drainNow()
    assert.equal(summary.drained, 0)
    const remap = await h.store.getRemap()
    assert.equal(remap['lost-1'], h.state.mappings.get('lost-1'))
  } finally {
    await h.cleanup()
  }
})

test('remap loss with no acks at all (fresh log) does not fail closed spuriously', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'fresh-1', type: 'Task', payload: {} })
    const summary = await makeClient(h).drainNow()
    assert.equal(summary.drained, 1)
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// §8.1 pinned instance verification
// ============================================================================

test('pinned instance_id mismatch fails closed BEFORE any drain POST', async () => {
  const h = await makeHarness({ healthInstanceId: 'inst-actual' })
  try {
    await h.store.putEntity({ internal_uuid: 'pin-1', type: 'Task', payload: {} })
    await h.registry.setOverride('tada', { instance_url: h.server.url, instance_id: 'inst-pinned' })
    const summary = await makeClient(h, { registry: h.registry, slug: 'tada' })
      .drainNow()
      .then(() => null)
      .catch((err) => err)
    assert.ok(summary instanceof InstanceIdMismatchError)
    assert.equal((summary as InstanceIdMismatchError).actualInstanceId, 'inst-actual')
    assert.equal((summary as InstanceIdMismatchError).expectedInstanceId, 'inst-pinned')
    assert.equal(h.state.drainPostCount, 0, 'zero drain requests sent')
    // Confirming the new identity unblocks the drain (§8.1 user gesture).
    await h.registry.confirmInstanceId('tada', 'inst-actual')
    const done = await makeClient(h, { registry: h.registry, slug: 'tada' }).drainNow()
    assert.equal(done.drained, 1)
  } finally {
    await h.cleanup()
  }
})

test('matching pinned instance_id drains; no registry → no health pre-flight', async () => {
  const h = await makeHarness({ healthInstanceId: 'inst-fixed' })
  try {
    await h.store.putEntity({ internal_uuid: 'pin-2', type: 'Task', payload: {} })
    await h.registry.setOverride('tada', { instance_url: h.server.url, instance_id: 'inst-fixed' })
    const summary = await makeClient(h, { registry: h.registry, slug: 'tada' }).drainNow()
    assert.equal(summary.drained, 1)
    assert.ok(h.server.requests.some((r) => r.url === '/-/health'))
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Amend lane (§7.3 op:"amend")
// ============================================================================

test('amend path: allowAmend clients amend drained records; undrained amends held back', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'amend-1', type: 'Task', payload: { title: 'before' } })
    await makeClient(h).drainNow()

    const amending = makeClient(h, { allowAmend: true })
    const summary = await amending.drainNow({
      amends: [
        { internal_uuid: 'amend-1', type: 'Task', payload: { title: 'after' } },
        { internal_uuid: 'never-created', type: 'Task', payload: { title: 'held back' } },
      ],
    })
    assert.equal(summary.drained, 1, 'the mapped amend applied')
    assert.equal(summary.rejected.length, 0, 'undrained amend never hit the wire')
    const amendReq = h.server.requests.filter((r) => r.url === '/mg/drain')
    const last = amendReq[amendReq.length - 1].body as any
    assert.equal(last.records.length, 1)
    assert.equal(last.records[0].op, 'amend')
    assert.equal(last.records[0].payload.title, 'after')

    // allowAmend=false refuses amendments outright.
    await assert.rejects(
      makeClient(h).drainNow({
        amends: [{ internal_uuid: 'amend-1', type: 'Task', payload: { title: 'x' } }],
      }),
      (err: AppkitError) => err.code === 'amend_not_allowed',
    )
  } finally {
    await h.cleanup()
  }
})

test('amend for an undrained record is held back, then rides the next run after its create', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'amend-late', type: 'Task', payload: { title: 'v1' } })
    const first = await makeClient(h, { allowAmend: true }).drainNow({
      amends: [{ internal_uuid: 'amend-late', type: 'Task', payload: { title: 'v2' } }],
    })
    // Run 1: the remap snapshot predates the create, so the amend is held
    // back (amend-before-create would be a Core-side reject, §7.3).
    assert.equal(first.drained, 1, 'only the create drained')
    const firstReq = (h.server.requests.filter((r) => r.url === '/mg/drain')[0] as any).body
    assert.equal(firstReq.records.length, 1)
    assert.equal(firstReq.records[0].op, 'create')
    // Run 2: the record is now in remap — the amend applies.
    const second = await makeClient(h, { allowAmend: true }).drainNow({
      amends: [{ internal_uuid: 'amend-late', type: 'Task', payload: { title: 'v2' } }],
    })
    assert.equal(second.drained, 1, 'the amend mapped')
    assert.equal(second.rejected.length, 0)
    const secondReq = (h.server.requests.filter((r) => r.url === '/mg/drain')[1] as any).body
    assert.equal(secondReq.records[0].op, 'amend')
    assert.equal(secondReq.records[0].payload.title, 'v2')
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// HTTP failure posture
// ============================================================================

test('server error leaves the batch unacked for the next run to replay', async () => {
  const h = await makeHarness()
  try {
    h.server.setHandler((_req, res) => res.json(500, { error: { type: 'InfrastructureError', message: 'boom' } }))
    await h.store.putEntity({ internal_uuid: 'err-1', type: 'Task', payload: {} })
    await assert.rejects(
      makeClient(h).drainNow(),
      (err: PlatformHttpError) =>
        err.code === 'platform_http_error' && err.status === 500 && err.errorType === 'InfrastructureError',
    )
    const log = await h.store.readDrainLog()
    assert.equal(log.filter((e) => e.state === 'sent').length, 1)
    assert.equal(log.filter((e) => e.state === 'acked').length, 0)
    // Restore the server; the next run replays the unacked batch.
    h.server.setHandler(
      routeHandlers([
        { url: '/mg/drain', handler: makeDrainHandler(h.state) },
        { url: '/-/health', handler: makeHealthHandler() },
      ]),
    )
    const summary = await makeClient(h).drainNow()
    assert.equal(summary.replayedBatches, 1)
    // The 500 aborted BEFORE the server processed the batch, so the replay
    // mints fresh (mapped) — zero losses is the property under test.
    assert.equal(summary.drained, 1)
    assert.equal(summary.duplicates, 0)
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Triggers (§7.2)
// ============================================================================

test('periodic trigger drains on interval; registration overlap-guarded; stopPeriodic stops', async () => {
  const h = await makeHarness()
  try {
    let completions = 0
    const client = makeClient(h, {
      onDrainComplete: () => {
        completions++
      },
    })
    // Manual trigger + concurrent manual call joins the single in-flight run.
    await h.store.putEntity({ internal_uuid: 'p-1', type: 'Task', payload: { n: 1 } })
    const [a, b] = await Promise.all([client.drainNow(), client.drainNow()])
    assert.equal(a.drained, 1)
    assert.equal(b.drained, 1, 'concurrent caller shares the same run result')
    assert.equal(completions, 1, 'one run, one completion callback')
    assert.equal(h.state.drainPostCount, 1)

    // Periodic trigger: new pending work, short interval, both starts idempotent.
    await h.store.putEntity({ internal_uuid: 'p-2', type: 'Task', payload: { n: 2 } })
    client.startPeriodic(40)
    client.startPeriodic(40)
    await new Promise((r) => setTimeout(r, 160))
    client.stopPeriodic()
    client.stopPeriodic() // idempotent
    assert.ok(completions >= 2, 'periodic run(s) fired')
    // A run already in flight at the stop completes AFTER it — wait for the
    // settle before snapshotting the quiescence baseline, or the
    // 'no drains after stopPeriodic' assertions race that run's own POST
    // + completion callback (the real-timer stopPeriodic flake).
    await waitForDrainSettle({
      isBusy: () => client.busy,
      posts: () => h.state.drainPostCount,
      completions: () => completions,
      intervalMs: 40,
    })
    const postsAtStop = h.state.drainPostCount
    const completionsAtStop = completions

    // Quiescence: after stopPeriodic nothing drains anymore.
    await h.store.putEntity({ internal_uuid: 'p-3', type: 'Task', payload: { n: 3 } })
    await new Promise((r) => setTimeout(r, 140))
    assert.equal(completions, completionsAtStop, 'no drains after stopPeriodic')
    assert.equal(h.state.drainPostCount, postsAtStop)
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Retire lane (§7.3 op:"retire" — the conversion lane, 2026-12-28)
// ============================================================================

test('retire path: drained record retires with an empty payload; fact types refuse locally', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'retire-1', type: 'Task', payload: { title: 'doomed' } })
    await makeClient(h).drainNow()

    const summary = await makeClient(h).drainNow({
      retires: [{ internal_uuid: 'retire-1', type: 'Task', client_updated_at: '2026-12-28T09:00:00.000Z' }],
    })
    assert.equal(summary.drained, 1, 'the mapped retire applied')
    const retireReq = h.server.requests.filter((r) => r.url === '/mg/drain')
    const last = retireReq[retireReq.length - 1].body as any
    assert.equal(last.records.length, 1)
    assert.equal(last.records[0].op, 'retire')
    assert.deepEqual(last.records[0].payload, {}, 'the forget mechanics take no data')
    assert.equal(last.records[0].client_updated_at, '2026-12-28T09:00:00.000Z')

    // Fact types are never retired (immutable soil facts) — loud local
    // failure, zero server traffic.
    const postsBefore = h.state.drainPostCount
    await assert.rejects(
      makeClient(h).drainNow({ retires: [{ internal_uuid: 'evt-x', type: 'Event' }] }),
      (err: AppkitError) => err.code === 'invalid_fact_record',
    )
    assert.equal(h.state.drainPostCount, postsBefore, 'no POST for a rejected queue')
  } finally {
    await h.cleanup()
  }
})

test('retire for an undrained record is held back, then rides the next run after its create', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'retire-late', type: 'Task', payload: { title: 'v1' } })
    const first = await makeClient(h).drainNow({
      retires: [{ internal_uuid: 'retire-late', type: 'Task' }],
    })
    // Run 1: the remap snapshot predates the create, so the retire is held
    // back (retire-before-create would be a Core-side reject). The hold is
    // the documented retry contract — but it is surfaced in the summary,
    // never silent (a caller that treats its queue as consumed would
    // otherwise lose the conversion invisibly).
    assert.equal(first.drained, 1, 'only the create drained')
    assert.equal(first.retiresHeldBack, 1, 'the hold-back lands in the summary')
    const firstReq = (h.server.requests.filter((r) => r.url === '/mg/drain')[0] as any).body
    assert.equal(firstReq.records.length, 1)
    assert.equal(firstReq.records[0].op, 'create')
    // Run 2: the record is now in remap — the retire applies.
    const second = await makeClient(h).drainNow({
      retires: [{ internal_uuid: 'retire-late', type: 'Task' }],
    })
    assert.equal(second.drained, 1, 'the retire mapped')
    assert.equal(second.rejected.length, 0)
    assert.equal(second.retiresHeldBack, 0, 'nothing held back this run')
    const secondReq = (h.server.requests.filter((r) => r.url === '/mg/drain')[1] as any).body
    assert.equal(secondReq.records[0].op, 'retire')
  } finally {
    await h.cleanup()
  }
})

test('conversion wire order: the fact pair drains BEFORE the retire (task.yaml RESOLUTION contract)', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'order-1', type: 'Task', payload: { title: 'done me' } })
    await makeClient(h).drainNow()
    const postsAfterCreate = h.state.drainPostCount

    // The conversion run: the Event fact (from the fact source) + the retire.
    const converting = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'mgk_test_key',
      fetch: globalThis.fetch,
      factSource: {
        collect: async () => [
          {
            internal_uuid: 'order-1::2026-12-28',
            type: 'Event',
            op: 'create',
            payload: { data: { source_id: 'order-1', title: 'done me' }, metadata: { status: 'completed' } },
          },
        ],
      },
    })
    await converting.drainNow({
      retires: [{ internal_uuid: 'order-1', type: 'Task', client_updated_at: '2026-12-28T09:00:00.000Z' }],
    })
    assert.equal(h.state.drainPostCount, postsAfterCreate + 1, 'one batch carries both')
    // receivedOrder accumulates across runs — judge only this run's slice.
    assert.deepEqual(
      h.state.receivedOrder.slice(postsAfterCreate * 1),
      ['order-1::2026-12-28', 'order-1'],
      'fact BEFORE retire',
    )
  } finally {
    await h.cleanup()
  }
})

test('same-record amend + retire in one run: the amend drains first (edit lands before the conversion)', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'both-1', type: 'Task', payload: { title: 'v1' } })
    await makeClient(h).drainNow()
    const postsAfterCreate = h.state.drainPostCount

    await makeClient(h, { allowAmend: true }).drainNow({
      amends: [{ internal_uuid: 'both-1', type: 'Task', payload: { title: 'v2' } }],
      retires: [{ internal_uuid: 'both-1', type: 'Task', client_updated_at: '2026-12-28T09:00:00.000Z' }],
    })
    assert.equal(h.state.drainPostCount, postsAfterCreate + 1)
    const last = (h.server.requests.filter((r) => r.url === '/mg/drain') as any[]).at(-1).body
    assert.equal(last.records.length, 2)
    assert.equal(last.records[0].op, 'amend', "the amend (no client_created_at) sorts before the timestamped retire")
    assert.equal(last.records[1].op, 'retire')
  } finally {
    await h.cleanup()
  }
})
