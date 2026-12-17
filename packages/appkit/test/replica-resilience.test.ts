/**
 * Sync-reliability regression tests for the session replica (P1 deletion
 * reconciliation + P2 per-page resilience + P3 probe — the minimal-reliable-
 * sync core of the 2026-12-16 tada-sync investigation): the REAL walker
 * (postQueryPage → queryPages → rowToRecord) over mock /mg pages in the
 * importer shapes.
 *
 * Invariants pinned here:
 * - durable progress: a fact walk killed mid-journal leaves the flushed
 *   chunk rows in storage; the NEXT completed walk converges — deletions
 *   included (the shared home billy adopts by upgrade).
 * - per-page retries on TRANSIENT failures only (transport death, 5xx, 429)
 *   with exponential backoff; a 400 validation and an `ok:false` envelope
 *   NEVER retry; the probe never retries (it is the cheap liveness check).
 * - every /mg fetch carries an AbortSignal (the per-page timeout lane).
 * - a completed walk deletes absent rows from the replica (entities per
 *   walked type, facts journal-wide) and carries them in the summary;
 *   optimistic pending rows are never deletion candidates.
 * - probe(): one one-row query per walked query (`{total, newestUuid}`) plus
 *   one per-plane seq-harvest delta query (probe-v2, P4).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CoreReplicaClient, LAST_REFRESH_META_KEY } from '../src/session/replica.js'
import { InMemorySessionStorage } from '../src/session/storage-memory.js'
import type { FetchLike } from '../src/http.js'
import type { SessionStorageAdapter } from '../src/session/types.js'

// ============================================================================
// Fixtures — importer shapes (the session.test.ts / rails-test shapes)
// ============================================================================

const UID = 'abcd1234-4d5a-4e6f-8000-000000000001'

function taskEntity(uuid: string, sourceId = UID): Record<string, unknown> {
  return {
    uuid,
    type: 'Task',
    data: {
      source_id: sourceId,
      title: 'Water the ferns',
      kind: 'task',
      status: 'confirmed',
      start_at: null,
      duration: null,
      time_zone: 'Asia/Singapore',
      appear_after: null,
      notify: null,
      focus: null,
      tags: [],
      recurrence_of: null,
      follows_from: null,
    },
    metadata: { source: 'tada' },
    created_at: '2026-12-13T10:00:00Z',
    updated_at: '2026-12-13T10:00:00Z',
  }
}

function eventFactRow(uuid: string, sourceId: string, day = '2026-12-10'): Record<string, unknown> {
  return {
    uuid,
    type: 'Event',
    data: {
      source_id: sourceId,
      title: `done thing ${uuid}`,
      kind: 'task',
      start_at: `${day}T01:00:00+00:00`,
    },
    metadata: { source: 'tada', day, status: 'completed', resolved_at: `${day}T02:00:00+00:00` },
    integrity_hash: `sha256:${uuid}`,
    fidelity: 'primary',
    canonical_at: `${day}T02:00:00+00:00`,
    created_at: `${day}T02:00:00Z`,
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// ============================================================================
// Mock /mg page server — live inventory + call/signal log + intercept hook
// ============================================================================

interface MgCall {
  body: Record<string, unknown>
  signal: AbortSignal | null
}

function mgServer(
  inventory: {
    tasks?: Record<string, unknown>[]
    recurrences?: Record<string, unknown>[]
    facts?: Record<string, unknown>[]
  } = {},
  intercept?: (callNumber: number, body: Record<string, unknown>) => Response,
): { fetch: FetchLike; calls: MgCall[] } {
  const calls: MgCall[] = []
  let n = 0
  const fetch: FetchLike = async (_url, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    const signal = (init?.signal as AbortSignal | null | undefined) ?? null
    calls.push({ body, signal })
    n++
    if (intercept) {
      const override = intercept(n, body)
      if (override) return override
    }
    let rows: Record<string, unknown>[] = []
    if (body['target_type'] === 'fact') rows = inventory.facts ?? []
    else if (body['type'] === 'Task') rows = inventory.tasks ?? []
    else if (body['type'] === 'Recurrence') rows = inventory.recurrences ?? []
    const start = typeof body['start_index'] === 'number' ? body['start_index'] : 0
    const count = typeof body['count'] === 'number' ? body['count'] : 100
    const page = rows.slice(start, start + count)
    return jsonResponse(200, {
      ok: true,
      result: { results: page, total: rows.length, start_index: start, count: page.length },
    })
  }
  return { fetch, calls }
}

function makeReplica(
  server: { fetch: FetchLike },
  storage: SessionStorageAdapter,
  opts: Partial<ConstructorParameters<typeof CoreReplicaClient>[0]> = {},
): CoreReplicaClient {
  return new CoreReplicaClient({
    appId: 'tada',
    storage,
    fetch: server.fetch,
    entityTypes: ['Task', 'Recurrence'],
    pageRetryBaseMs: 1, // tests must not sleep real backoff
    ...opts,
  })
}

// ============================================================================
// P2 invariant — durable progress under a killed walk
// ============================================================================

test('a fact walk killed mid-journal leaves durable chunk progress; the next completed walk converges — deletions included', async () => {
  const facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f2', 'u2'),
    eventFactRow('soil_f3', 'u3'),
    eventFactRow('soil_f4', 'u4'),
    eventFactRow('soil_f5', 'u5'),
    eventFactRow('soil_f6', 'u6'),
  ]
  // Kill the transport during the THIRD fact page (pages 1-2 already flushed
  // as chunks) — the phone-freeze shape. No retries: the walk dies at once.
  let factPageCalls = 0
  const killer = mgServer({ tasks: [taskEntity('core_t1')], facts }, (_n, body) => {
    if (body['target_type'] === 'fact') {
      factPageCalls++
      if (factPageCalls === 3) throw new Error('mobile freeze mid-journal')
    }
    return undefined as unknown as Response
  })
  const storage = new InMemorySessionStorage()
  const replica = makeReplica(killer, storage, {
    pageSize: 2,
    factPersistPages: 1,
    pageRetryAttempts: 0,
  })
  await assert.rejects(() => replica.refresh(), /mobile freeze/)

  // Durable progress: the two flushed chunks (pages 1-2 = f1..f4) are IN
  // storage; f5/f6 never landed. The old atomic-at-end apply left NOTHING.
  const factUuids = (await storage.listReplicaRecords())
    .filter((r) => r.kind === 'fact')
    .map((r) => r.uuid)
    .sort()
  assert.deepEqual(factUuids, ['soil_f1', 'soil_f2', 'soil_f3', 'soil_f4'])
  // A killed walk stamps nothing — the caller cannot mistake it for a truth
  // snapshot (sessionPull's probe stamp rides this guarantee).
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), null)

  // The NEXT completed walk: the fresh answer omits f4 (retired in Core).
  // The walk converges the replica AND retires the absent row.
  const healer = mgServer({ tasks: [taskEntity('core_t1')], facts: facts.filter((f) => f['uuid'] !== 'soil_f4') })
  const replica2 = makeReplica(healer, storage, { pageSize: 2, factPersistPages: 1 })
  const summary = await replica2.refresh()
  const after = (await storage.listReplicaRecords())
    .filter((r) => r.kind === 'fact')
    .map((r) => r.uuid)
    .sort()
  assert.deepEqual(after, ['soil_f1', 'soil_f2', 'soil_f3', 'soil_f5', 'soil_f6'])
  assert.deepEqual(summary.deletedFacts.map((r) => r.uuid), ['soil_f4'])
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), summary.refreshedAt)
})

// ============================================================================
// P2 invariant — bounded, transient-only retries
// ============================================================================

test('a transient 500 retries with backoff and the walk completes', async () => {
  let factCalls = 0
  const flaky = mgServer({ facts: [eventFactRow('soil_f1', 'u1')] }, (_n, body) => {
    if (body['target_type'] === 'fact') {
      factCalls++
      if (factCalls === 1) {
        return jsonResponse(500, { error: { type: 'InternalError', message: 'heartbeat contention' } })
      }
    }
    return undefined as unknown as Response
  })
  const replica = makeReplica(flaky, new InMemorySessionStorage())
  const summary = await replica.refresh()
  assert.equal(summary.facts, 1)
  assert.equal(factCalls, 2) // the 500 was retried exactly once, then success
})

test('a 400 validation and an ok:false envelope never retry (verdict-shaped failures)', async () => {
  let calls400 = 0
  const validator = mgServer({}, (_n, body) => {
    if (body['target_type'] === 'fact') {
      calls400++
      return jsonResponse(400, { error: { type: 'ValidationError', message: 'count must be ≤ 100' } })
    }
    return undefined as unknown as Response
  })
  const replica400 = makeReplica(validator, new InMemorySessionStorage())
  await assert.rejects(() => replica400.refresh())
  assert.equal(calls400, 1) // no retry on 4xx validation

  let callsEnv = 0
  const envelope = mgServer({}, (_n, body) => {
    if (body['target_type'] === 'fact') {
      callsEnv++
      return jsonResponse(200, { ok: false, error: { type: 'QueryError', message: 'bad filter' } })
    }
    return undefined as unknown as Response
  })
  const replicaEnv = makeReplica(envelope, new InMemorySessionStorage())
  await assert.rejects(() => replicaEnv.refresh())
  assert.equal(callsEnv, 1) // no retry on a 200 semantic verdict
})

// ============================================================================
// P2 + P3 — the per-page timeout signal; the probe shape
// ============================================================================

test('every /mg fetch carries an AbortSignal (the per-page timeout lane)', async () => {
  const server = mgServer({
    tasks: [taskEntity('core_t1'), taskEntity('core_t2')],
    recurrences: [],
    facts: [eventFactRow('soil_f1', 'u1')],
  })
  const replica = makeReplica(server, new InMemorySessionStorage())
  await replica.probe()
  await replica.refresh()
  assert.ok(server.calls.length > 0)
  for (const call of server.calls) {
    assert.ok(call.signal instanceof AbortSignal, 'each /mg fetch must carry the timeout signal')
  }
})

test('probe(): one one-row query per walked query + one per-plane seq harvest (probe-v2); probe failures never retry', async () => {
  const server = mgServer({
    tasks: [taskEntity('core_t1'), taskEntity('core_t2')],
    recurrences: [taskEntity('core_r1', 'r-uid')],
    facts: [eventFactRow('soil_f1', 'u1'), eventFactRow('soil_f2', 'u2'), eventFactRow('soil_f3', 'u3')],
  })
  const replica = makeReplica(server, new InMemorySessionStorage())
  const probe = await replica.probe()
  assert.equal(server.calls.length, 5) // Task + Recurrence + facts probes + 2 per-plane seq harvests
  for (const call of server.calls) {
    assert.equal(call.body['count'], 1)
    assert.equal(call.body['start_index'], 0)
  }
  assert.deepEqual(probe.entities['Task'], { total: 2, newestUuid: 'core_t1' })
  assert.deepEqual(probe.entities['Recurrence'], { total: 1, newestUuid: 'core_r1' })
  assert.deepEqual(probe.facts, { total: 3, newestUuid: 'soil_f1' })
  // The two seq-harvest queries are DELTA queries with since_seq parked
  // beyond every possible row (the api's empty-range fast path answers with
  // the plane's MAX as next_seq) — one per plane, both still one-row.
  const seqHarvests = server.calls.filter((c) => typeof c.body['since_seq'] === 'number')
  assert.equal(seqHarvests.length, 2)
  for (const harvest of seqHarvests) {
    assert.equal(harvest.body['since_seq'], Number.MAX_SAFE_INTEGER)
  }
  // This mock echoes no next_seq (legacy api shape) → the stamp's seq is
  // null on both planes and the client stays on the full walk.
  assert.deepEqual(probe.maxSeq, { entity: null, fact: null })

  // A dead server: the probe throws on the FIRST failure with NO retry —
  // the caller keeps its previous state and the next tick re-probes.
  let probeCalls = 0
  const dead = mgServer({}, () => {
    probeCalls++
    return jsonResponse(500, { error: { type: 'InternalError', message: 'down' } })
  })
  const replicaDead = makeReplica(dead, new InMemorySessionStorage())
  await assert.rejects(() => replicaDead.probe())
  assert.equal(probeCalls, 1)
})

// ============================================================================
// P1 invariant — deletion reconciliation on completed walks
// ============================================================================

test('a completed walk deletes absent entity + fact rows from the replica (summary carries them); optimistic pending rows survive', async () => {
  const storage = new InMemorySessionStorage()
  await storage.putReplicaRecord({
    uuid: 'core_old',
    kind: 'entity',
    type: 'Task',
    data: { source_id: 'old-uid', title: 'retired in Core' },
    metadata: null,
    created_at: null,
    updated_at: null,
  })
  await storage.putReplicaRecord({
    uuid: 'soil_old',
    kind: 'fact',
    type: 'Event',
    data: { source_id: 'old-occ' },
    metadata: { source: 'tada', day: '2026-12-01', status: 'completed' },
    created_at: null,
    updated_at: null,
    canonical_at: null,
  })
  // The optimistic pending row (client-minted uuid, offline create in
  // flight) is keyed OUTSIDE the global prefixes — never a deletion
  // candidate, exactly like the old merge semantics promised.
  await storage.putReplicaRecord({
    uuid: 'mint-pending',
    kind: 'entity',
    type: 'Task',
    data: { title: 'offline create in flight' },
    metadata: null,
    created_at: null,
    updated_at: null,
  })

  const server = mgServer({ tasks: [taskEntity('core_new')], facts: [eventFactRow('soil_new', 'u1')] })
  const replica = makeReplica(server, storage)
  const summary = await replica.refresh()

  const uuids = (await storage.listReplicaRecords()).map((r) => r.uuid).sort()
  assert.deepEqual(uuids, ['core_new', 'mint-pending', 'soil_new'])
  assert.deepEqual(summary.deletedEntities.map((r) => r.uuid), ['core_old'])
  assert.deepEqual(summary.deletedFacts.map((r) => r.uuid), ['soil_old'])
})
