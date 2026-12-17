/**
 * P4 delta-walk regressions for the session replica (slice C client half):
 * the REAL delta walker (queryDeltaPages → rowToRecord → put / vanished
 * deletes) over a mock /mg that models the ratified delta contract — live
 * inventory + per-plane change_logs, `since_seq` answered with
 * `{results, total, next_seq, vanished}` (legacy queries answered
 * byte-compat, no new fields).
 *
 * Invariants pinned here:
 * - THE KEYSTONE: delta-converge == full-walk converge. Seed → full walk →
 *   mutate Core (in-place amend, addition, fact supersede) → delta from the
 *   probe's cursors → the replica equals a fresh full walk over the same
 *   truth, and the summary carries applied / vanished / per-plane nextSeq.
 * - vanished deletes are prefix-guarded like the full walk's deletion
 *   reconciliation: optimistic pending rows are never candidates, and a
 *   vanished uuid whose replica row is of another walked type is left to
 *   the next full walk.
 * - an EMPTY delta is a completed walk through next_seq: nothing applied,
 *   nothing deleted, no absence reconciliation (a delta is never a truth
 *   snapshot — stale rows the answer omits survive), summary still carries
 *   the per-plane MAX for the caller's stamp to advance.
 * - the safety valve: a delta answer beyond half the probe total falls back
 *   to a FULL walk (mode 'full', empty nextSeq, converged state).
 * - a killed delta leaves durable partial progress, stamps nothing, and
 *   frees the single walk slot.
 * - single-flight joins: delta joins delta (same summary); refresh()
 *   joining a delta gets the delta summary (structurally a refresh
 *   summary).
 * - probe-v2: maxSeq harvested per plane through the sentinel delta query.
 * - F fold-in: rowToRecord copies the api's relation edges onto the record
 *   (well-formed entries only; absent when the answer omits the field).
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

type Row = Record<string, unknown>

function taskEntity(uuid: string, type = 'Task', over: Record<string, unknown> = {}): Row {
  return {
    uuid,
    type,
    data: {
      source_id: uuid.replace(/^core_/, 'uid-'),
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
    ...over,
  }
}

function eventFactRow(uuid: string, sourceId: string, day = '2026-12-10'): Row {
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
// Mock /mg — live inventory + per-plane change_logs + the delta contract
// ============================================================================

interface LogEntry {
  seq: number
  uuid: string
}

/** The mock's Core truth: live rows per query plus the two trigger-maintained
 *  change_logs (independent AUTOINCREMENT counters — the delta contract's
 *  per-plane cursors). */
class MockCoreState {
  tasks: Row[] = []
  recurrences: Row[] = []
  facts: Row[] = []
  coreLog: LogEntry[] = []
  soilLog: LogEntry[] = []
  private coreSeq = 0
  private soilSeq = 0
  /** Adversarial extra vanished uuids injected per query shape (the guards
   *  are client-side; only an adversary can exercise them). */
  extraVanished: { task?: string[]; recurrence?: string[]; facts?: string[] } = {}

  logInsert(plane: 'core' | 'soil', uuid: string): void {
    if (plane === 'core') this.coreLog.push({ seq: ++this.coreSeq, uuid })
    else this.soilLog.push({ seq: ++this.soilSeq, uuid })
  }

  maxSeq(plane: 'core' | 'soil'): number {
    const log = plane === 'core' ? this.coreLog : this.soilLog
    return log.length > 0 ? log[log.length - 1].seq : 0
  }

  rowsFor(body: { type?: string; target_type?: string }): Row[] {
    if (body.target_type === 'fact') return this.facts
    if (body.type === 'Task') return this.tasks
    if (body.type === 'Recurrence') return this.recurrences
    return []
  }

  /** The plane's whole live set — `vanished` is "seq > since whose CURRENT
   *  ROW IS NOT LIVE" (plane-wide), not per-query scope. */
  planeRows(plane: 'core' | 'soil'): Row[] {
    return plane === 'core' ? [...this.tasks, ...this.recurrences] : this.facts
  }

  extraVanishedFor(body: { type?: string; target_type?: string }): string[] {
    if (body.target_type === 'fact') return this.extraVanished.facts ?? []
    if (body.type === 'Task') return this.extraVanished.task ?? []
    if (body.type === 'Recurrence') return this.extraVanished.recurrence ?? []
    return []
  }
}

