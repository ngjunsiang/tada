/**
 * Slice 5.1c C4 — the Core-era flip on the desktop: flip.json boot posture
 * (absent = pre-flip read-only, present = optimistic + queued redrain), the
 * redrain amend queue, the controller's amend-feeding drain runs, the
 * post-flip cache-refresh re-pull (paging ≤100, remap-merge, keep-local on
 * failure), and the flip tooling's gate math against FIXTURE scratch stores
 * under ~/.cache (absolute paths, cleaned in their own commands).
 */

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'

import type { Item } from '@tada/core'
import { DrainedRecordReadOnlyError, LocalStore, type StoredEntityRecord } from '@memogarden/appkit'
import { dispatch, type Ctx } from '@tada/core'

import { readFlipState, FLIP_FILE } from '../src/flip-state.js'
import { RedrainAmendQueue, REDRAIN_FILE } from '../src/redrain.js'
import { CacheRefresher } from '../src/cache-refresh.js'
import { TadaAppkitStore } from '../src/tada-store.js'
import { TadaElectronController } from '../src/controller.js'
import { makeItem, makeUid } from './helpers.js'
import {
  executeFlip,
  expectedFactUuids,
  renderEvidence,
  verifyFlipGate,
} from '../../../scripts/flip-tada.mjs'

const CTX: Ctx = { zone: 'Asia/Singapore', now: '2026-03-05T09:00' }

/** Fixture store roots live under ~/.cache (absolute paths, own cleanup). */
async function makeCacheFixture(prefix: string): Promise<{ root: string; cleanup(): Promise<void> }> {
  const base = path.join(process.env.HOME ?? os.homedir(), '.cache', 'tada-c4-flip-tests')
  await fsp.mkdir(base, { recursive: true })
  const root = await fsp.mkdtemp(path.join(base, `${prefix}-`))
  return {
    root,
    cleanup: async () => {
      await fsp.rm(root, { recursive: true, force: true })
    },
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function appendNdjson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.appendFile(file, `${JSON.stringify(value)}\n`, 'utf8')
}

/** A drained fixture store: one Task entity with remap + acked clean drain
 *  log + one snapshot day fully covered by the cursor. */
async function writeDrainedFixture(storeRoot: string, uid: string, opts: { notes?: string } = {}) {
  const payload = {
    source_id: uid,
    title: 'drained item',
    kind: 'task',
    status: 'confirmed',
    start_at: '2026-03-04T01:00:00.000Z',
    duration: null,
    time_zone: 'Asia/Singapore',
    appear_after: null,
    notify: null,
    focus: null,
    tags: [],
    recurrence_of: null,
    follows_from: null,
    app_local: { raw: makeItem({ uid, title: 'drained item', start: '2026-03-04T09:00', duration: 'PT1H' }) },
  }
  const record: StoredEntityRecord = {
    internal_uuid: uid,
    type: 'Task',
    payload,
    client_created_at: '2026-03-01T00:00:00.000Z',
    client_updated_at: '2026-03-04T02:00:00.000Z',
    revision: 2,
  }
  await writeJson(path.join(storeRoot, 'entities', 'Task', `${uid}.json`), record)
  await writeJson(path.join(storeRoot, 'store.json'), {
    schema_version: 1,
    app_slug: 'tada',
    instance_id: 'inst-1',
    uuid_seed: 1,
    created_at: '2026-03-01T00:00:00Z',
  })
  await writeJson(path.join(storeRoot, 'remap.json'), { [uid]: `core_${uid.slice(0, 8)}` })
  await appendNdjson(path.join(storeRoot, 'drain_log.ndjson'), {
    batch_id: 'b1',
    state: 'acked',
    results: [
      { internal_uuid: uid, status: 'mapped', global_uuid: `core_${uid.slice(0, 8)}` },
      { internal_uuid: `${uid}::2026-03-04`, status: 'mapped', global_uuid: 'soil_fact1' },
    ],
    ts: '2026-03-05T00:00:00Z',
  })
  await writeJson(path.join(storeRoot, 'app_local', 'snapshots', '2026-03-04.json'), {
    date: '2026-03-04',
    timeZone: 'Asia/Singapore',
    entries: [
      {
        uid,
        kind: 'task',
        title: 'drained item',
        outcome: 'done',
        at: '2026-03-04T10:00',
        tags: [],
        ...(opts.notes ? { notes: opts.notes } : {}),
        start: '2026-03-04T09:00',
        duration: 'PT1H',
      },
    ],
  })
  // terminal feeder state: last_day strictly past the newest snapshot day
  await writeJson(path.join(storeRoot, 'app_local', 'drain-facts-cursor.json'), {
    last_day: '2026-03-05',
    boundary: {},
  })
  return { payload, record }
}

/** A scratch /mg mock for the tooling's Core fact query (ephemeral port). */
function startMockCore(expectedFacts: string[]): Promise<{ url: string; close(): Promise<void>; queries: string[] }> {
  const queries: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => {
      body += c
    })
    req.on('end', () => {
      queries.push(body)
      const parsed = JSON.parse(body) as { op?: string; target_type?: string }
      if (req.url !== '/mg' || parsed.op !== 'query' || parsed.target_type !== 'fact') {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            results: expectedFacts.map((internal) => ({
              uuid: `soil_${internal.slice(0, 8)}`,
              metadata: { source: 'tada', day: '2026-03-04', refs: { tada: internal } },
            })),
            total: expectedFacts.length,
            start_index: 0,
            count: expectedFacts.length,
          },
        }),
      )
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        queries,
        close: async () => {
          await new Promise<void>((r) => server.close(() => r()))
        },
      })
    })
  })
}

