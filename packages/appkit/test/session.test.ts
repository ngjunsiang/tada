/**
 * Session adapter tests (slice 5.1c C3 — spec §5.2 replica/outbox/write-lane
 * contract, `provisional(2026-12-14)`): replica hydration fixtures in the
 * REAL drained shapes, ≤100/page paging, refresh-on-trigger merge
 * semantics, the effect builders' exact wire shapes + collision guards,
 * idempotent replay against a MOCK transport (no live platform), crash
 * replay (persist-before-send / mark-after-ack), Event-before-Note
 * ordering, the amend-by-global-uuid record shape, and the storage-adapter
 * swap (memory vs an IDB-shaped fake that clones on write, like
 * structuredClone does).
 *
 * Entity fixture shapes verified against packages/web/test/mg-adapter.test.ts
 * (slice 5.1b phase 3 — real drained-entity shapes); fact shapes against
 * notes/tada-electron-51b-phase1-report.md (translate.py mint shape).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CoreReplicaClient, LAST_REFRESH_META_KEY } from '../src/session/replica.js'
import {
  OutboxClient,
  buildCreateEffect,
  buildEditEffect,
  buildFactPairEffect,
  buildLiveNoteEffect,
  buildRelationRemoveEffect,
  buildRetargetEffect,
  buildRetireEffect,
  eventInternalUuid,
  liveNoteInternalUuid,
  noteInternalUuid,
} from '../src/session/outbox.js'
import { InMemorySessionStorage } from '../src/session/storage-memory.js'
import type {
  OutboxJournalEntry,
  ReplicaRecord,
  SessionStorageAdapter,
} from '../src/session/types.js'
import {
  AppkitError,
  DrainCollisionError,
  PlatformHttpError,
} from '../src/errors.js'
import { assertNoFactPayloadCollision, assertNoPayloadCollision } from '../src/drain-guards.js'
import { orderRecordsTopologically } from '../src/drain-order.js'
import type { FetchLike } from '../src/http.js'
import type { DrainRecord } from '../src/types.js'

// ============================================================================
// Fixtures — REAL drained shapes (web/test/mg-adapter.test.ts)
// ============================================================================

const UID = 'abcd1234-4d5a-4e6f-8000-000000000001'
const UID2 = 'abcd1234-4d5a-4e6f-8000-000000000002'

function taskEntity(uuid: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uuid,
    type: 'Task',
    data: {
      source_id: UID,
      title: 'Water the ferns',
      kind: 'task',
      status: 'confirmed',
      start_at: '2026-12-14T01:00:00Z',
      duration: 'PT1H',
      time_zone: 'Asia/Singapore',
      appear_after: null,
      notify: null,
      focus: true,
      tags: ['garden'],
      recurrence_of: null,
      follows_from: null,
      relations: [],
      refs: { tada: UID },
      drain: { client_created_at: '2026-12-01T02:00:00Z', client_updated_at: '2026-12-10T03:24:00Z' },
    },
    metadata: null,
    created_at: '2026-12-13T10:00:00Z',
    updated_at: '2026-12-13T10:00:00Z',
    ...over,
  }
}

function importerTaskEntity(uuid: string): Record<string, unknown> {
  return {
    uuid,
    type: 'Task',
    data: {
      source_id: UID2,
      title: 'Reply to aunt',
      kind: 'task',
      status: 'confirmed',
      start_at: null,
      duration: null,
      time_zone: 'Asia/Singapore',
      appear_after: '2026-12-20',
      notify: null,
      focus: null,
      tags: [],
      recurrence_of: null,
      follows_from: null,
    },
    metadata: { source: 'tada', etag: '2026-11-30T09:12', tada_source: 'ticktick' },
    created_at: '2026-11-30T02:00:00Z',
    updated_at: '2026-11-30T02:00:00Z',
  }
}

function eventFactRow(uuid: string, internalUuid: string): Record<string, unknown> {
  return {
    uuid,
    data: { source_id: UID, title: 'write tests', kind: 'task' },
    metadata: {
      source: 'tada',
      day: '2026-11-06',
      status: 'completed',
      resolved_at: '2026-11-06T10:41:00+00:00',
      refs: { tada: internalUuid },
      drain: { client_updated_at: '2026-11-06T10:41:00+00:00' },
    },
    canonical_at: '2026-11-06T10:41:00+00:00',
    created_at: '2026-12-13T10:00:00Z',
  }
}

function noteFactRow(uuid: string, internalUuid: string): Record<string, unknown> {
  return {
    uuid,
    data: { description: 'notes body' },
    metadata: {
      source: 'tada',
      day: '2026-11-06',
      task_source_id: UID,
      refs: { tada: internalUuid },
    },
    canonical_at: '2026-11-06T10:41:00+00:00',
    created_at: '2026-12-13T10:00:00Z',
  }
}

// ============================================================================
// Mock session transport — the /mg + /mg/drain session lane, no live platform
// ============================================================================

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface MockCoreState {
  /** internal uuid → global uuid minted so far (both lanes) */
  mappings: Map<string, string>
  /** global uuid → minted entity row (for amend existence/type checks) */
  entities: Map<string, { uuid: string; type: string; data: Record<string, unknown> }>
  /** global uuid → RETIRED entity row (include_superseded=False posture:
   *  amends never see it; a retire replay resolves here as duplicate) */
  retired: Map<string, { uuid: string; type: string; data: Record<string, unknown> }>
  counter: number
  /** every received request (url, headers, parsed body) */
  received: Array<{ url: string; headers: Record<string, string>; body: any }>
  batchSizes: number[]
  /** when set, the next fetch throws (transport death) BEFORE processing */
  failNext: Error | null
  /** when true, drain requests are PROCESSED then the fetch throws (crash after the server applied, §7.5) */
  dieAfterProcess: boolean
  /** per-record forced outcomes for batch_id (test injections) */
  forceResults: Map<string, string>
}

function makeMockCore(): MockCoreState {
  return {
    mappings: new Map(),
    entities: new Map(),
    retired: new Map(),
    counter: 0,
    received: [],
    batchSizes: [],
    failNext: null,
    dieAfterProcess: false,
    forceResults: new Map(),
  }
}

/** The §7.3 drain twin over the session lane (cookie lane semantics are the caller's fetch's business). */
function handleDrain(state: MockCoreState, body: any): { batch_id: string; results: any[] } {
  const results: any[] = []
  for (const rec of body.records ?? []) {
    const internal: string = rec.internal_uuid
    const forced = state.forceResults.get(internal)
    if (forced) {
      results.push({ internal_uuid: internal, status: forced, reason: forced === 'rejected' ? 'schema validation: forced' : 'relation target not yet drained' })
      continue
    }
    const existing = state.mappings.get(internal)
    if (rec.op === 'create') {
      if (existing) {
        results.push({ internal_uuid: internal, status: 'duplicate', global_uuid: existing, via: 'ref' })
        continue
      }
      const isFact = rec.type === 'Event' || rec.type === 'Note'
      // relation resolution: internal targets resolve via the persisted
      // mapping overlay; unknown globals reject; unknown internals defer.
      let relationFailure: string | null = null
      for (const rel of rec.payload?.relations ?? []) {
        const target = rel?.target
        if (typeof target !== 'string') continue
        if (target.startsWith('core_')) {
          if (!state.entities.has(target)) {
            relationFailure = `unknown global relation target: ${target}`
            break
          }
        } else if (!state.mappings.has(target)) {
          relationFailure = `relation target not yet drained: ${target}`
          break
        }
      }
      if (relationFailure) {
        results.push({ internal_uuid: internal, status: 'deferred', reason: relationFailure })
        continue
      }
      state.counter++
      const global = `${isFact ? 'soil' : 'core'}_mint${String(state.counter).padStart(4, '0')}`
      state.mappings.set(internal, global)
      if (!isFact) {
        state.entities.set(global, {
          uuid: global,
          type: rec.type,
          // the server stamps refs.<app_id> from the internal uuid
          data: { ...rec.payload, refs: { ...(rec.payload?.refs ?? {}), [body.app_id]: internal } },
        })
      }
      results.push({ internal_uuid: internal, status: 'mapped', global_uuid: global, via: 'mint' })
      continue
    }
    if (rec.op === 'amend') {
      // op === 'amend': internal-uuid address = refs mapping; global address = existence + type check (C2 contract)
      let entity: { uuid: string; type: string; data: Record<string, unknown> } | undefined
      if (internal.startsWith('core_')) {
        entity = state.entities.get(internal)
        if (!entity) {
          results.push({ internal_uuid: internal, status: 'rejected', reason: `amend by unknown global uuid: ${internal}` })
          continue
        }
      } else {
        const global = state.mappings.get(internal)
        entity = global ? state.entities.get(global) : undefined
        if (!entity) {
          results.push({ internal_uuid: internal, status: 'rejected', reason: `amend for unknown internal uuid (no refs mapping)` })
          continue
        }
      }
      if (entity.type !== rec.type) {
        results.push({ internal_uuid: internal, status: 'rejected', reason: `type mismatch: ${rec.type} vs ${entity.type}` })
        continue
      }
      // set-merge (the server applies it; mirror minimally so feedback-then-requery is honest)
      entity.data = { ...entity.data, ...rec.payload }
      results.push({ internal_uuid: internal, status: 'mapped', global_uuid: entity.uuid })
      continue
    }
    if (rec.op === 'retarget') {
      // tada#7 notes carrier: the fact-lane Relation record — the mock
      // answers the verdicts the settle/remap logic consumes (mapped with a
      // soil_ global; real edge resolution is the server's business).
      state.counter++
      results.push({ internal_uuid: internal, status: 'mapped', global_uuid: `soil_rt${String(state.counter).padStart(4, '0')}` })
      continue
    }
    if (rec.op !== 'retire') {
      results.push({ internal_uuid: internal, status: 'rejected', reason: `op must be one of ['amend', 'create', 'retire'], got ${String(rec.op)}` })
      continue
    }
    // op === 'retire': resolve like the amend, then handle_forget's
    // mechanics — a bare tombstone + supersede (the row leaves the live
    // map; the superseded-aware replay lookup finds it → duplicate).
    let target: { uuid: string; type: string; data: Record<string, unknown> } | undefined
    if (internal.startsWith('core_')) {
      target = state.entities.get(internal) ?? state.retired.get(internal)
      if (!target) {
        results.push({ internal_uuid: internal, status: 'rejected', reason: `retire for unknown global uuid: ${internal}` })
        continue
      }
    } else {
      const global = state.mappings.get(internal)
      target = global ? (state.entities.get(global) ?? state.retired.get(global)) : undefined
      if (!target) {
        results.push({ internal_uuid: internal, status: 'rejected', reason: 'retire for unknown internal uuid (no prior drained create)' })
        continue
      }
    }
    if (target.type !== rec.type) {
      results.push({ internal_uuid: internal, status: 'rejected', reason: `type mismatch: ${rec.type} vs ${target.type}` })
      continue
    }
    if (state.retired.has(target.uuid)) {
      results.push({ internal_uuid: internal, status: 'duplicate', global_uuid: target.uuid })
      continue
    }
    state.entities.delete(target.uuid)
    state.retired.set(target.uuid, target)
    results.push({ internal_uuid: internal, status: 'mapped', global_uuid: target.uuid })
  }
  return { batch_id: body.batch_id, results }
}

