/**
 * Notes-lane tests (tada#8 desktop parity): the contract §6 head idioms
 * over the cached rows, the webapp-decider translation (mint v1 / no-op on
 * same text / supersede v(N+1) with the read-through-remap ref / EMPTY
 * successor on clear — the current ratified semantics, tada#11 parks the
 * relation-removal switch), the queue's re-emit-until-acked settle
 * (mapped/duplicate prune, deferred keep, rejected drop), the pull's
 * converge-and-prune, and the composite fact source.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { LocalStore, type DrainResultStatus } from '@memogarden/appkit'

import { makeItem, makeTempRoot, makeUid } from './helpers.js'
import {
  CompositeFactSource,
  NOTE_EFFECTS_FILE,
  NOTE_FACTS_FILE,
  NoteLane,
  noteHeadRowFromRows,
  noteTextOf,
  noteVersionOf,
} from '../src/notes-lane.js'

async function makeLane(): Promise<{
  lane: NoteLane
  localStore: LocalStore
  cleanup(): Promise<void>
}> {
  const tmp = await makeTempRoot()
  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
  const lane = new NoteLane({ localStore, appId: 'tada' })
  await lane.load()
  return { lane, localStore, cleanup: tmp.cleanup }
}

function row(overrides: {
  uuid: string
  description?: string | null
  taskSourceId?: string | null
  version?: number | null
  target?: string | null
  updatedAt?: string
}): {
  uuid: string
  data: Record<string, unknown>
  metadata: Record<string, unknown> | null
  relations?: Array<{ relation_type: string; target: string }>
  updated_at?: string
} {
  const metadata: Record<string, unknown> = {}
  if (overrides.taskSourceId !== null) metadata['task_source_id'] = overrides.taskSourceId ?? 'u1'
  if (overrides.version !== null) metadata['note_version'] = overrides.version ?? 1
  return {
    uuid: overrides.uuid,
    data: { description: overrides.description === undefined ? 'text' : overrides.description },
    metadata,
    ...(overrides.target
      ? { relations: [{ relation_type: 'contained_by', target: overrides.target }] }
      : {}),
    ...(overrides.updatedAt ? { updated_at: overrides.updatedAt } : {}),
  }
}

// ============================================================================
// Head idioms (contract §6)
// ============================================================================

test('noteVersionOf: missing/metadata-less rows are version 0 (done-phase notes)', () => {
  assert.equal(noteVersionOf(row({ uuid: 'soil_a', version: null })), 0)
  assert.equal(noteVersionOf(row({ uuid: 'soil_a', version: 3 })), 3)
})

test('noteTextOf: trims; a blank description reads as no notes', () => {
  assert.equal(noteTextOf(row({ uuid: 'a', description: '  hello  ' })), 'hello')
  assert.equal(noteTextOf(row({ uuid: 'a', description: '   ' })), undefined)
  assert.equal(noteTextOf(row({ uuid: 'a', description: null })), undefined)
})

test('noteHeadRowFromRows: edge idiom and metadata idiom both match; head = max version', () => {
  const rows = [
    row({ uuid: 'soil_done', taskSourceId: 'u1', version: null }), // done-phase, v0
    row({ uuid: 'soil_v2', taskSourceId: 'u1', version: 2 }),
    row({ uuid: 'soil_v1', taskSourceId: 'u1', version: 1 }),
    row({ uuid: 'other', taskSourceId: 'u2', version: 9 }), // foreign uid
  ]
  const head = noteHeadRowFromRows(rows, 'u1')
  assert.ok(head)
  assert.equal(head.uuid, 'soil_v2')
})

test('noteHeadRowFromRows: edge idiom matches a core_-target edge even without metadata', () => {
  const rows = [row({ uuid: 'soil_edge', taskSourceId: null, version: null, target: 'core_u1' })]
  const head = noteHeadRowFromRows(rows, 'u1')
  assert.ok(head)
  assert.equal(head.uuid, 'soil_edge')
  assert.equal(noteHeadRowFromRows(rows, 'u2'), null)
})

test('noteHeadRowFromRows: equal versions break deterministically on (updated_at, uuid)', () => {
  const rows = [
    row({ uuid: 'soil_b', version: 2, updatedAt: '2026-01-01T00:00:00Z' }),
    row({ uuid: 'soil_a', version: 2, updatedAt: '2026-01-02T00:00:00Z' }),
  ]
  assert.equal(noteHeadRowFromRows(rows, 'u1')?.uuid, 'soil_a')
})

// ============================================================================
// The decider (the webapp noteEffectsFor translation)
// ============================================================================

test('decider: no head + non-blank notes → mint v1, optimistic row, entity-typed target', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: '  buy milk  ' })
    await h.lane.onPut(item)
    assert.equal(h.lane.pendingCount, 1)
    const [record] = await h.lane.collect()
    assert.equal(record.type, 'Note')
    assert.equal(record.op, 'create')
    assert.equal(record.internal_uuid, `${item.uid}::note`)
    const payload = record.payload as Record<string, any>
    assert.deepEqual(payload['data'], { description: 'buy milk' })
    assert.deepEqual(payload['metadata'], {
      source: 'tada',
      task_source_id: item.uid,
      note_version: 1,
    })
    assert.deepEqual(payload['relations'], [
      { relation_type: 'contained_by', target: item.uid, target_type: 'entity' },
    ])
    // the optimistic row makes the head read resolve immediately
    assert.equal(await h.lane.headTextFor(item.uid), 'buy milk')
  } finally {
    await h.cleanup()
  }
})

test('decider: blank notes with no head → no effect', async () => {
  const h = await makeLane()
  try {
    await h.lane.onPut(makeItem({ notes: '' }))
    await h.lane.onPut(makeItem({ notes: '   ' }))
    assert.equal(h.lane.pendingCount, 0)
  } finally {
    await h.cleanup()
  }
})

test('decider: same trimmed text as the head → no effect', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'buy milk' })
    await h.lane.onPut(item)
    const before = await h.lane.collect()
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '  buy milk  ' }))
    assert.deepEqual(await h.lane.collect(), before)
  } finally {
    await h.cleanup()
  }
})

test('decider: changed text → supersede + mint v(N+1) naming the head ref', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'v1 text' })
    await h.lane.onPut(item)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: 'v2 text' }))
    const records = await h.lane.collect()
    // the queue holds BOTH versions until their acks (v1 is still pending —
    // draining it late is harmless: the supersedes chain owns the semantics)
    assert.equal(records.length, 2)
    const v2 = records.find((r) => r.internal_uuid === `${item.uid}::note::v2`)!
    assert.ok(v2, 'v2 minted')
    const payload = v2.payload as Record<string, any>
    assert.deepEqual(payload['data'], { description: 'v2 text' })
    assert.equal(payload['supersedes'], `${item.uid}::note`) // pending head → internal ref
    assert.equal(payload['metadata']['note_version'], 2)
    assert.equal(await h.lane.headTextFor(item.uid), 'v2 text')
  } finally {
    await h.cleanup()
  }
})

test('decider: cleared notes → supersede + mint an EMPTY successor (current P2)', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'to be cleared' })
    await h.lane.onPut(item)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' }))
    const v2 = (await h.lane.collect()).find((r) => r.internal_uuid === `${item.uid}::note::v2`)!
    assert.ok(v2, 'the empty successor is minted (no relation-removal — parked as tada#11)')
    assert.deepEqual((v2.payload as Record<string, any>)['data'], { description: '' })
    assert.equal(
      ((v2.payload as Record<string, any>)['supersedes']),
      `${item.uid}::note`,
    )
    // the blank head reads as "no notes"
    assert.equal(await h.lane.headTextFor(item.uid), undefined)
  } finally {
    await h.cleanup()
  }
})

test('decider: a drained item targets core_<uid> and supersedes via the soil_ global', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'v1' })
    await h.lane.onPut(item)
    await h.localStore.recordRemap({ [item.uid]: 'core_task-global' })
    await h.localStore.recordRemap({ [`${item.uid}::note`]: 'soil_note-global' })
    await h.lane.onPut(makeItem({ uid: item.uid, notes: 'v2' }))
    const v2 = (await h.lane.collect()).find((r) => r.internal_uuid === `${item.uid}::note::v2`)!
    assert.ok(v2)
    const payload = v2.payload as Record<string, any>
    assert.deepEqual(payload['relations'], [
      { relation_type: 'contained_by', target: 'core_task-global', target_type: 'entity' },
    ])
    assert.equal(payload['supersedes'], 'soil_note-global')
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// The queue: re-emit until acked
// ============================================================================

test('queue: collect re-emits until a terminal ack prunes; deferred keeps; rejected drops', async () => {
  const h = await makeLane()
  try {
    const a = makeItem({ notes: 'a' })
    const b = makeItem({ notes: 'b' })
    const c = makeItem({ notes: 'c' })
    await h.lane.onPut(a)
    await h.lane.onPut(b)
    await h.lane.onPut(c)
    assert.equal(h.lane.pendingCount, 3)

    const results: DrainResultStatus[] = [
      { internal_uuid: `${a.uid}::note`, status: 'mapped', global_uuid: `soil_${a.uid}` },
      { internal_uuid: `${b.uid}::note`, status: 'deferred' },
      { internal_uuid: `${c.uid}::note`, status: 'rejected', reason: 'boom' },
    ]
    await h.lane.onBatchAcked(results)
    const uuids = (await h.lane.collect()).map((r) => r.internal_uuid)
    assert.deepEqual(uuids.sort(), [`${b.uid}::note`].sort())
    assert.equal(h.lane.pendingCount, 1)

    // deferred heals on a later run
    await h.lane.onBatchAcked([
      { internal_uuid: `${b.uid}::note`, status: 'duplicate', global_uuid: 'soil_b' },
    ])
    assert.equal(h.lane.pendingCount, 0)

    // persistence survives a reload
    await h.lane.onPut(makeItem({ notes: 'd' }))
    const fresh = new NoteLane({ localStore: h.localStore, appId: 'tada' })
    await fresh.load()
    assert.equal(fresh.pendingCount, 1)
    assert.ok(
      (await fresh.collect())[0]?.internal_uuid.endsWith('::note'),
      'the reloaded queue still carries the queued mint',
    )
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// The pull: converge the cache from Core
// ============================================================================

test('pull: upserts pulled rows, replaces optimistic twins via the remap, prunes vanished soil rows', async () => {
  const h = await makeLane()
  try {
    const uid = makeUid()
    // local optimistic row (pending mint)
    await h.lane.onPut(makeItem({ uid, notes: 'local draft' }))
    // a stale soil row from an earlier pull (since pruned — not in the answer)
    const stale = { uuid: 'soil_stale', data: { description: 'old' }, metadata: { task_source_id: uid, note_version: 9 } }
    await h.localStore.writeAppLocalJson(NOTE_FACTS_FILE, [stale])
    const reloaded = new NoteLane({ localStore: h.localStore, appId: 'tada' })
    await reloaded.load()

    const global = `soil_${uid}::note`
    await h.localStore.recordRemap({ [`${uid}::note`]: global })
    const pulled = {
      uuid: global,
      data: { description: 'pulled truth' },
      metadata: { source: 'tada', task_source_id: uid, note_version: 1 },
      relations: [{ relation_type: 'contained_by', target: `core_${uid}` }],
    }
    const result = await reloaded.pullNotes(async () => ({
      results: [pulled],
      total: 1,
      count: 1,
    }))
    assert.equal(result.pulled, 1)
    assert.ok(result.updated)
    // the optimistic twin (remapped to the pulled global) is replaced by
    // Core truth; the stale soil row is pruned (omitted from the answer)
    assert.equal(await reloaded.headTextFor(uid), 'pulled truth')
    const rows = reloaded.allRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.uuid, global)
    assert.ok(rows[0]?.relations?.length, 'the pulled edge rides the row')
  } finally {
    await h.cleanup()
  }
})

test('pull: optimistic rows never in the answer survive; query failure keeps local', async () => {
  const h = await makeLane()
  try {
    const uid = makeUid()
    await h.lane.onPut(makeItem({ uid, notes: 'pending' })) // internal uuid, never drained
    const failing = new NoteLane({ localStore: h.localStore, appId: 'tada' })
    await failing.load()
    const result = await failing.pullNotes(async () => {
      throw new Error('server down')
    })
    assert.equal(result.pulled, 0)
    assert.equal(result.updated, false)
    assert.equal(await failing.headTextFor(uid), 'pending')
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// CompositeFactSource
// ============================================================================

test('composite: collect concatenates; onBatchAcked fans out', async () => {
  const h = await makeLane()
  try {
    await h.lane.onPut(makeItem({ notes: 'queued' }))
    const other = {
      collect: async () => [
        {
          internal_uuid: 'other::record',
          type: 'Note' as const,
          op: 'create' as const,
          payload: { data: {} },
        },
      ],
      acks: [] as DrainResultStatus[],
      async onBatchAcked(results: DrainResultStatus[]) {
        this.acks = results
      },
    }
    const composite = new CompositeFactSource([h.lane, other])
    const collected = await composite.collect()
    assert.equal(collected.length, 2)
    const results: DrainResultStatus[] = [
      { internal_uuid: `${makeUid()}::note`, status: 'deferred' },
    ]
    await composite.onBatchAcked(results)
    assert.equal(other.acks.length, 1)
    assert.equal(h.lane.pendingCount, 1) // deferred kept
  } finally {
    await h.cleanup()
  }
})

test('lane persistence: cache + queue files ride app_local and reload verbatim', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'durable' })
    await h.lane.onPut(item)
    const facts = await h.localStore.readAppLocalJson<unknown[]>(NOTE_FACTS_FILE)
    const effects = await h.localStore.readAppLocalJson<unknown[]>(NOTE_EFFECTS_FILE)
    assert.ok(Array.isArray(facts) && facts.length === 1)
    assert.ok(Array.isArray(effects) && effects.length === 1)
    const fresh = new NoteLane({ localStore: h.localStore, appId: 'tada' })
    await fresh.load()
    assert.equal(await fresh.headTextFor(item.uid), 'durable')
    assert.equal(fresh.pendingCount, 1)
  } finally {
    await h.cleanup()
  }
})
