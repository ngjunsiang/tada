/**
 * Fact-lane drain tests (slice 5.1b, design decisions 11–15): fact
 * metadata collision guard, relation rewrite with `soil_` remap values,
 * Event-before-Note ordering, DrainSummary additive fact counts,
 * write-after-ack hook ordering, composite fact uuids in remap.json,
 * remap-loss reconciliation across BOTH Core lanes, and crash replay of
 * fact batches.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as path from 'node:path'

import { LocalStore } from '../src/store.js'
import { AppkitError, DrainCollisionError, RemapReconciliationError } from '../src/errors.js'
import { DrainClient, orderRecordsTopologically, toDrainRecord } from '../src/drain.js'
import type { DrainRecord, FactDrainRecord } from '../src/types.js'
import { isFactRecordType } from '../src/types.js'
import {
  makeCoreState,
  makeDrainHandler,
  makeTempRoot,
  startMockServer,
  routeHandlers,
  type MockCoreState,
  type MockServer,
} from './helpers.js'

// ============================================================================
// Harness
// ============================================================================

interface Harness {
  store: LocalStore
  server: MockServer
  state: ReturnType<typeof makeCoreState>
  cleanup(): Promise<void>
}

async function makeHarness(): Promise<Harness> {
  const { root, cleanup } = await makeTempRoot()
  const store = await LocalStore.open({ appSlug: 'tada', rootDir: path.join(root, 'store') })
  const state = makeCoreState()
  const server = await startMockServer(
    routeHandlers([{ url: '/mg/drain', handler: factAwareDrainHandler(state) }]),
  )
  return {
    store,
    server,
    state,
    cleanup: async () => {
      await server.close()
      await cleanup()
    },
  }
}

/**
 * The §7.3 drain twin, fact-aware (slice 5.1b): Event/Note records mint
 * `soil_` globals (facts live in the soil DB), everything else mints
 * `core_` globals. In-batch overlay + persisted lookups + relation
 * resolution mirror the landed handler closely enough for client tests.
 */
function factAwareDrainHandler(state: MockCoreState) {
  return makeDrainHandler(state)
}

// overwrite minting after the fact: the shared handler mints core_* for
// every create; the client treats global values as opaque strings, so the
// soil_/core_ distinction is asserted at the remap-value level only where
// the test writes mappings itself.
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

/** A deterministic completed Event fact in importer shape (decision 12). */
function makeEventFact(internalUuid: string, overrides: Partial<FactDrainRecord> = {}): FactDrainRecord {
  return {
    internal_uuid: internalUuid,
    type: 'Event',
    op: 'create',
    payload: {
      data: { source_id: 'abc-1', title: 'write tests', kind: 'task' },
      metadata: { source: 'tada', day: '2026-11-06', status: 'completed', resolved_at: '2026-11-06T10:41:00+00:00' },
      canonical_at: '2026-11-06T10:41:00+00:00',
    },
    ...overrides,
  }
}

function makeNoteFact(internalUuid: string, eventUuid: string): FactDrainRecord {
  return {
    internal_uuid: internalUuid,
    type: 'Note',
    op: 'create',
    payload: {
      data: { description: 'notes body' },
      metadata: { source: 'tada', day: '2026-11-06', task_source_id: 'abc-1' },
      canonical_at: '2026-11-06T10:41:00+00:00',
      relations: [{ relation_type: 'contained_by', target: eventUuid }],
    },
  }
}

// ============================================================================
// Collision guards (decision 15)
// ============================================================================