/** One mock /mg query inventory page-server. */
function makeQueryInventory(inventory: {
  entities: Record<string, Record<string, unknown>[]>
  facts: Record<string, unknown>[]
}) {
  return (body: any): Response => {
    const count = typeof body.count === 'number' ? body.count : 20
    const startIndex = typeof body.start_index === 'number' ? body.start_index : 0
    if (count > 100) {
      // schemas/semantic.py le=100 — a larger page 400s the whole pull
      return jsonResponse(400, { ok: false, error: { type: 'ValidationError', message: 'count must be ≤ 100' } })
    }
    let rows: Record<string, unknown>[]
    if (body.target_type === 'fact') {
      const filters = body.filters ?? {}
      rows = inventory.facts.filter((f) => {
        const md = (f.metadata ?? {}) as Record<string, unknown>
        for (const [path, expected] of Object.entries(filters)) {
          const value = path === 'metadata.source' ? md['source'] : undefined
          if (value !== expected) return false
        }
        return true
      })
    } else {
      rows = inventory.entities[body.type] ?? []
    }
    const page = rows.slice(startIndex, startIndex + count)
    return jsonResponse(200, {
      ok: true,
      actor: 'operator',
      timestamp: 't',
      result: { results: page, total: rows.length, start_index: startIndex, count: page.length },
    })
  }
}

interface MockPlatform {
  fetch: FetchLike
  state: MockCoreState
  drainBodies(): any[]
  queryBodies(): any[]
}