function deltaServer(state: MockCoreState): { fetch: FetchLike } {
  const fetch: FetchLike = async (_url, init) => {
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as {
      type?: string
      target_type?: string
      count?: number
      start_index?: number
      since_seq?: number
    }
    const live = state.rowsFor(body)
    const start = typeof body.start_index === 'number' ? body.start_index : 0
    const count = typeof body.count === 'number' ? body.count : 100
    let answer: Row[]
    let total: number
    const extra: Row = {}
    if (typeof body.since_seq === 'number') {
      // The delta contract: changed live rows + the vanished drop list + the
      // plane's MAX(seq); the empty-range fast path answers from the
      // change_log alone.
      const plane = body.target_type === 'fact' ? 'soil' : 'core'
      const log = plane === 'soil' ? state.soilLog : state.coreLog
      const range = log.filter((e) => e.seq > body.since_seq!)
      const liveUuids = new Set(state.planeRows(plane).map((r) => r.uuid))
      if (range.length === 0) {
        answer = []
        total = 0
      } else {
        const changed = new Set(range.map((e) => e.uuid))
        const changedLive = live.filter((r) => changed.has(r.uuid))
        answer = changedLive
        total = changedLive.length
        const vanished = [...new Set(range.filter((e) => !liveUuids.has(e.uuid)).map((e) => e.uuid))]
        const adversarial = state.extraVanishedFor(body)
        extra['vanished'] = [...vanished, ...adversarial]
      }
      extra['next_seq'] = state.maxSeq(plane)
    } else {
      // Legacy shape: plain newest-first paging, no new fields.
      answer = live.slice(start, start + count)
      total = live.length
    }
    const page = typeof body.since_seq === 'number' ? answer.slice(start, start + count) : answer
    return jsonResponse(200, {
      ok: true,
      result: { results: page, total, start_index: start, count: page.length, ...extra },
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

/** uuid+data key of every replica row, sorted — the converge comparison. */
async function fingerprint(storage: SessionStorageAdapter): Promise<string[]> {
  const rows = await storage.listReplicaRecords()
  return rows.map((r) => JSON.stringify([r.uuid, r.data, r.metadata, r.type])).sort()
}

// ============================================================================
// THE KEYSTONE — delta converge == full-walk converge
// ============================================================================

test('a delta from the probe cursors converges exactly like a fresh full walk — applied/vanished/nextSeq in the summary', async () => {
  const state = new MockCoreState()
  state.tasks = Array.from({ length: 10 }, (_, i) => taskEntity(`core_t${i + 1}`))
  state.recurrences = [taskEntity('core_r1', 'Recurrence')]
  state.facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f2', 'u2'),
    eventFactRow('soil_f3', 'u3'),
    eventFactRow('soil_f4', 'u4'),
  ]
  for (const row of [...state.tasks, ...state.recurrences]) state.logInsert('core', row.uuid as string)
  for (const row of state.facts) state.logInsert('soil', row.uuid as string)

  const storage = new InMemorySessionStorage()
  const replica = makeReplica(deltaServer(state), storage)
  await replica.refresh() // cold start: the full walk
  const probe = await replica.probe()
  assert.deepEqual(probe.maxSeq, { entity: 11, fact: 4 }) // 10 task + 1 recurrence inserts; 4 fact inserts

  // Core moves: an in-place entity amend (uuid stable — the UPDATE trigger
  // fires on data change), an addition, and a fact supersede (insert the
  // new version, the old row leaves every live answer).
  state.tasks[1] = taskEntity('core_t2', 'Task', { data: { ...taskEntity('core_t2')['data'], title: 'amended in place' } as Row })
  state.tasks.push(taskEntity('core_t11'))
  state.logInsert('core', 'core_t2')
  state.logInsert('core', 'core_t11')
  state.facts.push(eventFactRow('soil_f5', 'u5'))
  state.facts = state.facts.filter((f) => f.uuid !== 'soil_f2')
  state.logInsert('soil', 'soil_f5')
  state.logInsert('soil', 'soil_f2')

  const delta = await replica.refreshDelta(
    { entity: probe.maxSeq.entity!, fact: probe.maxSeq.fact! },
    { probe },
  )
  assert.equal(delta.mode, 'delta')
  assert.equal(delta.entities, 2) // t2 amended + t11 added
  assert.equal(delta.facts, 1) // f5
  assert.equal(delta.applied, 3)
  assert.equal(delta.vanished, 1)
  assert.deepEqual(delta.deletedFacts.map((r) => r.uuid), ['soil_f2'])
  assert.deepEqual(delta.deletedEntities, [])
  assert.deepEqual(delta.nextSeq, { entity: 13, fact: 6 }) // per-plane MAXes after the walk
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), delta.refreshedAt)

  // THE KEYSTONE: the delta-converged replica equals a fresh FULL walk over
  // the same truth.
  const fresh = new InMemorySessionStorage()
  await makeReplica(deltaServer(state), fresh).refresh()
  assert.deepEqual(await fingerprint(storage), await fingerprint(fresh))
})

// ============================================================================
// Vanished deletes — prefix/type guards (optimistic rows never candidates)
// ============================================================================

test('vanished deletes are prefix-guarded: optimistic pending rows and other-typed rows survive an adversarial drop list', async () => {
  const state = new MockCoreState()
  state.tasks = [taskEntity('core_surv')]
  state.recurrences = [taskEntity('core_r1', 'Recurrence')]
  state.logInsert('core', 'core_surv')
  state.logInsert('core', 'core_r1')

  const storage = new InMemorySessionStorage()
  await storage.putReplicaRecord({
    uuid: 'core_surv',
    kind: 'entity',
    type: 'Task',
    data: { source_id: 'uid-core_surv' },
    metadata: null,
    created_at: null,
    updated_at: null,
  })
  await storage.putReplicaRecord({
    uuid: 'core_doom',
    kind: 'entity',
    type: 'Task',
    data: { source_id: 'uid-core_doom' },
    metadata: null,
    created_at: null,
    updated_at: null,
  })
  // The optimistic pending row (client-minted uuid, offline create in
  // flight) — outside the global prefix, never a deletion candidate.
  await storage.putReplicaRecord({
    uuid: 'mint-pending',
    kind: 'entity',
    type: 'Task',
    data: { title: 'offline create in flight' },
    metadata: null,
    created_at: null,
    updated_at: null,
  })

  // Adversarial drop list: the pending row's minted uuid and — deduped with
  // the mock's own scope-derived entry — a uuid the replica holds under
  // ANOTHER walked type.
  state.extraVanished.task = ['core_doom', 'mint-pending', 'core_r1']
  const replica = makeReplica(deltaServer(state), storage)
  const delta = await replica.refreshDelta({ entity: 0, fact: 0 })

  assert.equal(delta.mode, 'delta')
  assert.equal(delta.entities, 2) // core_surv (Task) + core_r1 (Recurrence) changed-live since 0
  assert.equal(delta.vanished, 3) // the deduped drop list in full…
  assert.deepEqual(delta.deletedEntities.map((r) => r.uuid), ['core_doom']) // …the held prefix-and-type-matched subset deleted
  const uuids = (await storage.listReplicaRecords()).map((r) => r.uuid).sort()
  assert.deepEqual(uuids, ['core_r1', 'core_surv', 'mint-pending'])
})

// ============================================================================
// Empty delta — stamp advance, no absence reconciliation, no chunks
// ============================================================================

test('an empty delta applies nothing, reconciles nothing, and still carries the per-plane MAX for the stamp to advance', async () => {
  const state = new MockCoreState()
  state.tasks = [taskEntity('core_t1')]
  state.logInsert('core', 'core_t1')
  const replica = makeReplica(deltaServer(state), new InMemorySessionStorage())

  // A stale row the delta answer will not mention (a delta is NEVER a truth
  // snapshot — only the full walk reconciles by absence).
  const storage = new InMemorySessionStorage()
  await storage.putReplicaRecord({
    uuid: 'core_stale',
    kind: 'entity',
    type: 'Task',
    data: { source_id: 'uid-stale' },
    metadata: null,
    created_at: null,
    updated_at: null,
  })
  const replica2 = makeReplica(deltaServer(state), storage)

  const chunks: ReplicaChunk[] = []
  const delta = await replica2.refreshDelta({ entity: 999, fact: 999 }, {
    onChunk: (chunk) => {
      chunks.push(chunk)
    },
  })
  assert.equal(delta.mode, 'delta')
  assert.equal(delta.applied, 0)
  assert.equal(delta.vanished, 0)
  assert.deepEqual(delta.nextSeq, { entity: 1, fact: 0 }) // the MAXes through which the walk examined
  assert.deepEqual(chunks, []) // nothing to apply → nothing emitted
  // The stale row survives (no absence reconciliation in a delta)…
  assert.ok((await storage.listReplicaRecords()).some((r) => r.uuid === 'core_stale'))
  // …and the completed walk still stamped the refresh time.
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), delta.refreshedAt)
  void replica
})