// ============================================================================
// flip-state.ts
// ============================================================================

test('readFlipState: absent → null (exactly the pre-flip posture)', async () => {
  const tmp = await makeCacheFixture('flipstate-absent')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    assert.equal(await readFlipState(localStore), null)
  } finally {
    await tmp.cleanup()
  }
})

test('readFlipState: the tooling-written shape parses; malformed treats as ABSENT (fail-safe)', async () => {
  const tmp = await makeCacheFixture('flipstate-shapes')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    await localStore.writeAppLocalJson(FLIP_FILE, {
      flipped_at: '2026-12-15T00:00:00.000Z',
      gate: { pending: 0, deferred: 0, snapshot_facts: 12 },
      tool_version: 'flip-tada/1.0.0 (slice 5.1c C4)',
    })
    const state = await readFlipState(localStore)
    assert.ok(state, 'valid flip.json parses')
    assert.equal(state?.gate.pending, 0)
    assert.equal(state?.gate.snapshot_facts, 12)
    // hand-mangled shapes are treated as ABSENT — the read-only safe default
    await localStore.writeAppLocalJson(FLIP_FILE, { flipped_at: 'x' })
    assert.equal(await readFlipState(localStore), null, 'malformed (missing gate) reads as absent')
    await localStore.writeAppLocalJson(FLIP_FILE, {
      flipped_at: '2026-12-15T00:00:00.000Z',
      gate: { pending: 'zero', deferred: 0, snapshot_facts: 1 },
      tool_version: 'v',
    })
    assert.equal(await readFlipState(localStore), null, 'non-numeric gate fields read as absent')
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// TadaAppkitStore post-flip mode
// ============================================================================

test('post-flip: a drained-record edit applies optimistically + queues a full-mirror redrain amend', async () => {
  const tmp = await makeCacheFixture('store-postflip')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue.load()
    const store = new TadaAppkitStore({ localStore, zone: 'Asia/Singapore', postFlip: true, redrainQueue: queue })
    const before = await localStore.getEntity('Task', uid)
    assert.ok(before)

    const edited: Item = { ...makeItem({ uid, title: 'drained item', start: '2026-03-04T09:00', duration: 'PT1H' }), title: 'renamed locally', updatedAt: '2026-03-05T09:00' }
    await store.putItem(edited) // PRE-flip this throws DrainedRecordReadOnlyError offline

    // optimistic local apply: the record is updated, revision bumped, remap untouched
    const after = await localStore.getEntity('Task', uid)
    assert.equal(after?.payload['title'], 'renamed locally')
    assert.equal((after?.revision ?? 0), (before?.revision ?? 0) + 1)
    assert.equal((await localStore.getGlobalUuid(uid)), `core_${uid.slice(0, 8)}`, 'remap untouched')

    // the queued amend: full-mirror payload, app_local STRIPPED, addressed by internal uuid
    assert.equal(queue.size, 1)
    const batch = await queue.takeAll()
    assert.equal(batch.retires.length, 0, 'an edit is not a conversion — no retire')
    const amends = batch.amends
    assert.equal(amends[0].internal_uuid, uid)
    assert.equal(amends[0].type, 'Task')
    assert.equal(amends[0].payload['title'], 'renamed locally')
    assert.equal('app_local' in amends[0].payload, false, 'app_local never rides the wire')
  } finally {
    await tmp.cleanup()
  }
})

test('pre-flip (flip.json absent): the same edit fails closed exactly as today', async () => {
  const tmp = await makeCacheFixture('store-preflip')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const store = new TadaAppkitStore({ localStore, zone: 'Asia/Singapore', getCoreClient: () => null })
    const edited = makeItem({ uid, title: 'renamed locally' })
    await assert.rejects(store.putItem(edited), DrainedRecordReadOnlyError)
    const after = await localStore.getEntity('Task', uid)
    assert.equal(after?.payload['title'], 'drained item', 'the drained copy is never mutated')
  } finally {
    await tmp.cleanup()
  }
})