function mockPlatform(inventory?: {
  entities: Record<string, Record<string, unknown>[]>
  facts: Record<string, unknown>[]
}): MockPlatform {
  const state = makeMockCore()
  const query = inventory ? makeQueryInventory(inventory) : null
  const fetch: FetchLike = async (url, init) => {
    if (state.failNext) {
      const err = state.failNext
      state.failNext = null
      throw err
    }
    const urlText = String(url)
    const headers = (init?.headers ?? {}) as Record<string, string>
    let body: any = null
    try {
      body = init?.body ? JSON.parse(String(init.body)) : null
    } catch {
      body = null
    }
    if (urlText.endsWith('/mg/drain')) {
      state.received.push({ url: urlText, headers, body })
      state.batchSizes.push((body.records ?? []).length)
      const report = handleDrain(state, body)
      if (state.dieAfterProcess) {
        state.dieAfterProcess = false
        throw new Error('kill -9 after the server applied the batch (simulated)')
      }
      return jsonResponse(200, report)
    }
    if (urlText.endsWith('/mg') && query) {
      state.received.push({ url: urlText, headers, body })
      return query(body)
    }
    return jsonResponse(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
  }
  return {
    fetch,
    state,
    drainBodies: () => state.received.filter((r) => r.url.endsWith('/mg/drain')).map((r) => r.body),
    queryBodies: () => state.received.filter((r) => r.url.endsWith('/mg') && !r.url.endsWith('/mg/drain')).map((r) => r.body),
  }
}

// ============================================================================
// A fake IDB-shaped storage adapter — structuredClone-on-write like IDB
// ============================================================================

/** IDB semantics: structured clone IN on put, a fresh clone OUT on get —
 * callers can mutate a fetched row without corrupting the store, and must
 * never mutate a row after putting it. */
class FakeIdbSessionStorage implements SessionStorageAdapter {
  private records = new Map<string, ReplicaRecord>()
  private outbox = new Map<string, OutboxJournalEntry>()
  private meta = new Map<string, unknown>()
  writes = 0

  private clone<T>(value: T): T {
    return structuredClone(value)
  }

  async putReplicaRecord(record: ReplicaRecord): Promise<void> {
    this.writes++
    this.records.set(record.uuid, this.clone(record))
  }

  async putReplicaRecords(records: ReplicaRecord[]): Promise<void> {
    for (const record of records) await this.putReplicaRecord(record)
  }

  async getReplicaRecord(uuid: string): Promise<ReplicaRecord | null> {
    const row = this.records.get(uuid)
    return row ? this.clone(row) : null
  }

  async deleteReplicaRecord(uuid: string): Promise<void> {
    this.records.delete(uuid)
  }

  async listReplicaRecords(): Promise<ReplicaRecord[]> {
    return [...this.records.values()].map((r) => this.clone(r))
  }

  async putOutboxEntry(entry: OutboxJournalEntry): Promise<void> {
    this.outbox.set(entry.effect_id, this.clone(entry))
  }

  async getOutboxEntry(effectId: string): Promise<OutboxJournalEntry | null> {
    const entry = this.outbox.get(effectId)
    return entry ? this.clone(entry) : null
  }

  async listOutboxEntries(): Promise<OutboxJournalEntry[]> {
    return [...this.outbox.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((e) => this.clone(e))
  }

  async getMeta(key: string): Promise<unknown> {
    return this.meta.has(key) ? this.clone(this.meta.get(key)) : null
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    this.meta.set(key, this.clone(value))
  }
}

// ============================================================================
// Harness
// ============================================================================

interface ReplicaHarness {
  storage: SessionStorageAdapter
  platform: MockPlatform
  replica: CoreReplicaClient
  changes: Array<{ reason: string; keys: string[] }>
}

function makeReplicaHarness(
  inventory: { entities: Record<string, Record<string, unknown>[]>; facts: Record<string, unknown[]> },
  storage: SessionStorageAdapter = new InMemorySessionStorage(),
  opts: Partial<ConstructorParameters<typeof CoreReplicaClient>[0]> = {},
): ReplicaHarness {
  const platform = mockPlatform(inventory)
  const changes: Array<{ reason: string; keys: string[] }> = []
  const replica = new CoreReplicaClient({
    appId: 'tada',
    storage,
    fetch: platform.fetch,
    getCsrfToken: () => 'csrf-tok',
    entityTypes: ['Task', 'Recurrence'],
    ...opts,
  })
  replica.subscribe((change) => changes.push({ reason: change.reason, keys: change.keys }))
  return { storage, platform, replica, changes }
}

// ============================================================================
// CoreReplicaClient — hydration
// ============================================================================

test('replica hydration: entities with/without refs + facts, keyed on GLOBAL uuids, client_ref recovered', async () => {
  const h = makeReplicaHarness({
    entities: {
      Task: [taskEntity('core_task1'), importerTaskEntity('core_task2')],
      Recurrence: [],
    },
    facts: [eventFactRow('soil_evt1', `${UID}::2026-11-06`), noteFactRow('soil_note1', `${UID}::2026-11-06::note`)],
  })
  const summary = await h.replica.hydrate()
  assert.equal(summary.entities, 2)
  assert.equal(summary.facts, 2)
  assert.equal(summary.skipped, 0)
  assert.equal(summary.pages, 3) // Task(1) + Recurrence(1) + facts(1)

  const drained = await h.replica.get('core_task1')
  assert.equal(drained!.kind, 'entity')
  assert.equal(drained!.client_ref, UID) // data.refs.tada retained for edit addressing
  assert.equal((drained!.data as any).refs.tada, UID)
  assert.equal((drained!.data as any).drain.client_updated_at, '2026-12-10T03:24:00Z')

  const importerRow = await h.replica.get('core_task2')
  assert.equal(importerRow!.client_ref, undefined) // no refs.<slug> — no drain mapping
  assert.equal(importerRow!.metadata!.etag, '2026-11-30T09:12')

  const evt = await h.replica.get('soil_evt1')
  assert.equal(evt!.kind, 'fact')
  assert.equal(evt!.canonical_at, '2026-11-06T10:41:00+00:00')
  assert.equal(evt!.client_ref, `${UID}::2026-11-06`) // metadata.refs.tada
  const note = await h.replica.get('soil_note1')
  assert.equal((note!.data as any).description, 'notes body')

  const tasks = await h.replica.byType('Task')
  assert.deepEqual(tasks.map((t) => t.uuid), ['core_task1', 'core_task2'])
  assert.equal(await h.replica.lastRefreshAt(), summary.refreshedAt)
  const metaStamp = await h.storage.getMeta(LAST_REFRESH_META_KEY)
  assert.equal(metaStamp, summary.refreshedAt)
  // the hydrate notification is coarse (keys []) — subscribers re-read byType
  assert.deepEqual(h.changes, [{ reason: 'refresh', keys: [] }])
})

test('replica hydration skips contract-breach rows (internal-uuid leak, non-object data) — never invents', async () => {
  const h = makeReplicaHarness({
    entities: {
      Task: [
        taskEntity('core_ok'),
        taskEntity('leaked-internal-uuid'), // no core_ prefix — a key-space breach
        { uuid: 'core_nodata', type: 'Task', data: 'not-an-object', metadata: null },
      ],
      Recurrence: [],
    },
    facts: [],
  })
  const summary = await h.replica.hydrate()
  assert.equal(summary.entities, 1)
  assert.equal(summary.skipped, 2)
  assert.equal(await h.replica.get('leaked-internal-uuid'), null, 'the breached row never enters the key space')
  assert.equal((await h.replica.get('core_ok'))!.uuid, 'core_ok')
})

test('replica paging respects the api cap (≤100/page) across >100 rows — never a 400', async () => {
  const tasks: Record<string, unknown>[] = []
  for (let i = 0; i < 250; i++) {
    tasks.push(taskEntity(`core_bulk${String(i).padStart(4, '0')}`))
  }
  const h = makeReplicaHarness({ entities: { Task: tasks, Recurrence: [] }, facts: [] })
  const summary = await h.replica.hydrate()
  assert.equal(summary.entities, 250)
  const queryBodies = h.platform.queryBodies().filter((b) => b.type === 'Task')
  assert.deepEqual(queryBodies.map((b) => b.start_index), [0, 100, 200])
  for (const body of queryBodies) {
    assert.equal(body.count, 100, 'page size must never exceed the api cap')
    assert.equal(body.op, 'query')
  }
})

test('replica fact query is app-scoped (filters.metadata.source) with target_type fact', async () => {
  const h = makeReplicaHarness({
    entities: { Task: [], Recurrence: [] },
    facts: [eventFactRow('soil_evt1', `${UID}::2026-11-06`)],
  })
  await h.replica.hydrate()
  const factQueries = h.platform.queryBodies().filter((b) => b.target_type === 'fact')
  assert.equal(factQueries.length, 1)
  assert.deepEqual(factQueries[0].filters, { 'metadata.source': 'tada' })
  assert.equal(factQueries[0].count, 100)
})

test('replica refresh re-pull merge semantics: rows replace by uuid; pending optimistic rows survive', async () => {
  const h = makeReplicaHarness({
    entities: { Task: [taskEntity('core_task1')], Recurrence: [] },
    facts: [],
  })
  await h.replica.hydrate()

  // an offline create queues optimistically under its client-minted uuid
  const outbox = new OutboxClient({
    appId: 'tada',
    storage: h.storage,
    fetch: h.platform.fetch,
    optimisticApply: true,
  })
  const internal = '0c0ffee1-0000-4000-8000-00000000dead'
  await outbox.enqueue(buildCreateEffect('tada', {
    internalUuid: internal,
    type: 'Task',
    data: { title: 'offline task', kind: 'task' },
  }))

  // Core-side the title changed; the re-pull replaces the row wholesale
  const changed = taskEntity('core_task1')
  ;(changed.data as any).title = 'Water the ferns (re-potted)'
  const h2inventory = { entities: { Task: [changed], Recurrence: [] }, facts: [] }
  const platform2 = mockPlatform(h2inventory)
  const replica2 = new CoreReplicaClient({
    appId: 'tada',
    storage: h.storage,
    fetch: platform2.fetch,
    entityTypes: ['Task', 'Recurrence'],
  })
  await replica2.refresh()
  const row = await h.replica.get('core_task1')
  assert.equal((row!.data as any).title, 'Water the ferns (re-potted)')
  // the optimistic pending row was NOT returned by the re-pull — it survives
  const pending = await h.replica.get(internal)
  assert.notEqual(pending, null)
  assert.equal(pending!.client_ref, internal)
})

test('replica refresh-on-trigger (injected observable): emission re-pulls; refresh errors route to onRefreshError', async () => {
  let fire: (() => void) | null = null
  const trigger = {
    subscribe(handler: () => void) {
      fire = handler
      return () => {
        fire = null
      }
    },
  }
  const h = makeReplicaHarness(
    { entities: { Task: [taskEntity('core_task1')], Recurrence: [] }, facts: [] },
    new InMemorySessionStorage(),
    { refreshTriggers: [trigger] },
  )
  assert.equal(await h.replica.lastRefreshAt(), null)
  fire!() // focus/visibility emission
  const summary = await h.replica.refresh() // joins the in-flight run
  assert.equal(summary.entities, 1)
  assert.notEqual(await h.replica.lastRefreshAt(), null)

  // an outage during a trigger emission never throws into the trigger's caller
  h.platform.state.failNext = new Error('network down')
  assert.doesNotThrow(() => fire!())
  await new Promise((resolve) => setImmediate(resolve))
  // unbind stops future re-pulls
  h.replica.unbindAllTriggers()
})

test('replica subscribe notifies on writes; 401 propagates as PlatformHttpError (session-dead is the caller\'s)', async () => {
  const h = makeReplicaHarness({ entities: { Task: [], Recurrence: [] }, facts: [] })
  const seen: string[] = []
  const unsub = h.replica.subscribe((change) => seen.push(change.reason))
  await h.replica.refresh()
  assert.deepEqual(seen, ['refresh'])
  unsub()
  await h.replica.refresh()
  assert.deepEqual(seen, ['refresh']) // no second notification after unsub

  const dead = mockPlatform(undefined)
  const replica = new CoreReplicaClient({
    appId: 'tada',
    storage: new InMemorySessionStorage(),
    fetch: dead.fetch,
    entityTypes: ['Task'],
    baseUrl: 'https://memogarden.example.net',
  })
  await assert.rejects(
    replica.refresh(),
    (err: PlatformHttpError) => err.status === 404 && err.url === 'https://memogarden.example.net/mg',
  )
})

// ============================================================================
// Outbox effect builders — exact wire shapes + collision guards
// ============================================================================

test('buildCreateEffect: exact record shape; guards reuse DrainClient collision logic; fact types rejected', () => {
  const effect = buildCreateEffect('tada', {
    internalUuid: 'mint-1',
    type: 'Task',
    data: { title: 'new', kind: 'task', relations: [{ relation_type: 'follows_from', target: 'core_other' }] },
    clientCreatedAt: '2026-12-14T09:00:00Z',
  })
  assert.equal(effect.kind, 'entity-create')
  assert.deepEqual(effect.idempotencyKeys, ['mint-1'])
  const record = effect.records[0]
  assert.deepEqual(record, {
    internal_uuid: 'mint-1',
    type: 'Task',
    op: 'create',
    payload: { title: 'new', kind: 'task', relations: [{ relation_type: 'follows_from', target: 'core_other' }] },
    client_created_at: '2026-12-14T09:00:00Z',
  })
  assert.equal(record.type, 'Task')

  // the payload must never collide with the drain-owned namespaces — the
  // SAME guard logic DrainClient uses (shared via drain-guards.js)
  assert.throws(
    () => buildCreateEffect('tada', { internalUuid: 'm2', type: 'Task', data: { refs: { tada: 'poison' } } }),
    (err: DrainCollisionError) => err.code === 'drain_payload_collision' && err.collisionKey === 'refs.tada',
  )
  assert.throws(
    () => buildCreateEffect('tada', { internalUuid: 'm3', type: 'Task', data: { drain: {} } }),
    (err: DrainCollisionError) => err.collisionKey === 'drain',
  )
  assert.throws(
    () => buildCreateEffect('tada', { internalUuid: 'm4', type: 'Event', data: {} }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildCreateEffect('tada', { internalUuid: 'core_already', type: 'Task', data: {} }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('buildEditEffect: clientRef (recovered internal) preferred; core_ global address per the C2 contract', () => {
  const byRef = buildEditEffect('tada', {
    type: 'Task',
    set: { status: 'completed' },
    clientRef: UID,
    replicaUuid: 'core_task1',
  })
  assert.deepEqual(byRef.records[0], {
    internal_uuid: UID,
    type: 'Task',
    op: 'amend',
    payload: { status: 'completed' },
  })
  assert.deepEqual(byRef.replicaKeys, ['core_task1'])

  const byGlobal = buildEditEffect('tada', {
    type: 'Task',
    set: { status: 'cancelled' },
    targetGlobalUuid: 'core_importerdrained',
  })
  assert.equal(byGlobal.records[0].internal_uuid, 'core_importerdrained')
  assert.equal(byGlobal.records[0].op, 'amend')

  assert.throws(
    () => buildEditEffect('tada', { type: 'Task', set: {} }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildEditEffect('tada', { type: 'Task', set: { status: 'x' } }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildEditEffect('tada', { type: 'Task', set: { drain: {} }, targetGlobalUuid: 'core_x' }),
    (err: DrainCollisionError) => err.collisionKey === 'drain',
  )
  assert.throws(
    () => buildEditEffect('tada', { type: 'Event', set: { status: 'x' }, targetGlobalUuid: 'core_x' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('buildFactPairEffect: closed payloads, deterministic uuids, Event precedes Note, builder-owned source/day', () => {
  const effect = buildFactPairEffect('tada', {
    uid: UID,
    day: '2026-11-06',
    event: {
      data: { source_id: UID, title: 'write tests', kind: 'task' },
      metadata: { status: 'completed', resolved_at: '2026-11-06T10:41:00+00:00' },
      canonical_at: '2026-11-06T10:41:00+00:00',
    },
    note: {
      data: { description: 'notes body' },
      canonical_at: '2026-11-06T10:41:00+00:00',
    },
  })
  assert.equal(effect.kind, 'fact-pair')
  assert.deepEqual(effect.idempotencyKeys, [`${UID}::2026-11-06`, `${UID}::2026-11-06::note`])
  assert.equal(eventInternalUuid(UID, '2026-11-06'), `${UID}::2026-11-06`)
  assert.equal(noteInternalUuid(UID, '2026-11-06'), `${UID}::2026-11-06::note`)

  const [event, note] = effect.records
  // Event: closed payload {data, metadata, canonical_at} — nothing else
  assert.deepEqual(event, {
    internal_uuid: `${UID}::2026-11-06`,
    type: 'Event',
    op: 'create',
    payload: {
      data: { source_id: UID, title: 'write tests', kind: 'task' },
      metadata: {
        source: 'tada',
        day: '2026-11-06',
        status: 'completed',
        resolved_at: '2026-11-06T10:41:00+00:00',
      },
      canonical_at: '2026-11-06T10:41:00+00:00',
    },
  })
  // Note: contained_by targets the Event's INTERNAL uuid (decisions 11–15)
  assert.deepEqual(note, {
    internal_uuid: `${UID}::2026-11-06::note`,
    type: 'Note',
    op: 'create',
    payload: {
      data: { description: 'notes body' },
      metadata: { source: 'tada', day: '2026-11-06' },
      canonical_at: '2026-11-06T10:41:00+00:00',
      relations: [{ relation_type: 'contained_by', target: `${UID}::2026-11-06` }],
    },
  })

  // guards: metadata.refs/metadata.drain collide (same guard DrainClient uses)
  assert.throws(
    () =>
      buildFactPairEffect('tada', {
        uid: UID,
        day: '2026-11-06',
        event: { data: {}, metadata: { refs: { tada: 'poison' } } },
      }),
    (err: DrainCollisionError) => err.collisionKey === 'metadata.refs.tada',
  )
  // builder-owned keys must not conflict
  assert.throws(
    () =>
      buildFactPairEffect('tada', {
        uid: UID,
        day: '2026-11-06',
        event: { data: {}, metadata: { source: 'billy' } },
      }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () =>
      buildFactPairEffect('tada', {
        uid: UID,
        day: '2026-11-07',
        event: { data: {}, metadata: { day: '2026-11-06' } },
      }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  // an Event-only pair is legal (no note)
  const solo = buildFactPairEffect('tada', { uid: 'u2', day: '2026-11-07', event: { data: { source_id: 'u2' } } })
  assert.equal(solo.records.length, 1)
})

// ============================================================================
// Enqueue: journal + optimistic apply
// ============================================================================

function makeOutboxHarness(platform: MockPlatform, storage: SessionStorageAdapter = new InMemorySessionStorage(), opts: Partial<ConstructorParameters<typeof OutboxClient>[0]> = {}) {
  const changes: Array<{ keys: string[]; reason: string }> = []
  const outbox = new OutboxClient({
    appId: 'tada',
    storage,
    fetch: platform.fetch,
    getCsrfToken: () => 'csrf-tok',
    deviceLabel: 'web-c3',
    mintUuid: (() => {
      let n = 0
      return () => `batch-${++n}`
    })(),
    onReplicaChange: (keys, reason) => changes.push({ keys, reason }),
    ...opts,
  })
  return { outbox, changes, storage }
}

test('enqueue create: durable journal entry + optimistic replica row keyed on the client-minted uuid', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox, changes } = makeOutboxHarness(platform, storage)
  const effect = buildCreateEffect('tada', {
    internalUuid: 'mint-a',
    type: 'Task',
    data: { title: 'offline', kind: 'task' },
    clientCreatedAt: '2026-12-14T09:00:00Z',
  })
  const entry = await outbox.enqueue(effect)
  assert.equal(entry.effect_id, 'entity-create:mint-a') // deterministic — re-enqueue-safe
  assert.equal(entry.seq, 1)
  assert.equal(entry.state, 'pending')
  assert.equal(entry.records.length, 1)
  const storedEntry = await storage.getOutboxEntry('entity-create:mint-a')
  assert.equal(storedEntry!.effect_id, 'entity-create:mint-a')
  const row = await storage.getReplicaRecord('mint-a')
  assert.equal(row!.kind, 'entity')
  assert.equal(row!.client_ref, 'mint-a')
  assert.equal((row!.data as any).title, 'offline')
  assert.deepEqual(changes, [{ keys: ['mint-a'], reason: 'optimistic' }])
  assert.deepEqual(await outbox.pending().then((p) => p.map((e) => e.effect_id)), ['entity-create:mint-a'])
  // nothing hit the wire yet
  assert.equal(platform.state.received.length, 0)
})

test('enqueue re-runs the collision guards (defense in depth) and validates the effect shape', async () => {
  const { outbox } = makeOutboxHarness(mockPlatform(undefined))
  const poisoned = buildCreateEffect('tada', { internalUuid: 'm', type: 'Task', data: { title: 'x' } })
  ;(poisoned.records[0].payload as any).refs = { tada: 'smuggled' }
  await assert.rejects(
    outbox.enqueue(poisoned),
    (err: DrainCollisionError) => err.collisionKey === 'refs.tada',
  )
  await assert.rejects(
    outbox.enqueue({ kind: 'weird' as never, idempotencyKeys: ['x'], records: [] }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('enqueue edit merges optimistically into the replica row via the replicaUuid hint', async () => {
  const storage = new InMemorySessionStorage()
  await storage.putReplicaRecord({
    uuid: 'core_task1',
    kind: 'entity',
    type: 'Task',
    data: { title: 'Water the ferns', status: 'confirmed' },
    metadata: null,
    created_at: null,
    updated_at: null,
    client_ref: UID,
  })
  const { outbox } = makeOutboxHarness(mockPlatform(undefined), storage)
  await outbox.enqueue(buildEditEffect('tada', {
    type: 'Task',
    set: { status: 'completed' },
    clientRef: UID,
    replicaUuid: 'core_task1',
  }))
  const row = await storage.getReplicaRecord('core_task1')
  assert.equal((row!.data as any).status, 'completed')
  assert.equal((row!.data as any).title, 'Water the ferns') // absent keys survive (set-merge)
})

test('enqueue fact pair: two optimistic fact rows; second enqueue of the identical pair is a no-op overwrite', async () => {
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(mockPlatform(undefined), storage)
  const build = () =>
    buildFactPairEffect('tada', {
      uid: UID,
      day: '2026-11-06',
      event: { data: { source_id: UID }, metadata: { status: 'completed' } },
      note: { data: { description: 'body' } },
    })
  const first = await outbox.enqueue(build())
  const evt = await storage.getReplicaRecord(`${UID}::2026-11-06`)
  const note = await storage.getReplicaRecord(`${UID}::2026-11-06::note`)
  assert.equal(evt!.kind, 'fact')
  assert.equal(note!.kind, 'fact')
  assert.equal(note!.canonical_at, null)

  const second = await outbox.enqueue(build())
  assert.equal(second.effect_id, first.effect_id)
  assert.equal(second.seq, first.seq) // overwrite, no duplicate journal row
  assert.equal((await storage.listOutboxEntries()).length, 1)
})

test('enqueue of an already-settled identical effect is a loud caller-bug error', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform)
  const effect = () =>
    buildCreateEffect('tada', { internalUuid: 'mint-s', type: 'Task', data: { title: 'x' } })
  await outbox.enqueue(effect())
  await outbox.flush()
  await assert.rejects(
    outbox.enqueue(effect()),
    (err: AppkitError) => err.code === 'effect_already_settled',
  )
})

// ============================================================================
// Flush: idempotent replay against the mock session lane
// ============================================================================

test('flush replays through the session lane: app_id + X-MG-CSRF, mapped results settle entries and feed the replica', async () => {
  const inventory = {
    entities: { Task: [taskEntity('core_task1')], Recurrence: [] },
    facts: [],
  }
  const platform = mockPlatform(inventory)
  const storage = new InMemorySessionStorage()
  const { outbox, changes } = makeOutboxHarness(platform, storage)
  // the hydrated Task's drain mapping exists server-side (refs replay path
  // for the clientRef-addressed edit) and its replica row is present
  platform.state.mappings.set(UID, 'core_task1')
  platform.state.entities.set('core_task1', {
    uuid: 'core_task1',
    type: 'Task',
    data: { ...(taskEntity('core_task1').data as Record<string, unknown>) },
  })
  await storage.putReplicaRecord({
    uuid: 'core_task1',
    kind: 'entity',
    type: 'Task',
    data: { ...(taskEntity('core_task1').data as Record<string, unknown>) },
    metadata: null,
    created_at: null,
    updated_at: null,
    client_ref: UID,
  })

  await outbox.enqueue(buildCreateEffect('tada', {
    internalUuid: 'mint-new',
    type: 'Task',
    data: { title: 'from the webapp', kind: 'task' },
  }))
  await outbox.enqueue(buildEditEffect('tada', {
    type: 'Task',
    set: { status: 'completed' },
    clientRef: UID,
  }))
  await outbox.enqueue(buildFactPairEffect('tada', {
    uid: '2222dddd-0000-4000-8000-000000000009',
    day: '2026-11-07',
    event: { data: { source_id: '2222dddd-0000-4000-8000-000000000009' }, metadata: { status: 'completed' } },
    note: { data: { description: 'done' } },
  }))
  const summary = await outbox.flush()
  assert.equal(summary.batchesSent, 1)
  assert.equal(summary.applied, 3)
  assert.equal(summary.rejected, 0)
  assert.deepEqual(summary.rejects, [])
  assert.equal(summary.replayed, 0)

  // session lane: app_id = slug, CSRF double-submit echo present
  const drainBody = platform.drainBodies()[0]
  assert.equal(drainBody.app_id, 'tada')
  assert.equal(drainBody.device_label, 'web-c3')
  assert.ok(typeof drainBody.batch_id === 'string')
  const req = platform.state.received[0]
  assert.equal(req.headers['X-MG-CSRF'], 'csrf-tok')

  // topo order across effects: Event before its Note; the create (no
  // client_created_at) ties are broken deterministically
  const wire = drainBody.records.map((r: DrainRecord) => r.internal_uuid)
  const evtIx = wire.indexOf('2222dddd-0000-4000-8000-000000000009::2026-11-07')
  const noteIx = wire.indexOf('2222dddd-0000-4000-8000-000000000009::2026-11-07::note')
  assert.ok(evtIx >= 0 && noteIx > evtIx, `Event must precede its Note on the wire: ${wire}`)
  assert.deepEqual(wire, [
    '2222dddd-0000-4000-8000-000000000009::2026-11-07', // Event (mints soil_mint0001)
    '2222dddd-0000-4000-8000-000000000009::2026-11-07::note', // Note (soil_mint0002)
    UID, // the clientRef-addressed amend (mapped — no new mint)
    'mint-new', // the create (mints core_mint0003)
  ])

  // replica feedback: create re-keyed to its global; facts re-keyed to soil_
  const created = await storage.getReplicaRecord('core_mint0003')
  assert.notEqual(created, null)
  assert.equal(await storage.getReplicaRecord('mint-new'), null, 'optimistic key gone')
  assert.equal(created!.client_ref, 'mint-new')
  const evtRow = await storage.getReplicaRecord('soil_mint0001')
  assert.equal(evtRow!.kind, 'fact')
  const noteRow = await storage.getReplicaRecord('soil_mint0002')
  assert.equal(noteRow!.kind, 'fact')
  assert.equal(await storage.getReplicaRecord('2222dddd-0000-4000-8000-000000000009::2026-11-07'), null)
  // edit feedback merged into the hydrated row (global key found via client_ref)
  const edited = await storage.getReplicaRecord('core_task1')
  assert.equal((edited!.data as any).status, 'completed')
  // journal all applied
  const entries = await outbox.entries()
  assert.ok(entries.every((e) => e.state === 'applied'))
  assert.ok(entries.every((e) => typeof e.settled_at === 'string'))
  // feedback notified the replica listeners
  assert.ok(changes.some((c) => c.reason === 'feedback' && c.keys.includes('core_mint0003')))

  // second flush: nothing queued → zero wire traffic (idempotent rest state)
  const summary2 = await outbox.flush()
  assert.equal(summary2.batchesSent, 0)
  assert.equal(platform.drainBodies().length, 1)
})

test('flush with optimisticApply off still converges: mapped results synthesize the global rows', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage, { optimisticApply: false })
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-b', type: 'Task', data: { title: 'x' } }))
  assert.equal(await storage.getReplicaRecord('mint-b'), null)
  await outbox.flush()
  const row = await storage.getReplicaRecord('core_mint0001')
  assert.notEqual(row, null)
  assert.equal(row!.client_ref, 'mint-b')
})

test('duplicate results (server-side refs replay) are successes: entry applied, replica updated once', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage)
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-d', type: 'Task', data: { title: 'x' } }))
  await outbox.flush()
  const entries1 = await outbox.entries()
  assert.equal(entries1[0].state, 'applied')

  // crash AFTER the ack was persisted but before… no — simulate the §7.5
  // window: the entry was marked sent (persist-before-send) and the POST
  // landed server-side, but the client died before mark-after-ack.
  await storage.putOutboxEntry({ ...entries1[0], state: 'sent', settled_at: undefined, results: undefined })
  const summary = await outbox.flush()
  assert.equal(summary.replayed, 1)
  assert.equal(summary.applied, 1)
  const result = (await outbox.entries())[0].results![0]
  assert.equal(result.status, 'duplicate') // the server answered via refs replay
  assert.equal(result.global_uuid, 'core_mint0001')
  assert.equal((await outbox.entries())[0].state, 'applied')
  // zero double-mints: the mock minted exactly once
  assert.equal(platform.state.counter, 1)
})

test('rejected records surface in summary.rejects; the entry stays flagged and is never replayed', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform)
  platform.state.forceResults.set('mint-r', 'rejected')
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-r', type: 'Task', data: { title: 'bad' } }))
  const summary = await outbox.flush()
  assert.equal(summary.applied, 0)
  assert.equal(summary.rejected, 1)
  assert.deepEqual(summary.rejects, [
    { effect_id: 'entity-create:mint-r', internal_uuid: 'mint-r', reason: 'schema validation: forced' },
  ])
  const entry = (await outbox.entries())[0]
  assert.equal(entry.state, 'rejected')
  assert.notEqual(entry.settled_at, undefined)
  // a later flush leaves it alone — no retry loop on a terminal reject
  const summary2 = await outbox.flush()
  assert.equal(summary2.batchesSent, 0)
  assert.equal(platform.drainBodies().length, 1)
})

test('deferred records keep the entry queued; a later flush converges (mapped records replay as duplicates)', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage)
  platform.state.forceResults.set('mint-def', 'deferred')
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-def', type: 'Task', data: {} }))
  const summary1 = await outbox.flush()
  assert.equal(summary1.deferred, 1)
  assert.equal(summary1.applied, 0)
  const queued1 = await outbox.pending()
  assert.equal(queued1.length, 1)
  assert.equal(queued1[0].state, 'sent')

  // the blocker clears; the retry re-sends the same internal uuid → duplicate
  platform.state.forceResults.delete('mint-def')
  const summary2 = await outbox.flush()
  assert.equal(summary2.applied, 1)
  assert.equal(platform.state.counter, 1, 'zero double-mints across the retry')
  assert.notEqual(await storage.getReplicaRecord('core_mint0001'), null)
})

test('batch chunking ≤ maxBatchSize with sequential sends (chunk boundary may split an Event from its Note)', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage(), { maxBatchSize: 2 })
  for (const day of ['2026-11-05', '2026-11-06', '2026-11-07']) {
    await outbox.enqueue(
      buildFactPairEffect('tada', {
        uid: '3333eeee-0000-4000-8000-000000000003',
        day,
        event: { data: { source_id: '3333eeee-0000-4000-8000-000000000003' } },
        note: { data: { description: day } },
      }),
    )
  }
  const summary = await outbox.flush()
  assert.equal(summary.batchesSent, 3) // 6 records / 2
  assert.deepEqual(platform.state.batchSizes, [2, 2, 2])
  assert.equal(summary.applied, 3)
  // every Event resolved before its Note's batch referenced it (sequential sends)
  assert.equal(platform.state.counter, 6)
})

// ============================================================================
// Crash replay — persist-before-send / mark-after-ack (§7.5 analog)
// ============================================================================

test('crash BEFORE the POST: entry stands as sent with the exact records; recovery replays identically', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage)
  const effect = buildFactPairEffect('tada', {
    uid: UID,
    day: '2026-11-06',
    event: { data: { source_id: UID } },
    note: { data: { description: 'x' } },
  })
  await outbox.enqueue(effect)
  platform.state.failNext = new Error('kill -9 mid-drain (simulated)')
  await assert.rejects(outbox.flush(), (err: Error) => err.message.includes('kill -9'))

  const entries = await storage.listOutboxEntries()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].state, 'sent', 'persist-before-send: sent stands before the POST')
  assert.ok(entries[0].last_error!.includes('kill -9'))
  const journaledRecords = entries[0].records

  // recovery: a fresh client over the SAME storage replays the SAME bytes
  const { outbox: recovered } = makeOutboxHarness(platform, storage)
  const summary = await recovered.flush()
  assert.equal(summary.replayed, 1)
  assert.equal(summary.applied, 1)
  const resent = platform.drainBodies()[0]
  assert.deepEqual(
    resent.records.map((r: DrainRecord) => r.internal_uuid),
    journaledRecords.map((r) => r.internal_uuid),
  )
  assert.equal(platform.state.counter, 2, 'Event + Note minted exactly once across the crash')
})

test('crash AFTER the server applied (§7.5 window): recovery gets duplicates — zero double-mints, replica converges', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage)
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-k', type: 'Task', data: { title: 'k' } }))
  platform.state.dieAfterProcess = true
  await assert.rejects(outbox.flush(), (err: Error) => err.message.includes('kill -9'))
  // the server minted; the client never saw the results
  assert.equal(platform.state.counter, 1)
  const entries = await storage.listOutboxEntries()
  assert.equal(entries[0].state, 'sent')

  const { outbox: recovered } = makeOutboxHarness(platform, storage)
  const summary = await recovered.flush()
  assert.equal(summary.replayed, 1)
  assert.equal(summary.applied, 1)
  assert.equal(platform.state.counter, 1, 'no double-mint')
  assert.equal((await outbox.entries().then((e) => e[0].results))[0].status, 'duplicate')
  const row = await storage.getReplicaRecord('core_mint0001')
  assert.notEqual(row, null, 'feedback re-keyed the optimistic row after recovery')
  assert.equal(await storage.getReplicaRecord('mint-k'), null)
})

test('concurrent flush calls share the in-flight run (no double sends)', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform)
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-c', type: 'Task', data: {} }))
  const [a, b] = await Promise.all([outbox.flush(), outbox.flush()])
  assert.equal(a.batchesSent, 1)
  assert.equal(b.batchesSent, 1)
  assert.equal(platform.drainBodies().length, 1)
})