// ============================================================================
// The safety valve — a lost cursor era falls back to the full walk
// ============================================================================

test('a delta answer beyond half the probe total trips the valve into a full walk (mode full, empty nextSeq, converged)', async () => {
  const state = new MockCoreState()
  state.tasks = [taskEntity('core_t1')]
  state.facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f2', 'u2'),
    eventFactRow('soil_f3', 'u3'),
    eventFactRow('soil_f4', 'u4'),
  ]
  state.logInsert('core', 'core_t1')
  for (const row of state.facts) state.logInsert('soil', row.uuid as string)

  const storage = new InMemorySessionStorage()
  const replica = makeReplica(deltaServer(state), storage)
  await replica.refresh()
  const probe = await replica.probe()
  assert.equal(probe.facts?.total, 4)

  // THE LOST ERA: 3 of 4 facts superseded at once (3 new versions + 3
  // vanished = 6 > half of 4) — a foreign-app import or rolled-back
  // instance shape.
  state.facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f5', 'u5'),
    eventFactRow('soil_f6', 'u6'),
    eventFactRow('soil_f7', 'u7'),
    eventFactRow('soil_f8', 'u8'),
  ]
  for (const uuid of ['soil_f5', 'soil_f6', 'soil_f7', 'soil_f8', 'soil_f2', 'soil_f3', 'soil_f4']) {
    state.logInsert('soil', uuid)
  }

  const chunks: ReplicaChunk[] = []
  const delta = await replica.refreshDelta(
    { entity: probe.maxSeq.entity!, fact: probe.maxSeq.fact! },
    { probe, onChunk: (chunk) => chunks.push(chunk) },
  )
  assert.equal(delta.mode, 'full')
  assert.deepEqual(delta.nextSeq, {}) // the caller stamps from its probe instead
  // The full walk converged everything (f2/f3/f4 gone — absence
  // reconciliation), and its chunks flowed through onChunk.
  const uuids = (await storage.listReplicaRecords()).map((r) => r.uuid).sort()
  assert.deepEqual(uuids, ['core_t1', 'soil_f1', 'soil_f5', 'soil_f6', 'soil_f7', 'soil_f8'])
  assert.ok(chunks.length > 0)
})