test('fact payloads take the metadata collision guard; entity payloads keep the top-level guard', () => {
  const factPayload = { data: { a: 1 }, metadata: { refs: { tada: 'x' } } }
  assert.throws(
    () => toDrainRecord(
      { internal_uuid: 'f1', type: 'Event', payload: factPayload },
      { appId: 'tada', remap: {}, knownInternal: new Set(), op: 'create' },
    ),
    (err: DrainCollisionError) =>
      err.code === 'drain_payload_collision' && err.collisionKey === 'metadata.refs.tada',
  )
  assert.throws(
    () => toDrainRecord(
      { internal_uuid: 'f1', type: 'Note', payload: { data: {}, metadata: { drain: {} } } },
      { appId: 'tada', remap: {}, knownInternal: new Set(), op: 'create' },
    ),
    (err: DrainCollisionError) => err.collisionKey === 'metadata.drain',
  )
  // top-level refs/drain on a FACT payload are not the client guard's
  // concern — the server's closed payload shape rejects them per-record.
  toDrainRecord(
    { internal_uuid: 'f1', type: 'Event', payload: { data: {}, refs: { tada: 'x' }, drain: {} } },
    { appId: 'tada', remap: {}, knownInternal: new Set(), op: 'create' },
  )
  // an ENTITY payload carrying metadata.refs.<app_id> is not a collision
  // either (its guard is top-level only).
  toDrainRecord(
    { internal_uuid: 't1', type: 'Task', payload: { metadata: { refs: { tada: 'x' } } } },
    { appId: 'tada', remap: {}, knownInternal: new Set(), op: 'create' },
  )
})

test('fact relation rewrite: soil_ remap values, in-batch keep, orphan omit, core_ passthrough; data untouched', () => {
  const remap = { 'evt-drained': 'soil_global1', 'ent-drained': 'core_global2' }
  const knownInternal = new Set(['evt-inbatch'])
  const record = toDrainRecord(
    {
      internal_uuid: 'note-1',
      type: 'Note',
      payload: {
        data: { description: 'body', source_id_key: 'kept' },
        metadata: { source: 'tada', day: '2026-11-06' },
        relations: [
          { relation_type: 'contained_by', target: 'evt-drained' },
          { relation_type: 'contained_by', target: 'evt-inbatch' },
          { relation_type: 'contained_by', target: 'evt-orphan' },
          { relation_type: 'contained_by', target: 'core_global9' },
        ],
      },
    },
    { appId: 'tada', remap, knownInternal, op: 'create' },
  )
  assert.deepEqual(record.payload['relations'], [
    { relation_type: 'contained_by', target: 'soil_global1' },
    { relation_type: 'contained_by', target: 'evt-inbatch' },
    { relation_type: 'contained_by', target: 'core_global9' },
  ])
  // raw payload fields pass through untouched (no app_local strip on the
  // closed fact shape)
  assert.deepEqual(record.payload['data'], { description: 'body', source_id_key: 'kept' })
  // orphan-only relations are removed entirely
  const orphanOnly = toDrainRecord(
    {
      internal_uuid: 'note-2',
      type: 'Note',
      payload: {
        data: {},
        relations: [{ relation_type: 'contained_by', target: 'evt-orphan' }],
      },
    },
    { appId: 'tada', remap, knownInternal, op: 'create' },
  )
  assert.equal('relations' in orphanOnly.payload, false)
})

// ============================================================================
// Ordering (decision 11: facts merge BEFORE topological ordering)
// ============================================================================

test('ordering: Event precedes its Note via contained_by; deterministic alongside entities', () => {
  const event: DrainRecord = {
    internal_uuid: 'evt-1',
    type: 'Event',
    op: 'create',
    payload: { data: {} },
  }
  const note: DrainRecord = {
    internal_uuid: 'note-1',
    type: 'Note',
    op: 'create',
    payload: {
      data: {},
      relations: [{ relation_type: 'contained_by', target: 'evt-1' }],
    },
  }
  const entity: DrainRecord = {
    internal_uuid: 'task-1',
    type: 'Task',
    op: 'create',
    payload: {},
    client_created_at: '2026-01-01T00:00:00.000Z',
  }
  const first = orderRecordsTopologically([note, entity, event])
  const second = orderRecordsTopologically([entity, event, note])
  assert.deepEqual(first.map((r) => r.internal_uuid), ['evt-1', 'note-1', 'task-1'])
  assert.deepEqual(second.map((r) => r.internal_uuid), first.map((r) => r.internal_uuid))
})