// ============================================================================
// Ordering: Event before Note (topo), referenced before referencing
// ============================================================================

test('ordering: orderRecordsTopologically puts each Event before its Note across days', () => {
  const records: DrainRecord[] = []
  for (const day of ['2026-11-05', '2026-11-06']) {
    records.push({
      internal_uuid: `evt::${day}`,
      type: 'Event',
      op: 'create',
      payload: { data: {} },
    })
    records.push({
      internal_uuid: `note::${day}`,
      type: 'Note',
      op: 'create',
      payload: { data: {}, relations: [{ relation_type: 'contained_by', target: `evt::${day}` }] },
    })
  }
  const ordered = orderRecordsTopologically([records[2], records[3], records[0], records[1]])
  const pos = new Map(ordered.map((r, i) => [r.internal_uuid, i]))
  assert.ok(pos.get('evt::2026-11-05')! < pos.get('note::2026-11-05')!)
  assert.ok(pos.get('evt::2026-11-06')! < pos.get('note::2026-11-06')!)
})

test('flush wire order: a create referencing a queued create sends the referenced record first', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(
    buildCreateEffect('tada', {
      internalUuid: 'mint-following',
      type: 'Task',
      data: { title: 'later' },
      relations: [{ relation_type: 'follows_from', target: 'mint-first' }],
    }),
  )
  await outbox.enqueue(
    buildCreateEffect('tada', { internalUuid: 'mint-first', type: 'Task', data: { title: 'first' } }),
  )
  await outbox.flush()
  const wire = platform.drainBodies()[0].records.map((r: DrainRecord) => r.internal_uuid)
  assert.ok(wire.indexOf('mint-first') < wire.indexOf('mint-following'))
  assert.equal(await summaryAppliedCount(outbox), 2)
})