// ============================================================================
// Killed delta — durable partial progress, no stamps, slot freed
// ============================================================================

test('a delta killed mid-walk keeps its durable partial progress, stamps nothing, and frees the walk slot', async () => {
  const state = new MockCoreState()
  state.tasks = [taskEntity('core_t1')]
  state.facts = [
    eventFactRow('soil_f1', 'u1'),
    eventFactRow('soil_f2', 'u2'),
    eventFactRow('soil_f3', 'u3'),
  ]
  state.logInsert('core', 'core_t1')
  for (const row of state.facts) state.logInsert('soil', row.uuid as string)
  const base = deltaServer(state)
  let factDeltaPages = 0
  const killer: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { since_seq?: number; target_type?: string }
    if (body.since_seq !== undefined && body.target_type === 'fact') {
      factDeltaPages++
      if (factDeltaPages === 2) throw new Error('mobile freeze mid-delta')
    }
    return base.fetch(url, init)
  }
  const storage = new InMemorySessionStorage()
  // entity cursor parked beyond every core row (empty range — only the fact
  // delta walks); pageSize 1 + factPersistPages 1 flush per page.
  const replica = makeReplica({ fetch: killer }, storage, {
    pageSize: 1,
    factPersistPages: 1,
    pageRetryAttempts: 0,
  })
  await assert.rejects(() => replica.refreshDelta({ entity: 99, fact: 0 }), /mobile freeze/)
  // Page 1's fact row is durable (the same progressive-persistence
  // semantics as the full walk); nothing stamped.
  assert.deepEqual((await storage.listReplicaRecords()).map((r) => r.uuid), ['soil_f1'])
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), null)
  // The slot is freed: the next delta runs to completion and converges.
  const healer = makeReplica(deltaServer(state), storage, { pageSize: 1, factPersistPages: 1 })
  const delta = await healer.refreshDelta({ entity: 99, fact: 0 })
  assert.equal(delta.facts, 3)
  assert.equal(await storage.getMeta(LAST_REFRESH_META_KEY), delta.refreshedAt)
})

