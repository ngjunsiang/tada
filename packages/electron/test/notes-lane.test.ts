/**
 * Notes-lane tests (tada#8 desktop parity + the tada#11 clearing switch):
 * the contract §6 head idioms over the cached rows, the §6 edge gate + the
 * cleared-registry disqualifiers (drained v>=1 whose SERVER-READ relations
 * lack the edge → not a candidate — a row with no relations key is never
 * edge-gated; optimistic + v0 rows always resolve), the webapp-decider
 * translation (mint v1 / no-op on same text / supersede v(N+1) with the
 * read-through-remap ref / the Relation-remove clear + registry entry on
 * cleared notes — the amended P2, NO empty successor; the re-add version
 * rule), the registry's persistence, the queue's re-emit-until-acked
 * settle (mapped/duplicate prune, deferred keep, rejected drop), the
 * pull's converge-and-prune, and the composite fact source.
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
    row({ uuid: 'soil_done', taskSourceId: 'u1', version: null }), // done-phase, v0 — never edge-gated
    row({ uuid: 'soil_v2', taskSourceId: 'u1', version: 2, target: 'core_u1' }), // tada-minted: edge-bearing
    row({ uuid: 'soil_v1', taskSourceId: 'u1', version: 1, target: 'core_u1' }),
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
    row({ uuid: 'soil_b', version: 2, target: 'core_u1', updatedAt: '2026-01-01T00:00:00Z' }),
    row({ uuid: 'soil_a', version: 2, target: 'core_u1', updatedAt: '2026-01-02T00:00:00Z' }),
  ]
  assert.equal(noteHeadRowFromRows(rows, 'u1')?.uuid, 'soil_a')
})

// ============================================================================
// tada#11 — the §6 edge gate + the cleared registry (the read refinement)
// ============================================================================

test('§6 edge gate: a drained v>=1 row without the contained_by edge is NOT a candidate', () => {
  // the WALKED cleared shape: the edge was removed and the answer echoes an
  // EMPTY relations array (a row with NO relations key is "not read yet" —
  // never gated; see the feedback-only test below)
  const cleared = { ...row({ uuid: 'soil_v2', taskSourceId: 'u1', version: 2 }), relations: [] }
  const rows = [cleared, row({ uuid: 'soil_v1', taskSourceId: 'u1', version: 1, target: 'core_u1' })]
  const head = noteHeadRowFromRows(rows, 'u1')
  assert.ok(head, 'the lower edged version still resolves')
  assert.equal(head.uuid, 'soil_v1', 'the edge-less v2 is skipped, v1 wins')
  // and when the cleared row is the ONLY candidate, there is no head at all
  assert.equal(noteHeadRowFromRows([cleared], 'u1'), null)
})

test('§6 edge gate: a feedback-only row (soil_ uuid, no relations key) is STILL the head — only server-read relations count (pre-merge fix 2027-01-01)', () => {
  // a cached soil_ row whose relations were never read: undefined = "not
  // read yet", NOT "no edge". As built the gate read that as edge-absent
  // and hid the just-synced note until the next pull.
  const synced = row({ uuid: 'soil_synced', taskSourceId: 'u1', version: 1 })
  assert.equal(synced.relations, undefined) // the fixture IS the feedback-only shape
  assert.equal(noteHeadRowFromRows([synced], 'u1', [])?.uuid, 'soil_synced')
})

test('§6 edge gate: optimistic internal-uuid rows and v0 rows still resolve (never edge-gated)', () => {
  // the optimistic mint→read window: internal uuid, metadata idioms only, no relations
  const optimistic = row({ uuid: 'u1::note::v3', taskSourceId: 'u1', version: 3 })
  assert.equal(noteHeadRowFromRows([optimistic], 'u1')?.uuid, 'u1::note::v3')
  // import-era + done-phase v0 rows keep resolving via metadata alone
  const importEra = row({ uuid: 'soil_import', taskSourceId: 'u1', version: null })
  const donePhase = row({ uuid: 'soil_done', taskSourceId: 'u1', version: 0 })
  assert.equal(noteHeadRowFromRows([importEra], 'u1')?.uuid, 'soil_import')
  assert.equal(noteHeadRowFromRows([donePhase], 'u1')?.uuid, 'soil_done')
})

test('cleared registry: version <= entry.version is filtered; a re-add above it resolves', () => {
  const registry = [{ uid: 'u1', version: 2, headRef: 'soil_v2' }]
  const rows = [
    row({ uuid: 'soil_v2', taskSourceId: 'u1', version: 2, target: 'core_u1' }), // edge still echoed (stale)
    row({ uuid: 'soil_v1', taskSourceId: 'u1', version: 1, target: 'core_u1' }),
  ]
  // no registry → v2 wins as before
  assert.equal(noteHeadRowFromRows(rows, 'u1')?.uuid, 'soil_v2')
  // the registry disqualifies v2 AND v1 (the clearing surface's immediate convergence)
  const gated = noteHeadRowFromRows(rows, 'u1', registry)
  assert.equal(gated, null)
  // a re-add at v3 resolves even with the entry standing (self-expiring)
  const rows3 = [...rows, row({ uuid: 'u1::note::v3', taskSourceId: 'u1', version: 3 })]
  assert.equal(noteHeadRowFromRows(rows3, 'u1', registry)?.uuid, 'u1::note::v3')
  // a foreign uid's entry gates nothing
  assert.equal(noteHeadRowFromRows(rows, 'u1', [{ uid: 'other', version: 9, headRef: 'x' }])?.uuid, 'soil_v2')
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

test('decider: cleared notes → the Relation/remove edge op + registry entry (amended P2 — NO empty successor)', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'to be cleared' })
    await h.lane.onPut(item)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' }))
    const records = await h.lane.collect()
    // the remove record rides the queue; NO empty Note successor anywhere
    const remove = records.find((r) => r.internal_uuid === `${item.uid}::note::v1::remove`)!
    assert.ok(remove, 'the edge-removal record is enqueued (tada#11)')
    assert.equal(remove.type, 'Relation')
    assert.equal(remove.op, 'remove')
    assert.deepEqual(remove.payload as Record<string, any>, {
      relation_type: 'contained_by',
      source: `${item.uid}::note`, // pending head → internal ref (read-through-remap)
      from_target: item.uid, // entity ref, pending → internal uid
    })
    assert.ok(
      !records.some((r) => r.type === 'Note' && (r.payload as Record<string, any>)['data']?.['description'] === ''),
      'NO empty successor mint (the amended P2)',
    )
    // the registry entry landed (uid, version, read-through-remap headRef)
    assert.deepEqual(h.lane.allNoteClears(), [
      { uid: item.uid, version: 1, headRef: `${item.uid}::note` },
    ])
    // the head reads blank IMMEDIATELY (the registry converges this surface)
    assert.equal(await h.lane.headTextFor(item.uid), undefined)
  } finally {
    await h.cleanup()
  }
})

test('decider: the clear of a DRAINED edge-bearing head uses the soil_ ref and v0 clears import-era heads', async () => {
  const h = await makeLane()
  try {
    // a drained head: the clear sources the soil_ global through the remap
    const item = makeItem({ notes: 'drained' })
    await h.lane.onPut(item)
    await h.localStore.recordRemap({ [`${item.uid}::note`]: 'soil_note-global' })
    // simulate the pulled row (the optimistic twin was replaced by Core truth)
    await h.lane.pullNotes(async () => ({
      results: [
        {
          uuid: 'soil_note-global',
          data: { description: 'drained' },
          metadata: { source: 'tada', task_source_id: item.uid, note_version: 1 },
          relations: [{ relation_type: 'contained_by', target: `core_${item.uid}` }],
        },
      ],
      total: 1,
      count: 1,
    }))
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' }))
    const remove = (await h.lane.collect()).find((r) => r.internal_uuid === `${item.uid}::note::v1::remove`)!
    assert.ok(remove)
    assert.equal((remove.payload as Record<string, any>)['source'], 'soil_note-global')
    assert.equal((remove.payload as Record<string, any>)['from_target'], item.uid)
    assert.deepEqual(h.lane.allNoteClears(), [
      { uid: item.uid, version: 1, headRef: 'soil_note-global' },
    ])

    // an import-era v0 head (a pulled row with no note_version) clears at v0
    const uid2 = makeUid()
    await h.lane.pullNotes(async () => ({
      results: [
        {
          uuid: 'soil_import-era',
          data: { description: 'import era' },
          metadata: { source: 'tada', task_source_id: uid2 },
          relations: [{ relation_type: 'contained_by', target: `core_${uid2}` }],
        },
      ],
      total: 1,
      count: 1,
    }))
    await h.lane.onPut(makeItem({ uid: uid2, notes: '' }))
    const remove0 = (await h.lane.collect()).find((r) => r.internal_uuid === `${uid2}::note::v0::remove`)!
    assert.ok(remove0, 'the version-less head clears at v0')
    assert.deepEqual(h.lane.allNoteClears().find((e) => e.uid === uid2), {
      uid: uid2,
      version: 0,
      headRef: 'soil_import-era',
    })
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

test('re-add after a clear: version = cleared + 1 with supersedes = the cleared headRef (the deterministic-uuid guard)', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'v1' })
    await h.lane.onPut(item)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' })) // the clear
    assert.deepEqual(h.lane.allNoteClears().length, 1)
    // re-add: a blind v1 mint would collide with `${uid}::note` server-side forever
    await h.lane.onPut(makeItem({ uid: item.uid, notes: 'back again' }))
    const records = await h.lane.collect()
    const readd = records.find((r) => r.internal_uuid === `${item.uid}::note::v2`)!
    assert.ok(readd, 'the re-add rides ONE PAST the cleared version')
    assert.equal((readd.payload as Record<string, any>)['supersedes'], `${item.uid}::note`)
    assert.equal((readd.payload as Record<string, any>)['metadata']['note_version'], 2)
    // the optimistic row resolves; the registry entry stays (self-expiring)
    assert.equal(await h.lane.headTextFor(item.uid), 'back again')
    assert.deepEqual(h.lane.allNoteClears().length, 1)
    // and a second clear gets a FRESH deterministic identity (v2::remove)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' }))
    assert.ok(
      (await h.lane.collect()).find((r) => r.internal_uuid === `${item.uid}::note::v2::remove`),
      'clear→re-add→clear gets a new N each time',
    )
    assert.deepEqual(h.lane.allNoteClears().find((e) => e.uid === item.uid), {
      uid: item.uid,
      version: 2,
      headRef: `${item.uid}::note::v2`,
    })
  } finally {
    await h.cleanup()
  }
})

test('re-add with an EMPTY cleared-list after a server-side clear: the walked row (relations: [], v2) floors the version — v3, supersedes = the read-through-remap ref (pre-merge fix 2027-01-01)', async () => {
  const h = await makeLane()
  try {
    const uid = makeUid()
    // the server removed v2's edge (walked: the answer echoes relations:
    // []) and NO registry entry stands — note-clears.json was wiped. As
    // built the rule minted v1 → `<uid>::note`, colliding with the live,
    // unlinked v1 (a silent mis-save).
    await h.lane.pullNotes(async () => ({
      results: [
        {
          uuid: 'soil_cleared_v2',
          data: { description: 'gone' },
          metadata: { source: 'tada', task_source_id: uid, note_version: 2 },
          relations: [],
        },
      ],
      total: 1,
      count: 1,
    }))
    assert.deepEqual(h.lane.allNoteClears(), [])
    assert.equal(await h.lane.headTextFor(uid), undefined, 'the gate hides the walked cleared row → no head')
    await h.lane.onPut(makeItem({ uid, notes: 'back again' }))
    const queued = await h.lane.collect()
    assert.ok(!queued.some((r) => r.internal_uuid === `${uid}::note`), 'NO colliding v1 mint')
    const readd = queued.find((r) => r.internal_uuid === `${uid}::note::v3`)!
    assert.ok(readd, 'the re-add rides one past the LATEST row')
    const payload = readd.payload as Record<string, any>
    assert.equal(payload['metadata']['note_version'], 3)
    // supersedes = the latest row's ref through globalRefOf: a drained
    // soil_ uuid has no remap entry → passes through as-is
    assert.equal(payload['supersedes'], 'soil_cleared_v2')
    assert.equal(await h.lane.headTextFor(uid), 'back again') // the optimistic v3 row resolves
  } finally {
    await h.cleanup()
  }
})

test('registry persistence: note-clears.json survives a lane reload (the same store family as the cache)', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'clear me' })
    await h.lane.onPut(item)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' }))
    // a FRESH lane over the same app_local restores the registry + cache + queue
    const fresh = new NoteLane({ localStore: h.localStore, appId: 'tada' })
    await fresh.load()
    assert.deepEqual(fresh.allNoteClears(), [{ uid: item.uid, version: 1, headRef: `${item.uid}::note` }])
    // the restored registry converges the read immediately after a reload
    assert.equal(await fresh.headTextFor(item.uid), undefined)
  } finally {
    await h.cleanup()
  }
})

test('pull convergence with cleared rows: the gate filters the edge-less pulled head; the registry filters a stale-edged one', async () => {
  const h = await makeLane()
  try {
    const item = makeItem({ notes: 'pulled head' })
    await h.lane.onPut(item)
    await h.localStore.recordRemap({ [`${item.uid}::note`]: 'soil_pulled' })
    // THE CLEAR, then the acks (the v1 mint + the remove both drain; the
    // edge is gone server-side)
    await h.lane.onPut(makeItem({ uid: item.uid, notes: '' }))
    await h.lane.onBatchAcked([
      { internal_uuid: `${item.uid}::note`, status: 'mapped', global_uuid: 'soil_pulled' },
      { internal_uuid: `${item.uid}::note::v1::remove`, status: 'mapped', global_uuid: 'soil_removed' },
    ])
    assert.equal(h.lane.pendingCount, 0)
    // the server answer comes back WITHOUT the edge (the removal echoed) —
    // the §6 edge gate alone disqualifies the row (the cross-surface path)
    await h.lane.pullNotes(async () => ({
      results: [
        {
          uuid: 'soil_pulled',
          data: { description: 'pulled head' },
          metadata: { source: 'tada', task_source_id: item.uid, note_version: 1 },
          relations: [],
        },
      ],
      total: 1,
      count: 1,
    }))
    assert.equal(await h.lane.headTextFor(item.uid), undefined, 'edge-less drained v>=1 → not a candidate')

    // now WITHOUT any registry entry for the uid (as on the OTHER surface):
    // the §6 gate is the only filter standing
    const otherUid = makeUid()
    // walked: the edge removed, an EMPTY relations array echoed
    const gateOnly = {
      ...row({ uuid: 'soil_gateonly', taskSourceId: otherUid, version: 2, target: null }),
      relations: [],
    }
    assert.equal(
      noteHeadRowFromRows([gateOnly], otherUid, []),
      null,
      'drained v>=1 + no edge → not a candidate with NO registry entry',
    )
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