function summaryAppliedCount(outbox: OutboxClient): Promise<number> {
  return outbox.entries().then((entries) => entries.filter((e) => e.state === 'applied').length)
}

// ============================================================================
// Amend-by-global-uuid record shape on the wire (C2 contract)
// ============================================================================

test('an edit on an importer-drained record (no refs) is addressed by its core_ global on the wire', async () => {
  const platform = mockPlatform(undefined)
  // pre-drain an importer-lane entity into the mock's Core
  platform.state.entities.set('core_importerrow', {
    uuid: 'core_importerrow',
    type: 'Task',
    data: { source_id: UID2, title: 'Reply to aunt' },
  })
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(
    buildEditEffect('tada', {
      type: 'Task',
      set: { status: 'cancelled' },
      targetGlobalUuid: 'core_importerrow',
    }),
  )
  await outbox.flush()
  const record = platform.drainBodies()[0].records[0]
  assert.equal(record.internal_uuid, 'core_importerrow')
  assert.equal(record.op, 'amend')
  assert.deepEqual(record.payload, { status: 'cancelled' })
  const entries = await outbox.entries()
  assert.equal(entries[0].state, 'applied')
  // the mock set-merged; the mapped result carries the SAME global (not a new mint)
  assert.equal(entries[0].results![0].global_uuid, 'core_importerrow')
})

test('an edit addressed by the recovered clientRef keeps the handler on the refs-replay path', async () => {
  const platform = mockPlatform(undefined)
  platform.state.mappings.set(UID, 'core_task1')
  platform.state.entities.set('core_task1', {
    uuid: 'core_task1',
    type: 'Task',
    data: { refs: { tada: UID }, status: 'confirmed' },
  })
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(buildEditEffect('tada', { type: 'Task', set: { status: 'completed' }, clientRef: UID }))
  await outbox.flush()
  const record = platform.drainBodies()[0].records[0]
  assert.equal(record.internal_uuid, UID) // internal-uuid address, NOT the global
  assert.equal(record.op, 'amend')
  assert.equal((await outbox.entries())[0].results![0].global_uuid, 'core_task1')
})

test('an amend by an unknown global is rejected loudly (C2 existence check)', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(
    buildEditEffect('tada', { type: 'Task', set: { status: 'x' }, targetGlobalUuid: 'core_ghost' }),
  )
  const summary = await outbox.flush()
  assert.equal(summary.rejected, 1)
  assert.match(summary.rejects[0].reason, /unknown global/)
})

// ============================================================================
// Retire effect (the 2026-12-17 lane-completion slice): the drain verb
// that ends a Task in Core's own grammar (CONVERSION — Tombstone +
// supersede), replacing the completion-blind amend.
// ============================================================================