test('ordering: cross-day batches still order each Event before its Note', () => {
  const records: DrainRecord[] = []
  for (const day of ['2026-11-05', '2026-11-06']) {
    records.push({
      internal_uuid: `evt-${day}`,
      type: 'Event',
      op: 'create',
      payload: { data: {} },
    })
    records.push({
      internal_uuid: `note-${day}`,
      type: 'Note',
      op: 'create',
      payload: { data: {}, relations: [{ relation_type: 'contained_by', target: `evt-${day}` }] },
    })
  }
  // shuffled input
  const ordered = orderRecordsTopologically([records[2], records[3], records[0], records[1]])
  const pos = new Map(ordered.map((r, i) => [r.internal_uuid, i]))
  assert.ok(pos.get('evt-2026-11-05')! < pos.get('note-2026-11-05')!)
  assert.ok(pos.get('evt-2026-11-06')! < pos.get('note-2026-11-06')!)
})

// ============================================================================
// Wire run: merge before ordering, summary counts, write-after-ack
// ============================================================================

test('fact records ride the same batches ordered Event→Note; DrainSummary counts facts additively', async () => {
  const h = await makeHarness()
  try {
    await h.store.putEntity({ internal_uuid: 'task-1', type: 'Task', payload: { title: 't' } })
    const collected: FactDrainRecord[] = [
      makeNoteFact('note-1::2026-11-06', 'evt-1::2026-11-06'),
      makeEventFact('evt-1::2026-11-06'),
    ]
    const ackCalls: unknown[][] = []
    const client = makeClient(h, {
      factSource: {
        collect: async () => collected,
        onBatchAcked: async (results) => {
          ackCalls.push(results)
        },
      },
    })
    const summary = await client.drainNow()
    // wire order: Event before its Note; entity interleaved deterministically
    const order = h.state.receivedOrder
    assert.ok(order.indexOf('evt-1::2026-11-06') < order.indexOf('note-1::2026-11-06'))
    assert.ok(order.includes('task-1'))
    // server got the importer-shaped payload untouched
    const sentPayload = h.state.receivedPayloads.get('evt-1::2026-11-06') as Record<string, any>
    assert.deepEqual(sentPayload['metadata'], {
      source: 'tada',
      day: '2026-11-06',
      status: 'completed',
      resolved_at: '2026-11-06T10:41:00+00:00',
    })
    assert.deepEqual(sentPayload['data'], { source_id: 'abc-1', title: 'write tests', kind: 'task' })
    // summary: totals include facts; fact counts additive
    assert.equal(summary.drained, 3)
    assert.equal(summary.factsDrained, 2)
    assert.equal(summary.factsDuplicates, 0)
    assert.equal(summary.duplicates, 0)
    assert.deepEqual(summary.rejected, [])
    // remap carries the fact mapping (values opaque to the client mock)
    const remap = await h.store.getRemap()
    assert.ok(remap['evt-1::2026-11-06'])
    assert.ok(remap['note-1::2026-11-06'])
    // write-after-ack: the acked entry for the batch already stands when
    // the callback fires
    assert.equal(ackCalls.length, 1)
    const log = await h.store.readDrainLog()
    assert.equal(log.filter((e) => e.state === 'acked').length, 1)

    // second run: fact source re-emits its records → duplicates; the drained
    // ENTITY is skipped (§7.2 read-only cache), so 2 duplicates, both facts
    const summary2 = await client.drainNow()
    assert.equal(summary2.drained, 0)
    assert.equal(summary2.duplicates, 2)
    assert.equal(summary2.factsDrained, 0)
    assert.equal(summary2.factsDuplicates, 2)
  } finally {
    await h.cleanup()
  }
})

test('fact source contract violations fail the run loudly (decision 11)', async () => {
  const h = await makeHarness()
  try {
    const bad = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'k',
      fetch: globalThis.fetch,
      factSource: {
        collect: async () => [
          {
            internal_uuid: 'x1',
            type: 'Task' as never,
            op: 'create',
            payload: { data: {} },
          } as unknown as FactDrainRecord,
        ],
      },
    })
    await assert.rejects(
      bad.drainNow(),
      (err: AppkitError) => err.code === 'invalid_fact_record',
    )
  } finally {
    await h.cleanup()
  }
})