// ============================================================================
// Single-flight joins
// ============================================================================

test('a delta joining a delta shares the flight; refresh() joining a delta gets the delta summary', async () => {
  const state = new MockCoreState()
  state.tasks = [taskEntity('core_t1')]
  state.logInsert('core', 'core_t1')
  const base = deltaServer(state)
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let gated = false
  const slow: FetchLike = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { since_seq?: number }
    if (!gated && body.since_seq !== undefined) {
      gated = true
      await gate
    }
    return base.fetch(url, init)
  }
  const replica = makeReplica({ fetch: slow }, new InMemorySessionStorage())

  const delta1 = replica.refreshDelta({ entity: 0, fact: 0 })
  await new Promise((resolve) => setTimeout(resolve, 0)) // let the flight start
  const delta2 = replica.refreshDelta({ entity: 0, fact: 0 })
  const joinedFull = replica.refresh() // joins the delta flight
  release()
  const [s1, s2] = await Promise.all([delta1, delta2])
  const s3 = await joinedFull
  assert.equal(s1, s2) // same flight, same summary
  assert.equal((s3 as unknown as { mode?: string }).mode, 'delta') // the delta summary IS the refresh summary
  // The slot is freed after settle.
  const again = await replica.refreshDelta({ entity: 0, fact: 0 })
  assert.notEqual(again, s1)
})

// ============================================================================
// Probe-v2 — maxSeq harvested per plane through the sentinel delta query
// ============================================================================

test('probe-v2: maxSeq harvested per plane through the sentinel delta query (fast-path answered)', async () => {
  const state = new MockCoreState()
  state.tasks = [taskEntity('core_t1'), taskEntity('core_t2')]
  state.facts = [eventFactRow('soil_f1', 'u1')]
  state.logInsert('core', 'core_t1')
  state.logInsert('core', 'core_t2')
  state.logInsert('soil', 'soil_f1')

  const replica = makeReplica(deltaServer(state), new InMemorySessionStorage())
  const probe = await replica.probe()
  // The sentinel's since_seq sits beyond every row → the empty-range fast
  // path answers with the plane's MAX(seq) — per plane, not per query.
  assert.deepEqual(probe.maxSeq, { entity: 2, fact: 1 })

  // And the stamp moves when the log moves — a fresh write (an in-place
  // amend shape) is visible to the probe WITHOUT any totals change.
  state.logInsert('core', 'core_t1')
  const probe2 = await replica.probe()
  assert.deepEqual(probe2.maxSeq, { entity: 3, fact: 1 })
  assert.deepEqual(probe2.entities['Task'], { total: 2, newestUuid: 'core_t1' }) // totals unchanged
})

// ============================================================================
// F fold-in — rowToRecord copies the api's relation edges (item 9)
// ============================================================================

test('rowToRecord copies row relations onto the record — well-formed edges only, absent when the answer omits the field', async () => {
  const state = new MockCoreState()
  state.facts = [
    eventFactRow('soil_f1', 'u1'),
    {
      ...eventFactRow('soil_note1', 'n1'),
      type: 'Note',
      data: {
        description: 'the why',
        relations: [{ relation_type: 'legacy_inline', target: 'soil_f1' }],
      },
      relations: [
        { relation_type: 'contained_by', target: 'soil_f1' },
        { relation_type: 'broken' }, // no target
        { relation_type: 7, target: 'x' }, // non-string type
        'garbage',
        null,
      ],
    },
  ]
  state.tasks = [{ ...taskEntity('core_t1'), relations: [{ relation_type: 'recurrence_of', target: 'core_r9' }] }]
  state.logInsert('core', 'core_t1')
  for (const row of state.facts) state.logInsert('soil', row.uuid as string)

  const storage = new InMemorySessionStorage()
  const replica = makeReplica(deltaServer(state), storage)
  await replica.refresh()

  const note = await storage.getReplicaRecord('soil_note1')
  assert.deepEqual(note?.relations, [{ relation_type: 'contained_by', target: 'soil_f1' }])
  const task = await storage.getReplicaRecord('core_t1')
  assert.deepEqual(task?.relations, [{ relation_type: 'recurrence_of', target: 'core_r9' }])
  const plain = await storage.getReplicaRecord('soil_f1')
  assert.equal(plain?.relations, undefined) // the answer omitted the field → absent, never synthesized
})