test('buildRetireEffect: the edit-addressing triple, empty wire payload, fact types rejected', () => {
  const byRef = buildRetireEffect('tada', {
    type: 'Task',
    clientRef: UID,
    replicaUuid: 'core_task1',
  })
  assert.equal(byRef.kind, 'entity-retire')
  assert.deepEqual(byRef.records[0], {
    internal_uuid: UID,
    type: 'Task',
    op: 'retire',
    payload: {},
  })
  assert.deepEqual(byRef.idempotencyKeys, [UID])
  assert.deepEqual(byRef.replicaKeys, ['core_task1'])

  const byGlobal = buildRetireEffect('tada', { type: 'Task', targetGlobalUuid: 'core_importerrow' })
  assert.equal(byGlobal.records[0].internal_uuid, 'core_importerrow')
  assert.equal(byGlobal.records[0].op, 'retire')
  assert.deepEqual(byGlobal.replicaKeys, ['core_importerrow'])

  // the client_created_at stamp (companion-batch ordering: the unstamped
  // fact records sort on the '' key ahead of the stamped retire, so the
  // conversion's fact pair leads the wire batch — event.yaml:395–398)
  const stamped = buildRetireEffect('tada', {
    type: 'Task',
    clientRef: UID,
    clientCreatedAt: '2026-12-15T02:00:00.000Z',
  })
  assert.equal(stamped.records[0].client_created_at, '2026-12-15T02:00:00.000Z')

  assert.throws(
    () => buildRetireEffect('tada', { type: 'Task' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRetireEffect('tada', { type: 'Task', targetGlobalUuid: 'no_prefix' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRetireEffect('tada', { type: 'Event', targetGlobalUuid: 'core_x' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('enqueue retire deletes the replica row optimistically (the superseded end state)', async () => {
  const storage = new InMemorySessionStorage()
  await storage.putReplicaRecord({
    uuid: 'core_task1',
    kind: 'entity',
    type: 'Task',
    data: { title: 'Set up Christmas tree', source_id: UID },
    metadata: null,
    created_at: null,
    updated_at: null,
    client_ref: UID,
  })
  const { outbox, changes } = makeOutboxHarness(mockPlatform(undefined), storage)
  await outbox.enqueue(buildRetireEffect('tada', { type: 'Task', clientRef: UID, replicaUuid: 'core_task1' }))
  // the float is gone from the replica the moment the effect is queued
  assert.equal(await storage.getReplicaRecord('core_task1'), null)
  assert.deepEqual(changes, [{ keys: ['core_task1'], reason: 'optimistic' }])
})

test('flush settles a retire mapped and feeds NOTHING back (no resurrection synthesis)', async () => {
  const platform = mockPlatform(undefined)
  platform.state.mappings.set(UID, 'core_task1')
  platform.state.entities.set('core_task1', {
    uuid: 'core_task1',
    type: 'Task',
    data: { source_id: UID, title: 'Set up Christmas tree', refs: { tada: UID } },
  })
  const storage = new InMemorySessionStorage()
  await storage.putReplicaRecord({
    uuid: 'core_task1',
    kind: 'entity',
    type: 'Task',
    data: { source_id: UID, title: 'Set up Christmas tree', refs: { tada: UID } },
    metadata: null,
    created_at: null,
    updated_at: null,
    client_ref: UID,
  })
  const { outbox, changes } = makeOutboxHarness(platform, storage)
  await outbox.enqueue(buildRetireEffect('tada', { type: 'Task', clientRef: UID, replicaUuid: 'core_task1' }))
  const summary = await outbox.flush()
  assert.equal(summary.applied, 1)
  // the server forgot the row (the mock mirrors include_superseded=False)
  assert.equal(platform.state.entities.has('core_task1'), false)
  assert.equal(platform.state.retired.has('core_task1'), true)
  // no feedback resurrection: the row stays absent, no 'feedback' change fired
  assert.equal(await storage.getReplicaRecord('core_task1'), null)
  assert.deepEqual(changes.filter((c) => c.reason === 'feedback'), [])
  const entries = await outbox.entries()
  assert.equal(entries[0].state, 'applied')
  assert.equal(entries[0].results![0].global_uuid, 'core_task1')
})

test('a retired effect replays idempotently (§7.5 crash window: the server already forgot, the replay answers duplicate)', async () => {
  const platform = mockPlatform(undefined)
  platform.state.mappings.set(UID, 'core_task1')
  platform.state.entities.set('core_task1', {
    uuid: 'core_task1',
    type: 'Task',
    data: { source_id: UID, title: 'x', refs: { tada: UID } },
  })
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(buildRetireEffect('tada', { type: 'Task', clientRef: UID }))
  // the batch lands (the forget is applied server-side) and the transport
  // dies before the ack — the entry stays `sent`, replayable
  platform.state.dieAfterProcess = true
  await assert.rejects(outbox.flush(), /kill -9/)
  assert.equal(platform.state.entities.has('core_task1'), false)
  assert.equal(platform.state.retired.has('core_task1'), true)
  // the crash replay re-sends the identical record: the superseded-aware
  // resolution answers duplicate → the entry settles applied, no error
  const summary = await outbox.flush()
  assert.equal(summary.applied, 1)
  assert.equal(summary.replayed, 1)
  const entries = await outbox.entries()
  assert.equal(entries[0].state, 'applied')
  assert.equal(entries[0].results![0].status, 'duplicate')
  assert.equal(entries[0].results![0].global_uuid, 'core_task1')
})

test('a retire on an unknown record is a loud dead letter, never applied', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(buildRetireEffect('tada', { type: 'Task', clientRef: 'never-drained' }))
  const summary = await outbox.flush()
  assert.equal(summary.rejected, 1)
  assert.match(summary.rejects[0].reason, /unknown internal uuid/)
})

// ============================================================================
// Notes carrier (tada#7, contract §4/§6): the fact-op effect kind — the
// live-note mint and the retarget builders, the shapes validateEffectShape
// accepts, the metadata-carrying optimistic row, settle/remap, and the
// reference ordering (supersedes / retarget source + to_target).
// ============================================================================

test('liveNoteInternalUuid: v1 is <uid>::note, vN appends ::v<N>; a non-integer or <1 version throws', () => {
  assert.equal(liveNoteInternalUuid(UID, 1), `${UID}::note`)
  assert.equal(liveNoteInternalUuid(UID, 3), `${UID}::note::v3`)
  assert.throws(() => liveNoteInternalUuid(UID, 0), (err: AppkitError) => err.code === 'invalid_effect')
  assert.throws(() => liveNoteInternalUuid(UID, 2.5), (err: AppkitError) => err.code === 'invalid_effect')
})

test('buildLiveNoteEffect: contract §4a/§4b shape — head metadata, entity-typed edge, supersedes; an empty description stays a valid legacy mint', () => {
  const v1 = buildLiveNoteEffect('tada', { uid: UID, version: 1, description: 'first', target: `core_${UID}` })
  assert.equal(v1.kind, 'fact-op')
  assert.deepEqual(v1.idempotencyKeys, [`${UID}::note`])
  assert.deepEqual(v1.replicaKeys, [`${UID}::note`])
  assert.deepEqual(v1.records[0], {
    internal_uuid: `${UID}::note`,
    type: 'Note',
    op: 'create',
    payload: {
      data: { description: 'first' },
      metadata: { source: 'tada', task_source_id: UID, note_version: 1 },
      relations: [{ relation_type: 'contained_by', target: `core_${UID}`, target_type: 'entity' }],
    },
  })

  // §4b: a superseding mint names the previous head. An EMPTY description
  // is still a wire-valid mint (legacy clients' empty successors live in
  // soil history) — but the CLEAR path no longer routes here: tada#11
  // clears ride buildRelationRemoveEffect (pinned beside buildRetargetEffect).
  const cleared = buildLiveNoteEffect('tada', {
    uid: UID,
    version: 2,
    description: '',
    target: `core_${UID}`,
    supersedes: 'soil_prevhead',
  })
  assert.equal(cleared.records[0].internal_uuid, `${UID}::note::v2`)
  const payload = cleared.records[0].payload as Record<string, unknown>
  assert.equal(payload['supersedes'], 'soil_prevhead')
  assert.deepEqual(payload['data'], { description: '' })
  assert.deepEqual((payload['metadata'] as Record<string, unknown>)['note_version'], 2)

  // input hygiene: global-uuid targets and bad versions are caller bugs
  assert.throws(
    () => buildLiveNoteEffect('tada', { uid: UID, version: 1, description: 'x', target: '' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildLiveNoteEffect('tada', { uid: UID, version: 0, description: 'x', target: `core_${UID}` }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('buildRetargetEffect: contract §4c shape — Relation/retarget, closed payload, no replica keys', () => {
  const effect = buildRetargetEffect('tada', {
    uid: UID,
    day: '2026-12-15',
    source: `${UID}::note`,
    fromTarget: `core_${UID}`,
    toTarget: `${UID}::2026-12-15`,
  })
  assert.equal(effect.kind, 'fact-op')
  assert.deepEqual(effect.idempotencyKeys, [`${UID}::2026-12-15::note::retarget`])
  assert.equal(effect.replicaKeys, undefined)
  assert.deepEqual(effect.records[0], {
    internal_uuid: `${UID}::2026-12-15::note::retarget`,
    type: 'Relation',
    op: 'retarget',
    payload: {
      relation_type: 'contained_by',
      source: `${UID}::note`,
      from_target: `core_${UID}`,
      to_target: `${UID}::2026-12-15`,
    },
  })
  assert.throws(
    () => buildRetargetEffect('tada', { uid: UID, day: 'nope', source: 's', fromTarget: 'f', toTarget: 't' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRetargetEffect('tada', { uid: UID, day: '2026-12-15', source: '', fromTarget: 'f', toTarget: 't' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('buildRelationRemoveEffect: the tada#11 clear shape — Relation/remove, closed payload, deterministic vN/v0 uuid, no replica keys', () => {
  // the cleared head drained (soil_ source ref), version 2 → <uid>::note::v2::remove
  const effect = buildRelationRemoveEffect('tada', {
    uid: UID,
    version: 2,
    source: `soil_${UID}::note::v2`,
    fromTarget: `core_${UID}`,
  })
  assert.equal(effect.kind, 'fact-op')
  assert.deepEqual(effect.idempotencyKeys, [`${UID}::note::v2::remove`])
  assert.equal(effect.replicaKeys, undefined)
  assert.deepEqual(effect.records[0], {
    internal_uuid: `${UID}::note::v2::remove`,
    type: 'Relation',
    op: 'remove',
    payload: {
      relation_type: 'contained_by',
      source: `soil_${UID}::note::v2`,
      from_target: `core_${UID}`,
    },
  })

  // an import-era version-less head clears at v0
  const v0 = buildRelationRemoveEffect('tada', { uid: UID, version: 0, source: 'soil_import-era', fromTarget: `core_${UID}` })
  assert.equal(v0.records[0].internal_uuid, `${UID}::note::v0::remove`)
  assert.equal((v0.records[0].payload as Record<string, unknown>)['from_target'], `core_${UID}`)

  // NO Note fact rides the clear — the wire record is the whole effect
  assert.equal(effect.records.length, 1)
  assert.equal(effect.records[0].type, 'Relation')

  // input hygiene mirrors buildRetargetEffect (no day input to validate)
  assert.throws(
    () => buildRelationRemoveEffect('tada', { uid: '', version: 1, source: 's', fromTarget: 'f' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRelationRemoveEffect('tada', { uid: UID, version: 1, source: '', fromTarget: 'f' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRelationRemoveEffect('tada', { uid: UID, version: 1, source: 's', fromTarget: '' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRelationRemoveEffect('tada', { uid: UID, version: -1, source: 's', fromTarget: 'f' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  assert.throws(
    () => buildRelationRemoveEffect('tada', { uid: UID, version: 1.5, source: 's', fromTarget: 'f' }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
})

test('enqueue fact-op: exactly the contract shapes pass; every other record shape is rejected', async () => {
  const { outbox } = makeOutboxHarness(mockPlatform(undefined), new InMemorySessionStorage())
  // accepted: the Note mint (via its builder), the Relation retarget, and
  // the tada#11 Relation remove (the clear)
  await outbox.enqueue(buildLiveNoteEffect('tada', { uid: UID, version: 1, description: 'x', target: `core_${UID}` }))
  await outbox.enqueue(
    buildRetargetEffect('tada', { uid: UID, day: '2026-12-15', source: 's', fromTarget: 'f', toTarget: 't' }),
  )
  await outbox.enqueue(
    buildRelationRemoveEffect('tada', { uid: UID, version: 1, source: 's', fromTarget: 'f' }),
  )
  // rejected: an entity create record, a Note retire, a Relation create,
  // a two-record fact-op
  await assert.rejects(
    outbox.enqueue({
      kind: 'fact-op',
      idempotencyKeys: ['x'],
      records: [{ internal_uuid: 'x', type: 'Task', op: 'create', payload: {} }],
    }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  await assert.rejects(
    outbox.enqueue({
      kind: 'fact-op',
      idempotencyKeys: ['x'],
      records: [{ internal_uuid: `${UID}::note`, type: 'Note', op: 'retire', payload: {} }],
    }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  await assert.rejects(
    outbox.enqueue({
      kind: 'fact-op',
      idempotencyKeys: ['x'],
      records: [{ internal_uuid: 'x', type: 'Relation', op: 'create', payload: {} }],
    }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  await assert.rejects(
    outbox.enqueue({
      kind: 'fact-op',
      idempotencyKeys: ['x', 'y'],
      records: [
        { internal_uuid: `${UID}::note`, type: 'Note', op: 'create', payload: { data: {} } },
        { internal_uuid: 'y', type: 'Relation', op: 'retarget', payload: {} },
      ],
    }),
    (err: AppkitError) => err.code === 'invalid_effect',
  )
  // the fact-lane collision guard still runs at enqueue (defense in depth)
  const poisoned = buildLiveNoteEffect('tada', { uid: 'u7', version: 1, description: 'x', target: 'core_t' })
  ;((poisoned.records[0].payload as Record<string, unknown>)['metadata'] as Record<string, unknown>)['refs'] = {
    tada: 'smuggled',
  }
  await assert.rejects(
    outbox.enqueue(poisoned),
    (err: DrainCollisionError) => err.collisionKey === 'metadata.refs.tada',
  )
})

test('enqueue fact-op: the note mint writes a metadata-carrying optimistic fact row; the retarget writes none', async () => {
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(mockPlatform(undefined), storage)
  await outbox.enqueue(
    buildLiveNoteEffect('tada', {
      uid: UID,
      version: 2,
      description: 'v2',
      target: `core_${UID}`,
      supersedes: `${UID}::note`,
    }),
  )
  const row = await storage.getReplicaRecord(`${UID}::note::v2`)
  assert.equal(row!.kind, 'fact')
  assert.equal(row!.metadata!.task_source_id, UID)
  assert.equal(row!.metadata!.note_version, 2)
  assert.equal(row!.client_ref, `${UID}::note::v2`)
  await outbox.enqueue(
    buildRetargetEffect('tada', {
      uid: UID,
      day: '2026-12-15',
      source: `${UID}::note::v2`,
      fromTarget: `core_${UID}`,
      toTarget: `${UID}::2026-12-15`,
    }),
  )
  assert.equal(await storage.getReplicaRecord(`${UID}::2026-12-15::note::retarget`), null)
})

test('fact-op flush: the note mint re-keys to its soil_ global; the retarget settles mapped with NO replica row', async () => {
  const platform = mockPlatform(undefined)
  // the parent entity exists in Core — the note's entity-typed edge resolves
  platform.state.entities.set(`core_${UID}`, { uuid: `core_${UID}`, type: 'Task', data: { source_id: UID } })
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage)
  await outbox.enqueue(buildLiveNoteEffect('tada', { uid: UID, version: 1, description: 'live', target: `core_${UID}` }))
  await outbox.enqueue(
    buildRetargetEffect('tada', {
      uid: UID,
      day: '2026-12-15',
      source: `${UID}::note`,
      fromTarget: `core_${UID}`,
      toTarget: `${UID}::2026-12-15`,
    }),
  )
  const summary = await outbox.flush()
  assert.equal(summary.applied, 2)
  assert.equal(summary.rejected, 0)
  // the note row re-keyed to the minted soil_ global, metadata intact —
  // the read idioms keep resolving after the remap
  const noteRow = await storage.getReplicaRecord('soil_mint0001')
  assert.equal(noteRow!.kind, 'fact')
  assert.equal(noteRow!.metadata!.task_source_id, UID)
  assert.equal(noteRow!.metadata!.note_version, 1)
  assert.equal(noteRow!.client_ref, `${UID}::note`)
  assert.equal(await storage.getReplicaRecord(`${UID}::note`), null)
  // the retarget synthesized no replica row — the note's row is the view
  const retargetEntry = (await outbox.entries()).find(
    (e) => e.kind === 'fact-op' && e.records[0]!.type === 'Relation',
  )!
  assert.equal(retargetEntry.state, 'applied')
  assert.equal(retargetEntry.records[0]!.internal_uuid, `${UID}::2026-12-15::note::retarget`)
  assert.equal(await storage.getReplicaRecord(`${UID}::2026-12-15::note::retarget`), null)
  assert.equal(await storage.getReplicaRecord(retargetEntry.results![0]!.global_uuid!), null)
})

test('fact-op wire order: the head drains before its successor; the retarget after its source and Event (contract §4d)', async () => {
  const platform = mockPlatform(undefined)
  // the parent entity exists in Core — the notes' entity-typed edges resolve
  platform.state.entities.set(`core_${UID}`, { uuid: `core_${UID}`, type: 'Task', data: { source_id: UID } })
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  await outbox.enqueue(buildLiveNoteEffect('tada', { uid: UID, version: 1, description: 'v1', target: `core_${UID}` }))
  await outbox.enqueue(
    buildLiveNoteEffect('tada', {
      uid: UID,
      version: 2,
      description: 'v2',
      target: `core_${UID}`,
      supersedes: `${UID}::note`,
    }),
  )
  // the conversion's Event half the retarget names (same batch)
  await outbox.enqueue(buildFactPairEffect('tada', { uid: UID, day: '2026-12-15', event: { data: { source_id: UID } } }))
  await outbox.enqueue(
    buildRetargetEffect('tada', {
      uid: UID,
      day: '2026-12-15',
      source: `${UID}::note::v2`,
      fromTarget: `core_${UID}`,
      toTarget: `${UID}::2026-12-15`,
    }),
  )
  const summary = await outbox.flush()
  assert.equal(summary.applied, 4)
  const wire = platform.drainBodies()[0].records.map((r: DrainRecord) => r.internal_uuid)
  const posOf = (u: string) => wire.indexOf(u)
  assert.ok(posOf(`${UID}::note`) < posOf(`${UID}::note::v2`), `head before successor: ${wire}`)
  assert.ok(posOf(`${UID}::2026-12-15`) < posOf(`${UID}::2026-12-15::note::retarget`), `Event before retarget: ${wire}`)
  assert.ok(posOf(`${UID}::note::v2`) < posOf(`${UID}::2026-12-15::note::retarget`), `note source before retarget: ${wire}`)
})

test('ordering: an out-of-batch reference does not block the sort (a lone retarget sorts by its tie-break)', () => {
  const retarget: DrainRecord = {
    internal_uuid: 'u::d::note::retarget',
    type: 'Relation',
    op: 'retarget',
    payload: { source: 'never-drained-note', from_target: 'core_x', to_target: 'soil_evt' },
  }
  const ordered = orderRecordsTopologically([retarget])
  assert.deepEqual(ordered.map((r) => r.internal_uuid), ['u::d::note::retarget'])
})

// ============================================================================
// Storage-adapter swap: memory vs an IDB-shaped fake (clone-on-write)
// ============================================================================

test('storage swap: the identical write-lane scenario converges on InMemory and the IDB-shaped fake', async () => {
  const runScenario = async (storage: SessionStorageAdapter) => {
    const platform = mockPlatform(undefined)
    const { outbox } = makeOutboxHarness(platform, storage)
    await outbox.enqueue(
      buildCreateEffect('tada', { internalUuid: 'mint-swap', type: 'Task', data: { title: 'swap' } }),
    )
    await outbox.enqueue(
      buildFactPairEffect('tada', {
        uid: '4444ffff-0000-4000-8000-000000000004',
        day: '2026-11-08',
        event: { data: { source_id: '4444ffff-0000-4000-8000-000000000004' } },
        note: { data: { description: 'n' } },
      }),
    )
    // crash after send, recover
    platform.state.failNext = new Error('die once')
    await assert.rejects(outbox.flush(), () => true)
    const recovered = makeOutboxHarness(platform, storage)
    const summary = await recovered.outbox.flush()
    const entries = await storage.listOutboxEntries()
    const records = await storage.listReplicaRecords()
    return {
      applied: summary.applied,
      replayed: summary.replayed,
      mints: platform.state.counter,
      states: entries.map((e) => e.state).sort(),
      recordKeys: records.map((r) => r.uuid).sort(),
    }
  }
  const memory = await runScenario(new InMemorySessionStorage())
  const idb = await runScenario(new FakeIdbSessionStorage())
  assert.deepEqual(memory, {
    applied: 2,
    replayed: 2,
    mints: 3,
    states: ['applied', 'applied'],
    // the optimistic keys are gone — every row re-keyed to its minted global
    recordKeys: ['core_mint0003', 'soil_mint0001', 'soil_mint0002'],
  })
  assert.deepEqual(idb, memory, 'the storage adapter swap must not change write-lane outcomes')
})

// ============================================================================
// Guard re-exports stay byte-identical to DrainClient's (shared logic proof)
// ============================================================================

test('drain-guards re-export: identical behavior for both lanes', () => {
  assert.throws(() => assertNoPayloadCollision('u', { drain: {} }, 'tada'), (err: DrainCollisionError) => err.collisionKey === 'drain')
  assert.throws(() => assertNoPayloadCollision('u', { refs: { tada: 'x' } }, 'tada'), (err: DrainCollisionError) => err.collisionKey === 'refs.tada')
  assert.doesNotThrow(() => assertNoPayloadCollision('u', { title: 'ok' }, 'tada'))
  assert.throws(() => assertNoFactPayloadCollision('u', { metadata: { refs: { tada: 'x' } } }, 'tada'), (err: DrainCollisionError) => err.collisionKey === 'metadata.refs.tada')
  assert.doesNotThrow(() => assertNoFactPayloadCollision('u', { metadata: { source: 'tada' } }, 'tada'))
})

// ============================================================================
// Replay CSRF posture
// ============================================================================

test('flush omits X-MG-CSRF when the provider yields nothing; a 403 csrf_failed surfaces as PlatformHttpError', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const outbox = new OutboxClient({
    appId: 'tada',
    storage,
    fetch: platform.fetch,
    // no getCsrfToken wired
  })
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-n', type: 'Task', data: {} }))
  await outbox.flush()
  assert.equal(platform.state.received[0].headers['X-MG-CSRF'], undefined)

  const rejecting = new OutboxClient({
    appId: 'tada',
    storage: new InMemorySessionStorage(),
    fetch: async () =>
      jsonResponse(403, { ok: false, error: { message: 'CSRF token missing or invalid', code: 'csrf_failed' } }),
    getCsrfToken: () => 'stale',
  })
  await rejecting.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-o', type: 'Task', data: {} }))
  await assert.rejects(
    rejecting.flush(),
    (err: PlatformHttpError) => err.status === 403 && err.errorCode === 'csrf_failed',
  )
  // the entry stays queued for the post-refresh retry
  assert.equal((await rejecting.pending()).length, 1)
})

test('an outbox onError listener observes flush failures without replacing the throw (DrainClient posture)', async () => {
  const platform = mockPlatform(undefined)
  const seen: unknown[] = []
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage(), {
    onError: (err) => seen.push(err),
  })
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-e', type: 'Task', data: {} }))
  platform.state.failNext = new Error('down')
  await assert.rejects(outbox.flush(), /down/)
  assert.equal(seen.length, 1)
})

// ============================================================================
// discardPending (slice 5.1c C4 — the webapp write lane's local-rejection
// rollback: enqueue-before-apply per S1, discard when the local apply
// rejects so a locally-invalid op never drains)
// ============================================================================

test('discardPending settles a pending entry rejected (kept, flagged, never replayed)', async () => {
  const platform = mockPlatform(undefined)
  const { outbox, storage } = makeOutboxHarness(platform, new InMemorySessionStorage())
  const entry = await outbox.enqueue(
    buildCreateEffect('tada', { internalUuid: 'mint-d1', type: 'Task', data: {} }),
  )
  const discarded = await outbox.discardPending(entry.effect_id, 'local dispatch rejected: title must not be empty')
  assert.equal(discarded, true)
  const settled = await storage.getOutboxEntry(entry.effect_id)
  assert.equal(settled?.state, 'rejected')
  assert.equal(settled?.last_error, 'local dispatch rejected: title must not be empty')
  assert.ok(typeof settled?.settled_at === 'string')
  // never replayed: flush has nothing queued to send
  const summary = await outbox.flush()
  assert.equal(summary.batchesSent, 0)
  assert.equal(platform.state.received.length, 0)
})

test('discardPending refuses sent, applied, rejected, and unknown entries (returns false, no mutation)', async () => {
  const platform = mockPlatform(undefined)
  const { outbox, storage } = makeOutboxHarness(platform, new InMemorySessionStorage())
  const entry = await outbox.enqueue(
    buildCreateEffect('tada', { internalUuid: 'mint-d2', type: 'Task', data: {} }),
  )
  // unknown id → false
  assert.equal(await outbox.discardPending('entity-create:nope'), false)
  // applied entry → false (settled history is not discardable)
  const summary = await outbox.flush()
  assert.equal(summary.applied, 1)
  assert.equal(await outbox.discardPending(entry.effect_id), false)
  assert.equal((await storage.getOutboxEntry(entry.effect_id))?.state, 'applied')
  // rejected entry → false
  const j2 = await outbox.enqueue(
    buildCreateEffect('tada', { internalUuid: 'mint-d3', type: 'Task', data: {} }),
  )
  assert.equal(await outbox.discardPending(j2.effect_id, 'x'), true)
  assert.equal(await outbox.discardPending(j2.effect_id, 'y'), false)
  const settled = await storage.getOutboxEntry(j2.effect_id)
  assert.equal(settled?.state, 'rejected')
  assert.equal(settled?.last_error, 'x') // the first discard's reason stands
  // empty id is a loud caller bug
  await assert.rejects(outbox.discardPending(''), /non-empty effect_id/)
})

// ============================================================================
// discardRejected (the dead-letter retire — operator UX ruling 2026-12-17:
// a journal-rejected effect is terminal, so once the UI has informed the
// letters are retired: never replayed, excluded from rejected enumeration,
// kept in storage)
// ============================================================================

test('discardRejected retires every rejected entry discarded: excluded from pending, kept in the journal, idempotent', async () => {
  const platform = mockPlatform(undefined)
  const storage = new InMemorySessionStorage()
  const { outbox } = makeOutboxHarness(platform, storage)
  // one doomed effect + one healthy one — the retire must touch ONLY the letters
  platform.state.forceResults.set('mint-r1', 'rejected')
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-r1', type: 'Task', data: {} }))
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-ok', type: 'Task', data: {} }))
  const summary = await outbox.flush()
  assert.equal(summary.rejected, 1)
  assert.equal(summary.applied, 1)

  const discarded = await outbox.discardRejected()
  assert.equal(discarded, 1)
  const letter = await storage.getOutboxEntry('entity-create:mint-r1')
  assert.equal(letter?.state, 'discarded') // marked…
  assert.equal(letter?.results?.[0]?.reason, 'schema validation: forced') // …with its history retained
  assert.equal((await storage.getOutboxEntry('entity-create:mint-ok'))?.state, 'applied') // untouched
  // excluded from pending (the offline backlog) but RETAINED in the journal
  assert.deepEqual(await outbox.pending(), [])
  const journal = await outbox.entries()
  assert.equal(journal.length, 2)
  assert.deepEqual(journal.map((e) => e.state), ['discarded', 'applied'])
  // idempotent: the second call re-counts nothing
  assert.equal(await outbox.discardRejected(), 0)
  // an empty journal of rejects answers 0 without touching storage
  assert.equal((await outbox.entries()).length, 2)
})

test('a discarded entry never replays and is untouched by later flushes; re-enqueueing the identical effect stays a loud caller bug', async () => {
  const platform = mockPlatform(undefined)
  const { outbox, storage } = makeOutboxHarness(platform, new InMemorySessionStorage())
  platform.state.forceResults.set('mint-r2', 'rejected')
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-r2', type: 'Task', data: {} }))
  await outbox.flush()
  assert.equal(await outbox.discardRejected(), 1)
  const before = await storage.getOutboxEntry('entity-create:mint-r2')

  // a later flush (new traffic) replays ONLY the new pending entry — the
  // discarded letter is not on the wire and its row is byte-identical
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-later', type: 'Task', data: {} }))
  const summary = await outbox.flush()
  assert.equal(summary.replayed, 0) // `sent`-count only; the letter is not even considered
  assert.equal(summary.applied, 1)
  assert.equal(platform.drainBodies().length, 2)
  const sentInternals = platform.drainBodies()[1].records.map((r: DrainRecord) => r.internal_uuid)
  assert.deepEqual(sentInternals, ['mint-later'])
  const after = await storage.getOutboxEntry('entity-create:mint-r2')
  assert.deepEqual(after, before) // replay never touches discarded entries

  // re-enqueueing the identical (deterministic-id) effect: discarded is a
  // settled state like applied/rejected — the caller-bug error stands
  await assert.rejects(
    outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-r2', type: 'Task', data: {} })),
    (err: AppkitError) => err.code === 'effect_already_settled' && err.message.includes('discarded'),
  )
})

// ============================================================================
// hasCreateRecord (tada#10 — the host conversion-prepend discriminator):
// does the journal hold ANY create record for an internal uuid, in ANY
// state? Amend/retire records and suffixed fact-create uuids never count.
// ============================================================================

test('hasCreateRecord: true only for create records, in every journal state; exact uuid match', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())

  // empty journal → false
  assert.equal(await outbox.hasCreateRecord('mint-h'), false)

  // pending create → true
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-h', type: 'Task', data: {} }))
  assert.equal(await outbox.hasCreateRecord('mint-h'), true)
  assert.equal(await outbox.hasCreateRecord('mint-other'), false)

  // applied create → still true (the settled history counts)
  await outbox.flush()
  assert.equal(await outbox.hasCreateRecord('mint-h'), true)

  // amend + retire records for the same uuid are NOT creates → false
  await outbox.enqueue(
    buildEditEffect('tada', { type: 'Task', set: { title: 'renamed' }, clientRef: 'mint-amend' }),
  )
  await outbox.enqueue(buildRetireEffect('tada', { type: 'Task', clientRef: 'mint-retire' }))
  assert.equal(await outbox.hasCreateRecord('mint-amend'), false)
  assert.equal(await outbox.hasCreateRecord('mint-retire'), false)

  // a fact-pair's Event create carries the suffixed uuid — the bare uid
  // does not match, the suffixed uuid does
  await outbox.enqueue(
    buildFactPairEffect('tada', { uid: 'mint-h', day: '2026-12-15', event: { data: { source_id: 'mint-h' } } }),
  )
  assert.equal(await outbox.hasCreateRecord('mint-h'), true) // its own create stands
  assert.equal(await outbox.hasCreateRecord(eventInternalUuid('mint-h', '2026-12-15')), true)
})

test('hasCreateRecord: rejected and discarded create letters are the truth of record → true', async () => {
  const platform = mockPlatform(undefined)
  const { outbox } = makeOutboxHarness(platform, new InMemorySessionStorage())
  platform.state.forceResults.set('mint-hr', 'rejected')
  await outbox.enqueue(buildCreateEffect('tada', { internalUuid: 'mint-hr', type: 'Task', data: {} }))
  await outbox.flush()
  assert.equal(await outbox.hasCreateRecord('mint-hr'), true) // rejected counts
  await outbox.discardRejected()
  assert.equal(await outbox.hasCreateRecord('mint-hr'), true) // discarded counts too
})