test('TadaAppkitStore postFlip without a queue refuses at construction (fail loud)', () => {
  assert.throws(() => new TadaAppkitStore({ localStore: {} as never, postFlip: true }), /redrainQueue/)
})

// ============================================================================
// RedrainAmendQueue
// ============================================================================

test('redrain queue: dedupe per record, persisted across load, take/restore discipline', async () => {
  const tmp = await makeCacheFixture('redrain-queue')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue.push({ internal_uuid: 'a', type: 'Task', payload: { title: 'v1' } })
    await queue.push({ internal_uuid: 'a', type: 'Task', payload: { title: 'v2' } }) // replaces (full mirror)
    await queue.push({ internal_uuid: 'b', type: 'Task', payload: { title: 'other' } })
    assert.equal(queue.size, 2)
    // persistence: a fresh queue instance loads from app_local/redrain-amends.json
    const fresh = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await fresh.load(), 2)
    const taken = await fresh.takeAll()
    assert.deepEqual(taken.amends.map((a) => a.internal_uuid), ['a', 'b'])
    assert.equal(taken.amends[0].payload['title'], 'v2')
    assert.equal(fresh.size, 0)
    assert.ok(fs.existsSync(path.join(tmp.root, 'app_local', REDRAIN_FILE)))
    // a thrown run restores the taken entries
    await fresh.restore(taken)
    assert.equal(fresh.size, 2)
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// Controller: amend-feeding drain runs
// ============================================================================

test('controller drainNowNonBlocking feeds queued amends and restores them on a thrown run', async () => {
  const tmp = await makeCacheFixture('controller-amends')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue.push({ internal_uuid: 'amend-1', type: 'Task', payload: { title: 'x' } })
    const seen: Array<unknown> = []
    let throwNext = false
    const drainCalls: Array<unknown> = []
    const drainClient = {
      drainNow: async (opts?: unknown) => {
        drainCalls.push(opts)
        seen.push(opts)
        if (throwNext) throw new Error('wire down')
        return { drained: 0, duplicates: 0, deferred: 0, rejected: [], batchesSent: 0, replayedBatches: 0 }
      },
      get busy() {
        return false
      },
      startPeriodic() {},
      stopPeriodic() {},
    }
    const controller = new TadaElectronController({
      localStore,
      tadaStore: {} as never,
      cachedStore: { writes: 0 } as never,
      registry: { resolveInstance: async () => null } as never,
      credentials: { backendName: () => 'test' } as never,
      enrollment: {} as never,
      getCoreClient: () => null,
      drainClient: drainClient as never,
      notifications: { start() {}, stop() {}, getStatus: async () => ({}), setEnabled: async () => {}, sweepNow: async () => ({ fired: 0, retracted: 0 }), getActiveTags: () => [] } as never,
      ticktick: { run: async () => ({}) } as never,
      drainIntervalMs: 0,
      redrainQueue: queue,
    })
    await controller.prepare()
    controller.drainNowNonBlocking()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(drainCalls.length, 1)
    assert.deepEqual((drainCalls[0] as { amends: unknown[] }).amends.map((a) => (a as { internal_uuid: string }).internal_uuid), ['amend-1'])
    assert.equal(queue.size, 0, 'consumed on a successful run')
    // a thrown run restores
    throwNext = true
    await queue.push({ internal_uuid: 'amend-2', type: 'Task', payload: { title: 'y' } })
    controller.drainNowNonBlocking()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(queue.size >= 1, 'the thrown run restored its amends')
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// CacheRefresher (post-flip re-pull)
// ============================================================================

test('cache-refresh: remapped rows merge (app_local preserved, refs/drain stripped, Core wins), paging ≤100', async () => {
  const tmp = await makeCacheFixture('cache-refresh')
  try {
    const uid = makeUid()
    const { payload } = await writeDrainedFixture(tmp.root, uid)
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queries: Array<Record<string, unknown>> = []
    const coreRow = {
      uuid: `core_${uid.slice(0, 8)}`,
      type: 'Task',
      data: {
        ...payload,
        title: 'CORE TRUTH TITLE', // Core's canonical value overlays the local copy
        refs: { tada: uid }, // drain-owned namespace — must NOT land in the §6 payload
        drain: { device_label: 'tada-electron' },
      },
    }
    const refresher = new CacheRefresher({
      localStore,
      appId: 'tada',
      entityTypes: ['Task', 'Recurrence'],
      pageSize: 100,
      core: {
        query: async (opts) => {
          queries.push(opts as Record<string, unknown>)
          if (opts.type === 'Task') {
            // force pagination: 100 rows page 1 (incl. our row) + 1-row page 2
            const page1 = Array.from({ length: 100 }, () => coreRow)
            return { results: queries.length === 1 ? page1 : [coreRow], total: 101, start_index: 0, count: 100 }
          }
          return { results: [], total: 0, start_index: 0, count: 0 }
        },
      },
    })
    const summary = await refresher.refresh()
    assert.equal(summary.updated, 101) // 100 on page 1 + the 1-row short page 2
    assert.ok(summary.failures.length === 0, JSON.stringify(summary.failures))
    const after = await localStore.getEntity('Task', uid)
    assert.equal(after?.payload['title'], 'CORE TRUTH TITLE')
    const raw = (after?.payload as { app_local?: { raw?: Item } })['app_local']
    assert.ok(raw?.raw, 'the lossless app_local.raw carrier survives the refresh')
    assert.equal('refs' in (after?.payload ?? {}), false, 'refs never enters the §6 payload')
    assert.equal('drain' in (after?.payload ?? {}), false, 'drain never enters the §6 payload')
    // every request respects the api page cap
    for (const q of queries) assert.ok((q['count'] as number) <= 100)
    assert.ok(queries.length >= 3, `paged: ${JSON.stringify(queries.map((q) => [q['type'], q['start_index']]))}`)
  } finally {
    await tmp.cleanup()
  }
})

test('cache-refresh: foreign refs, missing local files, and query failures degrade to keep-local', async () => {
  const tmp = await makeCacheFixture('cache-refresh-degrade')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const foreignUid = makeUid() // drained on another device; not in the local remap
    const refresher = new CacheRefresher({
      localStore,
      appId: 'tada',
      entityTypes: ['Task', 'Recurrence'],
      core: {
        query: async (opts) => {
          if (opts.type === 'Task' && opts.start_index === 0) {
            return {
              results: [
                { uuid: 'core_x', type: 'Task', data: { title: 'no ref at all' } }, // malformed → skippedMalformed
                { uuid: 'core_y', type: 'Task', data: { title: 'foreign', refs: { tada: foreignUid } } }, // foreign
                { uuid: 'core_z', type: 'Task', data: { title: 'remapped-but-no-local-file', refs: { tada: 'ghost-uid' } } }, // ghost-uid not in remap → foreign
                { uuid: 'core_w', type: 'Task', data: { title: 'will-apply', refs: { tada: uid } } },
              ],
              total: 4,
              start_index: 0,
              count: 4,
            }
          }
          throw new Error('Recurrence query explodes')
        },
      },
    })
    const summary = await refresher.refresh()
    assert.equal(summary.updated, 1)
    assert.equal(summary.skippedMalformed, 1)
    assert.equal(summary.skippedForeign, 2)
    assert.ok(summary.failures.length === 1, 'the type failure is recorded, never thrown')
    const after = await localStore.getEntity('Task', uid)
    assert.equal(after?.payload['title'], 'will-apply')
    // a fully failing wire changes NOTHING locally
    const allFail = new CacheRefresher({
      localStore,
      appId: 'tada',
      entityTypes: ['Task'],
      core: { query: async () => { throw new Error('platform down') } },
    })
    const s2 = await allFail.refresh()
    assert.deepEqual(s2.updated, 0)
    assert.equal(s2.failures.length, 1)
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// The flip tooling — gate math against fixture stores under ~/.cache
// ============================================================================

test('verifyFlipGate: PASS on a fully-drained fixture (pending 0, deferred 0, cursor past, Core facts equal)', async () => {
  const tmp = await makeCacheFixture('tool-pass')
  const core = await startMockCore([`${'x'}::placeholder`])
  core.queries.length = 0
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const facts = expectedFactUuids([
      { day: '2026-03-04', uid, outcome: 'done', notes: '' },
    ])
    // swap the mock's answer for the real expected set
    core.close()
    const core2 = await startMockCore([...facts])
    const result = await verifyFlipGate({
      storeRoot: tmp.root,
      appId: 'tada',
      coreUrl: core2.url,
      apiKey: 'test-key',
    })
    assert.equal(result.ok, true, renderEvidence(result))
    assert.equal(result.evidence.checks.pending.count, 0)
    assert.equal(result.evidence.checks.deferred.count, 0)
    assert.equal(result.evidence.checks.coreFacts.missing, 0)
    assert.equal(result.evidence.checks.coreFacts.extra, 0)
    await core2.close()
  } finally {
    await tmp.cleanup()
  }
})

test('verifyFlipGate: each failing half fails the gate (pending, deferred, cursor, core mismatch, missing creds)', async () => {
  const core = await startMockCore([])
  try {
    // pending > 0
    const tmpPending = await makeCacheFixture('tool-pending')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpPending.root, uid)
      await writeJson(path.join(tmpPending.root, 'entities', 'Task', 'undrained-one.json'), {
        internal_uuid: 'undrained-one',
        type: 'Task',
        payload: { source_id: 'undrained-one' },
        revision: 1,
      })
      const result = await verifyFlipGate({ storeRoot: tmpPending.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(result.ok, false)
      assert.equal(result.evidence.checks.pending.count, 1)
    } finally {
      await tmpPending.cleanup()
    }

    // deferred > 0 (last acked batch carries a deferral)
    const tmpDeferred = await makeCacheFixture('tool-deferred')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpDeferred.root, uid)
      await fsp.rm(path.join(tmpDeferred.root, 'drain_log.ndjson'))
      await appendNdjson(path.join(tmpDeferred.root, 'drain_log.ndjson'), {
        batch_id: 'b-def',
        state: 'acked',
        results: [{ internal_uuid: uid, status: 'deferred', reason: 'relation target not yet drained' }],
        ts: '2026-03-05T00:00:00Z',
      })
      const result = await verifyFlipGate({ storeRoot: tmpDeferred.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(result.ok, false)
      assert.equal(result.evidence.checks.deferred.count, 1)
    } finally {
      await tmpDeferred.cleanup()
    }

    // cursor short of the newest day
    const tmpCursor = await makeCacheFixture('tool-cursor')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpCursor.root, uid)
      await writeJson(path.join(tmpCursor.root, 'app_local', 'drain-facts-cursor.json'), {
        last_day: '2026-03-04',
        boundary: {},
      })
      const result = await verifyFlipGate({ storeRoot: tmpCursor.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(result.ok, false)
      assert.match(result.evidence.checks.cursorFrontier.detail, /has not covered/)
    } finally {
      await tmpCursor.cleanup()
    }

    // Core fact set mismatch (Core holds none)
    const tmpFacts = await makeCacheFixture('tool-facts')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpFacts.root, uid)
      const result = await verifyFlipGate({ storeRoot: tmpFacts.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(result.ok, false)
      assert.equal(result.evidence.checks.coreFacts.missing, 1)
      assert.equal(result.evidence.checks.coreFacts.extra, 0)
    } finally {
      await tmpFacts.cleanup()
    }

    // missing creds: the gate refuses to pass without the Core check
    const tmpCreds = await makeCacheFixture('tool-creds')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpCreds.root, uid)
      const result = await verifyFlipGate({ storeRoot: tmpCreds.root, appId: 'tada' })
      assert.equal(result.ok, false)
      assert.match(result.error ?? '', /--core-url/)
    } finally {
      await tmpCreds.cleanup()
    }
  } finally {
    await core.close()
  }
})

test('verifyFlipGate: refuses on a missing store, an unacked drain in flight, and an already-flipped store', async () => {
  const core = await startMockCore([])
  try {
    const result = await verifyFlipGate({ storeRoot: '/home/kureshii/.cache/tada-c4-flip-tests/does-not-exist', appId: 'tada', coreUrl: core.url, apiKey: 'k' })
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /store\.json is missing/)

    const tmpInFlight = await makeCacheFixture('tool-inflight')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpInFlight.root, uid)
      await appendNdjson(path.join(tmpInFlight.root, 'drain_log.ndjson'), {
        batch_id: 'b-unacked',
        state: 'sent',
        records: [],
        ts: '2026-03-05T01:00:00Z',
      })
      const r = await verifyFlipGate({ storeRoot: tmpInFlight.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(r.ok, false)
      assert.match(r.error ?? '', /unacked drain batch/)
    } finally {
      await tmpInFlight.cleanup()
    }

    const tmpFlipped = await makeCacheFixture('tool-already')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpFlipped.root, uid)
      await writeJson(path.join(tmpFlipped.root, 'app_local', FLIP_FILE), {
        flipped_at: '2026-12-15T00:00:00Z',
        gate: { pending: 0, deferred: 0, snapshot_facts: 1 },
        tool_version: 'x',
      })
      const r = await verifyFlipGate({ storeRoot: tmpFlipped.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(r.ok, false)
      assert.match(r.error ?? '', /ONE-WAY/)
    } finally {
      await tmpFlipped.cleanup()
    }
  } finally {
    await core.close()
  }
})

test('verifyFlipGate: a stale sent line superseded by an appended acked line is NOT in-flight (crash-resume append shape, slice 5.1c C5)', async () => {
  const core = await startMockCore([])
  try {
    const tmp = await makeCacheFixture('tool-append-ack')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmp.root, uid)
      // The crash-resume shape: the original `sent` line is never rewritten —
      // the replay's ack lands as a NEW line with the same batch_id. The gate
      // must judge by the batch's LATEST line, not count bare sent lines.
      await appendNdjson(path.join(tmp.root, 'drain_log.ndjson'), {
        batch_id: 'b1',
        state: 'sent',
        records: [],
        ts: '2026-03-05T00:59:00Z',
      })
      await appendNdjson(path.join(tmp.root, 'drain_log.ndjson'), {
        batch_id: 'b1',
        state: 'acked',
        results: [{ internal_uuid: uid, status: 'duplicate', global_uuid: `core_${uid.slice(0, 8)}` }],
        ts: '2026-03-05T01:00:00Z',
      })
      const r = await verifyFlipGate({ storeRoot: tmp.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.doesNotMatch(r.error ?? '', /unacked drain batch/)
      // A batch whose LAST line really is sent still refuses.
      await appendNdjson(path.join(tmp.root, 'drain_log.ndjson'), {
        batch_id: 'b-late',
        state: 'sent',
        records: [],
        ts: '2026-03-05T01:01:00Z',
      })
      const r2 = await verifyFlipGate({ storeRoot: tmp.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.match(r2.error ?? '', /unacked drain batch/)
    } finally {
      await tmp.cleanup()
    }
  } finally {
    await core.close()
  }
})

test('executeFlip: writes the flip state only when the gate passes in the same call; one-way afterwards', async () => {
  const factsUid = makeUid()
  const core = await startMockCore([])
  try {
    const tmpFail = await makeCacheFixture('exec-fail')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpFail.root, uid)
      await writeJson(path.join(tmpFail.root, 'entities', 'Task', 'undrained.json'), {
        internal_uuid: 'undrained',
        type: 'Task',
        payload: {},
        revision: 1,
      })
      const failed = await executeFlip({ storeRoot: tmpFail.root, appId: 'tada', coreUrl: core.url, apiKey: 'k' })
      assert.equal(failed.ok, false)
      assert.equal(fs.existsSync(path.join(tmpFail.root, 'app_local', FLIP_FILE)), false, 'no flip file on a failed gate')
    } finally {
      await tmpFail.cleanup()
    }

    const tmpPass = await makeCacheFixture('exec-pass')
    try {
      const uid = makeUid()
      await writeDrainedFixture(tmpPass.root, uid)
      core.close()
      const core2 = await startMockCore([...expectedFactUuids([{ day: '2026-03-04', uid, outcome: 'done', notes: '' }])])
      const flipped = await executeFlip({ storeRoot: tmpPass.root, appId: 'tada', coreUrl: core2.url, apiKey: 'k' })
      assert.equal(flipped.ok, true)
      assert.equal(flipped.flipState?.gate.pending, 0)
      assert.equal(flipped.flipState?.gate.deferred, 0)
      assert.ok(String(flipped.flipState?.tool_version).startsWith('flip-tada/'))
      const onDisk = JSON.parse(await fsp.readFile(path.join(tmpPass.root, 'app_local', FLIP_FILE), 'utf8'))
      assert.equal(onDisk.gate.snapshot_facts, 1)
      // one-way: a second executeFlip refuses (the verify inside sees flip.json)
      const again = await executeFlip({ storeRoot: tmpPass.root, appId: 'tada', coreUrl: core2.url, apiKey: 'k' })
      assert.equal(again.ok, false)
      await core2.close()
    } finally {
      await tmpPass.cleanup()
    }
  } finally {
    await core.close()
  }
})
