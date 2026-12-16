/**
 * UX-P8 progressive-hydration regressions for the session replica: the REAL
 * walker (postQueryPage → queryPages → rowToRecord) over mock /mg pages,
 * with `refresh({ onChunk })` receiving each durable chunk AS THE WALK RUNS
 * (same harness shapes as replica-resilience.test.ts).
 *
 * Invariants pinned here:
 * - chunk arrival: one entity chunk per WALKED type (non-empty puts only),
 *   fact chunks per `factPersistPages` flush — and every emitted record is
 *   ALREADY DURABLE in the replica storage at emission time (asserted
 *   INSIDE the callback).
 * - a throwing chunk consumer never fails the walk: rows stay durable, the
 *   completed walk still stamps, `summary.chunkApplyErrors` counts the
 *   hiccup.
 * - bare `refresh()` (every pre-existing caller) emits nothing and keeps
 *   its exact prior behavior.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CoreReplicaClient, LAST_REFRESH_META_KEY } from '../src/session/replica.js'
import { InMemorySessionStorage } from '../src/session/storage-memory.js'
import type { FetchLike } from '../src/http.js'
import type { ReplicaChunk } from '../src/session/types.js'
import type { SessionStorageAdapter } from '../src/session/types.js'

// ============================================================================
// Fixtures — importer shapes (replica-resilience.test.ts's shapes)
// ============================================================================

function taskEntity(uuid: string): Record<string, unknown> {
  return {
    uuid,
    type: 'Task',
    data: {
      source_id: uuid,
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

interface MgInventory {
  tasks?: Record<string, unknown>[]
  recurrences?: Record<string, unknown>[]
  facts?: Record<string, unknown>[]
}

function mgServer(inventory: MgInventory): { fetch: FetchLike } {
  const fetch: FetchLike = async (_url, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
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
  return { fetch }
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
// UX-P8 — chunks reach onChunk as the walk progresses, durable at emission
// ============================================================================

test('chunks reach onChunk as the walk progresses — entity chunks per type, fact chunks per flush, each already durable in storage', async () => {
  // 6 facts, pageSize 2, factPersistPages 1 → three 2-row fact chunks.
  const facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f2', 'u2'),
    eventFactRow('soil_f3', 'u3'),
    eventFactRow('soil_f4', 'u4'),
    eventFactRow('soil_f5', 'u5'),
    eventFactRow('soil_f6', 'u6'),
  ]
  const server = mgServer({ tasks: [taskEntity('core_t1')], facts })
  const storage = new InMemorySessionStorage()
  const replica = makeReplica(server, storage, { pageSize: 2, factPersistPages: 1 })

  const chunks: ReplicaChunk[] = []
  const summary = await replica.refresh({
    onChunk: async (chunk) => {
      chunks.push(chunk)
      // Durable AT EMISSION TIME: every record of this chunk is already in
      // the replica storage the moment the consumer sees it.
      const durable = new Set((await storage.listReplicaRecords()).map((r) => r.uuid))
      for (const record of chunk.records) {
        assert.ok(durable.has(record.uuid), `${record.uuid} must be durable when its chunk is emitted`)
      }
    },
  })

  assert.equal(summary.facts, 6)
  assert.equal(summary.entities, 1)
  assert.equal(summary.chunkApplyErrors, 0)

  // Entity chunks: one per walked type with a non-empty put (Task has one
  // row; Recurrence's empty put emits nothing).
  const entityChunks = chunks.filter((c) => c.kind === 'entity')
  assert.equal(entityChunks.length, 1)
  assert.equal(entityChunks[0].kind === 'entity' ? entityChunks[0].type : '', 'Task')
  assert.equal(entityChunks[0].records.length, 1)

  // Fact chunks: one per flush (persist-pages 1 → per page), 2 rows each.
  const factChunks = chunks.filter((c) => c.kind === 'fact')
  assert.equal(factChunks.length, 3)
  for (const chunk of factChunks) {
    assert.equal(chunk.records.length, 2)
  }
  assert.deepEqual(
    factChunks.flatMap((c) => c.records.map((r) => r.uuid)),
    ['soil_f1', 'soil_f2', 'soil_f3', 'soil_f4', 'soil_f5', 'soil_f6'],
  )
  // The walk completed normally: stamped, everything durable.
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), summary.refreshedAt)
  assert.equal((await storage.listReplicaRecords()).length, 7)
})

// ============================================================================
// UX-P8 — a chunk-apply failure never fails the walk
// ============================================================================

test('a throwing chunk consumer never fails the walk — counted into chunkApplyErrors, rows durable, stamp set', async () => {
  const facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f2', 'u2'),
    eventFactRow('soil_f3', 'u3'),
    eventFactRow('soil_f4', 'u4'),
  ]
  const server = mgServer({ tasks: [taskEntity('core_t1')], facts })
  const storage = new InMemorySessionStorage()
  const replica = makeReplica(server, storage, { pageSize: 2, factPersistPages: 1 })

  let throwsLeft = 1
  const summary = await replica.refresh({
    onChunk: async () => {
      // The UI-apply hiccup shape: the FIRST chunk's consumer dies; the walk
      // must carry on (the chunk itself is already durable either way).
      if (throwsLeft > 0) {
        throwsLeft--
        throw new Error('ui apply hiccup')
      }
    },
  })

  assert.equal(throwsLeft, 0)
  assert.equal(summary.facts, 4)
  assert.equal(summary.chunkApplyErrors, 1)
  // Every row landed despite the hiccup, and the COMPLETED walk stamped.
  const uuids = (await storage.listReplicaRecords()).map((r) => r.uuid).sort()
  assert.deepEqual(uuids, ['core_t1', 'soil_f1', 'soil_f2', 'soil_f3', 'soil_f4'])
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), summary.refreshedAt)
})

// ============================================================================
// UX-P8 — bare refresh() (every pre-existing caller) stays silent + identical
// ============================================================================

test('a bare refresh() emits no chunks and keeps the exact prior walk semantics', async () => {
  const server = mgServer({ tasks: [taskEntity('core_t1')], facts: [eventFactRow('soil_f1', 'u1')] })
  const storage = new InMemorySessionStorage()
  const replica = makeReplica(server, storage, { pageSize: 2, factPersistPages: 1 })
  const summary = await replica.refresh()
  assert.equal(summary.facts, 1)
  assert.equal(summary.entities, 1)
  assert.equal(summary.chunkApplyErrors, 0)
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), summary.refreshedAt)
  // (No onChunk was passed, so there is nothing else to assert about chunks —
  // the walk itself is unchanged by the additive parameter.)
})