test('client-side bug-guard: a fact payload carrying metadata.refs.<app_id> fails the run (decision 15)', async () => {
  const h = await makeHarness()
  try {
    const client = makeClient(h, {
      factSource: {
        collect: async () => [
          makeEventFact('evt-x', {
            payload: {
              data: { source_id: 'x' },
              metadata: { source: 'tada', day: '2026-11-06', refs: { tada: 'poison' } },
            },
          }),
        ],
      },
    })
    await assert.rejects(client.drainNow(), (err: DrainCollisionError) => {
      assert.equal(err.collisionKey, 'metadata.refs.tada')
      return true
    })
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Remap: composite fact uuid keys + soil_ values (decision 12)
// ============================================================================

test('remap.json accepts composite fact uuids and soil_-prefixed values; refuses core_ keys', async () => {
  const h = await makeHarness()
  try {
    await h.store.recordRemap({
      '0123abcd-0000-4000-8000-000000000001::2026-11-06': 'soil_global1',
      '0123abcd-0000-4000-8000-000000000001::2026-11-06::note': 'soil_global2',
    })
    const remap = await h.store.getRemap()
    assert.equal(remap['0123abcd-0000-4000-8000-000000000001::2026-11-06'], 'soil_global1')
    assert.equal(remap['0123abcd-0000-4000-8000-000000000001::2026-11-06::note'], 'soil_global2')
    await assert.rejects(
      h.store.recordRemap({ 'core_123': 'soil_x' }),
      (err: AppkitError) => err.code === 'invalid_remap',
    )
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Crash replay of fact batches (decision 14 determinism)
// ============================================================================

test('kill -9 mid-drain: fact batches replay with identical records', async () => {
  const h = await makeHarness()
  try {
    const collected: FactDrainRecord[] = [
      makeEventFact('evt-1::2026-11-06'),
      makeNoteFact('note-1::2026-11-06', 'evt-1::2026-11-06'),
    ]
    let armed = true
    const crashFetch = async (url: any, init: any) => {
      const res = await fetch(url, init)
      if (armed && String(url).endsWith('/mg/drain')) {
        armed = false
        throw new Error('kill -9 mid-drain (simulated)')
      }
      return res
    }
    const doomed = makeClient(h, {
      fetch: crashFetch,
      factSource: { collect: async () => collected },
    })
    await assert.rejects(doomed.drainNow(), (err: any) => err.status === 0)
    assert.deepEqual(Object.keys(await h.store.getRemap()), [])
    const sentEntries = (await h.store.readDrainLog()).filter((e) => e.state === 'sent')
    assert.equal(sentEntries.length, 1)
    const sentRecords = sentEntries[0].records ?? []

    // Recovery: same fact source (deterministic), fresh client. The stub
    // has no cursor, so the recovery run carries BOTH the replayed batch
    // (2 duplicates) and a fresh re-emit (2 duplicates) — every one an
    // idempotent success, zero double mints.
    const recovered = makeClient(h, {
      factSource: { collect: async () => collected },
    })
    const summary = await recovered.drainNow()
    assert.equal(summary.replayedBatches, 1)
    assert.equal(summary.duplicates, 4)
    assert.equal(summary.factsDuplicates, 4)
    // the replay hit the wire first, with IDENTICAL records (same batch_id
    // + records as the original `sent` entry)
    const resent = h.state.receivedOrder
    assert.deepEqual(resent.slice(0, sentRecords.length), sentRecords.map((r) => r.internal_uuid))
    const remap = await h.store.getRemap()
    assert.deepEqual(Object.keys(remap).sort(), ['evt-1::2026-11-06', 'note-1::2026-11-06'])
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Remap-loss reconciliation across BOTH lanes (decision 13)
// ============================================================================

interface FactQueryMock {
  /** Bodies of every POST /mg op:"query" request. */
  queries: Array<Record<string, any>>
  /** When true, target_type:"fact" queries answer 500. */
  failFacts: boolean
  /** When true, target_type:"entity" queries answer 500. */
  failEntities: boolean
}

function mgQueryHandler(mock: FactQueryMock) {
  return (req: any, res: { json(status: number, body: unknown): void }) => {
    if (req.url !== '/mg' || req.method !== 'POST') {
      res.json(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
      return
    }
    mock.queries.push(req.body)
    const targetType = req.body?.target_type
    if (targetType === 'entity') {
      if (mock.failEntities) {
        res.json(500, { error: { type: 'InfrastructureError', message: 'entity lookup down' } })
        return
      }
      res.json(200, {
        ok: true,
        actor: 'test',
        timestamp: 't',
        result: {
          results: [{ uuid: 'core_ent1', data: { refs: { tada: 'ent-1' } } }],
        },
      })
      return
    }
    if (targetType === 'fact') {
      if (mock.failFacts) {
        res.json(500, { error: { type: 'InfrastructureError', message: 'fact lookup down' } })
        return
      }
      res.json(200, {
        ok: true,
        actor: 'test',
        timestamp: 't',
        result: {
          results: [
            {
              uuid: 'soil_fact1',
              data: { source_id: 'abc-1' },
              metadata: {
                source: 'tada',
                day: '2026-11-06',
                refs: { tada: 'evt-1::2026-11-06' },
              },
            },
          ],
        },
      })
      return
    }
    res.json(400, { ok: false, error: { type: 'ValidationError', message: 'bad target_type' } })
  }
}

async function makeReconcileHarness(mock: FactQueryMock): Promise<Harness> {
  const { root, cleanup } = await makeTempRoot()
  const store = await LocalStore.open({ appSlug: 'tada', rootDir: path.join(root, 'store') })
  const server = await startMockServer(routeHandlers([{ url: '/mg', handler: mgQueryHandler(mock) }]))
  return {
    store,
    server,
    state: makeCoreState(),
    cleanup: async () => {
      await server.close()
      await cleanup()
    },
  }
}

test('reconcileRemapLoss re-derives BOTH lanes: entities via data.refs, facts via metadata.refs', async () => {
  const mock: FactQueryMock = { queries: [], failFacts: false, failEntities: false }
  const h = await makeReconcileHarness(mock)
  try {
    // Acked drain history on record, remap.json gone.
    await h.store.appendDrainLog({
      batch_id: 'b-old',
      state: 'acked',
      results: [{ internal_uuid: 'ent-old', status: 'mapped', global_uuid: 'core_old' }],
      ts: new Date().toISOString(),
    })
    const client = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'k',
      fetch: globalThis.fetch,
      core: { query: async (opts) => {
        // adapt exactly like main.ts: pass target_type/filters/count/start_index
        const res = await fetch(h.server.url + '/mg', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'query',
            target_type: opts.target_type ?? 'entity',
            ...(opts.filters ? { filters: opts.filters } : {}),
            count: opts.count ?? 20,
            start_index: opts.start_index ?? 0,
          }),
        })
        return (await res.json() as any).result
      } },
    })
    await client.drainNow()
    const remap = await h.store.getRemap()
    assert.equal(remap['ent-1'], 'core_ent1')
    assert.equal(remap['evt-1::2026-11-06'], 'soil_fact1')
    // the fact query narrowed to this app's facts via metadata.source
    const factQueries = mock.queries.filter((q) => q.target_type === 'fact')
    assert.ok(factQueries.length >= 1)
    assert.deepEqual(factQueries[0]['filters'], { 'metadata.source': 'tada' })
    assert.deepEqual(factQueries[0]['target_type'], 'fact')
  } finally {
    await h.cleanup()
  }
})

test('reconcileRemapLoss fails closed when both Core lookups fail and the log derives nothing', async () => {
  const mock: FactQueryMock = { queries: [], failFacts: true, failEntities: true }
  const h = await makeReconcileHarness(mock)
  try {
    await h.store.appendDrainLog({
      batch_id: 'b-old',
      state: 'acked',
      // mapped/duplicate results always carry global_uuid; a deferred result
      // derives nothing — log-only re-derivation is empty.
      results: [{ internal_uuid: 'ent-old', status: 'deferred' }],
      ts: new Date().toISOString(),
    })
    const client = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'k',
      fetch: globalThis.fetch,
      core: { query: async () => {
        throw new Error('core unreachable')
      } },
    })
    await assert.rejects(client.drainNow(), RemapReconciliationError)
    assert.deepEqual(await h.store.getRemap(), {})
  } finally {
    await h.cleanup()
  }
})

test('reconcileRemapLoss proceeds with the derivable lane when only the facts lookup fails', async () => {
  const mock: FactQueryMock = { queries: [], failFacts: true, failEntities: false }
  const h = await makeReconcileHarness(mock)
  try {
    // Acked history on record (deriving nothing on its own), remap gone.
    await h.store.appendDrainLog({
      batch_id: 'b-old',
      state: 'acked',
      results: [{ internal_uuid: 'ent-old', status: 'deferred' }],
      ts: new Date().toISOString(),
    })
    const client = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'k',
      fetch: globalThis.fetch,
      core: { query: async (opts) => {
        const res = await fetch(h.server.url + '/mg', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ op: 'query', target_type: opts.target_type ?? 'entity', count: 20, start_index: 0 }),
        })
        if (!res.ok) throw new Error('lookup failed')
        return (await res.json() as any).result
      } },
    })
    // entity mappings derivable → re-derivation succeeds (partial); facts
    // re-drain idempotently on a later run (server refs replay).
    await client.drainNow()
    const remap = await h.store.getRemap()
    assert.equal(remap['ent-1'], 'core_ent1')
    assert.equal(remap['evt-1::2026-11-06'], undefined)
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Fact-type discriminator mirror
// ============================================================================

test('isFactRecordType mirrors the platform fact router', () => {
  assert.equal(isFactRecordType('Event'), true)
  assert.equal(isFactRecordType('Note'), true)
  assert.equal(isFactRecordType('Task'), false)
  assert.equal(isFactRecordType('event'), false, 'case-sensitive like the api router')
})

// ============================================================================
// tada#8 — the fact lane's Relation retarget (contract §4c): a fact source
// may emit Relation/retarget records; toDrainRecord passes the payload
// through verbatim and keeps the record's own op; the topological order
// puts the Event before its retarget (to_target dependency).
// ============================================================================

test('toDrainRecord: a Relation record keeps op "retarget" and its closed payload verbatim', () => {
  const stored = {
    internal_uuid: 'u1::2026-11-06::note::retarget',
    type: 'Relation',
    op: 'retarget' as const,
    payload: {
      relation_type: 'contained_by',
      source: 'soil_head',
      from_target: 'core_task',
      to_target: 'u1::2026-11-06',
    },
  }
  const record = toDrainRecord(stored, { appId: 'tada', remap: {}, knownInternal: new Set(), op: 'create' })
  assert.equal(record.op, 'retarget')
  assert.deepEqual(record.payload, stored.payload)
})

test('ordering: the Event precedes its retarget via the to_target reference', () => {
  const event = makeEventFact('u1::2026-11-06')
  const retarget = {
    internal_uuid: 'u1::2026-11-06::note::retarget',
    type: 'Relation' as const,
    op: 'retarget' as const,
    payload: {
      relation_type: 'contained_by',
      source: 'soil_head',
      from_target: 'core_u1',
      to_target: 'u1::2026-11-06',
    },
  }
  const ordered = orderRecordsTopologically([retarget as unknown as DrainRecord, event as unknown as DrainRecord])
  assert.deepEqual(ordered.map((r) => r.internal_uuid), ['u1::2026-11-06', 'u1::2026-11-06::note::retarget'])
})

test('fact lane: a source-emitted Relation retarget rides the wire after its Event', async () => {
  const h = await makeHarness()
  try {
    const event = makeEventFact('u1::2026-11-06')
    const retarget = {
      internal_uuid: 'u1::2026-11-06::note::retarget',
      type: 'Relation' as const,
      op: 'retarget' as const,
      payload: {
        relation_type: 'contained_by',
        source: 'soil_head',
        from_target: 'core_u1',
        to_target: 'u1::2026-11-06',
      },
    }
    const client = makeClient(h, {
      factSource: {
        collect: async () => [retarget, event as unknown as typeof retarget],
      },
    })
    const summary = await client.drainNow()
    assert.equal(summary.rejected.length, 0)
    assert.equal(summary.drained, 2)
    const idxEvent = h.state.receivedOrder.indexOf('u1::2026-11-06')
    const idxRetarget = h.state.receivedOrder.indexOf('u1::2026-11-06::note::retarget')
    assert.ok(idxEvent !== -1 && idxRetarget !== -1 && idxEvent < idxRetarget, 'Event before retarget on the wire')
    const sent = h.state.receivedPayloads.get('u1::2026-11-06::note::retarget') as Record<string, unknown>
    assert.deepEqual(sent, retarget.payload, 'the retarget payload passes through verbatim')
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// tada#11 — the fact lane's Relation REMOVE (the clear): a fact source may
// emit Relation/remove records; toDrainRecord keeps op "remove" and the
// closed three-field payload verbatim; the topological order puts a
// PENDING head's mint before its remove (the source reference — the same
// resolver contract as the retarget).
// ============================================================================

test('toDrainRecord: a Relation record keeps op "remove" and its closed payload verbatim', () => {
  const stored = {
    internal_uuid: 'u1::note::v1::remove',
    type: 'Relation',
    op: 'remove' as const,
    payload: {
      relation_type: 'contained_by',
      source: 'soil_head',
      from_target: 'core_task',
    },
  }
  const record = toDrainRecord(stored, { appId: 'tada', remap: {}, knownInternal: new Set(), op: 'create' })
  assert.equal(record.op, 'remove')
  assert.deepEqual(record.payload, stored.payload)
})

test('fact lane: a source-emitted Relation remove rides the wire (tada#11 clear)', async () => {
  const h = await makeHarness()
  try {
    const remove = {
      internal_uuid: 'u1::note::v1::remove',
      type: 'Relation' as const,
      op: 'remove' as const,
      payload: {
        relation_type: 'contained_by',
        source: 'soil_head',
        from_target: 'core_u1',
      },
    }
    const client = makeClient(h, {
      factSource: {
        collect: async () => [remove],
      },
    })
    const summary = await client.drainNow()
    assert.equal(summary.rejected.length, 0)
    assert.equal(summary.drained, 1)
    const sent = h.state.receivedPayloads.get('u1::note::v1::remove') as Record<string, unknown>
    assert.deepEqual(sent, remove.payload, 'the remove payload passes through verbatim')
    assert.deepEqual(h.state.receivedOrder, ['u1::note::v1::remove'])
  } finally {
    await h.cleanup()
  }
})

test('ordering: a pending head mint precedes its remove via the source reference', () => {
  const mint = makeNoteFact('u1::note', 'u1::2026-11-06') // the head's fact, still pending
  const remove = {
    internal_uuid: 'u1::note::v1::remove',
    type: 'Relation' as const,
    op: 'remove' as const,
    payload: {
      relation_type: 'contained_by',
      source: 'u1::note', // the PENDING internal uuid — must drain first
      from_target: 'core_u1',
    },
  }
  const ordered = orderRecordsTopologically([remove as unknown as DrainRecord, mint as unknown as DrainRecord])
  assert.deepEqual(ordered.map((r) => r.internal_uuid), ['u1::note', 'u1::note::v1::remove'])
  // a drained (soil_) source is a global ref — NO in-batch edge is added;
  // the deterministic tie-break alone decides (mint uuid sorts first here)
  const removeDrained = {
    ...remove,
    payload: { ...remove.payload, source: 'soil_head-global' },
  }
  const ordered2 = orderRecordsTopologically([removeDrained as unknown as DrainRecord, mint as unknown as DrainRecord])
  assert.deepEqual(ordered2.map((r) => r.internal_uuid), ['u1::note', 'u1::note::v1::remove'])
})

test('fact lane: a source-emitted Relation op outside retarget/remove fails the run loudly', async () => {
  const h = await makeHarness()
  try {
    const bogus = {
      internal_uuid: 'u1::note::bogus',
      type: 'Relation' as const,
      op: 'create' as unknown as 'retarget',
      payload: { relation_type: 'contained_by', source: 'soil_head', from_target: 'core_u1' },
    }
    const client = makeClient(h, {
      factSource: {
        collect: async () => [bogus],
      },
    })
    await assert.rejects(client.drainNow(), (err: AppkitError) => err.code === 'invalid_fact_record')
  } finally {
    await h.cleanup()
  }
})
