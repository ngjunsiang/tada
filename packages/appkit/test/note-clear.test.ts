/**
 * Cleared-notes registry + §6 edge gate semantics (tada#11 clearing
 * switch, `provisional(2026-12-31)`): the entry/predicate gating, the
 * edge gate (a drained v≥1 row whose SERVER-READ relations lack the edge;
 * never-read + optimistic + v0 rows NEVER edge-disqualified — pre-merge
 * fix 2027-01-01), the re-add version rule, and the re-add version
 * floor's row source (`latestNoteRow`). The surfaces' own persistence
 * (session-idb store / app_local json) is pinned on their sides
 * (packages/web + packages/electron test suites).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  edgeGateDisqualifies,
  findNoteClearEntry,
  latestNoteRow,
  noteCleared,
  noteVersionOfRow,
  postClearVersion,
  type NoteClearEntry,
  type NoteClearRow,
} from '../src/session/note-clear.js'

const UID = 'abcd1234-4d5a-4e6f-8000-000000000001'

function entry(over: Partial<NoteClearEntry> = {}): NoteClearEntry {
  return { uid: UID, version: 1, headRef: `soil_${UID}::note`, ...over }
}

function row(over: {
  uuid?: string
  version?: number | null
  withEdge?: boolean
  relations?: NoteClearRow['relations']
  taskSourceId?: string
  updatedAt?: string
}): NoteClearRow {
  const metadata: Record<string, unknown> = {}
  if (over.version !== null) metadata['note_version'] = over.version ?? 1
  if (over.taskSourceId !== undefined) metadata['task_source_id'] = over.taskSourceId
  return {
    uuid: over.uuid ?? `soil_${UID}::note`,
    metadata,
    ...(over.relations !== undefined
      ? { relations: over.relations }
      : over.withEdge
        ? { relations: [{ relation_type: 'contained_by', target: `core_${UID}` }] }
        : {}),
    ...(over.updatedAt !== undefined ? { updated_at: over.updatedAt } : {}),
  }
}

// ============================================================================
// The registry predicate + the re-add version rule
// ============================================================================

test('noteCleared: version <= entry.version disqualifies; higher versions and other uids never', () => {
  const entries = [entry({ version: 2 })]
  assert.equal(noteCleared(entries, UID, 0), true, 'v0 (import-era) below the cleared version')
  assert.equal(noteCleared(entries, UID, 1), true, 'the cleared head itself')
  assert.equal(noteCleared(entries, UID, 2), true, 'the cleared version is inclusive')
  assert.equal(noteCleared(entries, UID, 3), false, 'a re-add above the cleared version resolves')
  assert.equal(noteCleared([], UID, 0), false, 'no registry → nothing disqualified')
  assert.equal(noteCleared(entries, 'other-uid', 1), false, 'a foreign uid is untouched')
})

test('findNoteClearEntry: the one entry per uid, or null', () => {
  assert.deepEqual(findNoteClearEntry([entry()], UID), entry())
  assert.equal(findNoteClearEntry([], UID), null)
  assert.equal(findNoteClearEntry([entry({ uid: 'other' })], UID), null)
})

test('postClearVersion: clearedVersion + 1, null with no entry (the re-add version rule)', () => {
  assert.equal(postClearVersion([entry({ version: 1 })], UID), 2)
  assert.equal(postClearVersion([entry({ version: 0 })], UID), 1, 'an import-era clear re-adds at v1')
  assert.equal(postClearVersion([], UID), null, 'no clear → a plain first mint')
})

// ============================================================================
// The §6 edge gate
// ============================================================================

test('edgeGateDisqualifies: drained v>=1 without the edge is disqualified (the cleared shape)', () => {
  // the WALKED cleared shape: the server removed the edge and its answer
  // echoes an EMPTY relations array (a row with NO relations key is "not
  // read yet" — never gated; pinned in the regression test below)
  assert.equal(edgeGateDisqualifies(row({ relations: [] }), UID), true, 'relations: [] — walked, the edge is gone')
  assert.equal(
    edgeGateDisqualifies(
      row({ relations: [{ relation_type: 'contained_by', target: 'core_other-uid' }] }),
      UID,
    ),
    true,
    'an edge naming someone else is not THE edge',
  )
  assert.equal(
    edgeGateDisqualifies(
      row({ relations: [{ relation_type: 'supersedes', target: `core_${UID}` }] }),
      UID,
    ),
    true,
    'a wrong-relation-type edge does not count as THE edge',
  )
})

test('edgeGateDisqualifies: optimistic internal-uuid rows NEVER (the mint→read window)', () => {
  assert.equal(edgeGateDisqualifies(row({ uuid: `${UID}::note`, withEdge: false }), UID), false)
  assert.equal(
    edgeGateDisqualifies(row({ uuid: `${UID}::note::v3`, withEdge: false }), UID),
    false,
    'a pending vN re-mint resolves via metadata',
  )
})

test('edgeGateDisqualifies: v0 rows NEVER (import-era + done-phase resolve via metadata)', () => {
  assert.equal(edgeGateDisqualifies(row({ version: null, withEdge: false }), UID), false)
  assert.equal(edgeGateDisqualifies(row({ version: 0, withEdge: false }), UID), false)
  assert.equal(
    edgeGateDisqualifies(row({ version: null, withEdge: true }), UID),
    false,
    'an edged v0 row is a candidate (and the gate is moot anyway)',
  )
})

test('edgeGateDisqualifies: the edge itself (or a soil_ v>=1 row carrying it) never disqualifies', () => {
  assert.equal(edgeGateDisqualifies(row({ withEdge: true }), UID), false)
})

test('edgeGateDisqualifies: relations NOT an array = never read from the server → NEVER disqualified (THE pre-merge regression pin, 2027-01-01)', () => {
  // `relations` undefined means "not read yet" (an optimistic row, or one
  // merely re-keyed by drain feedback) — NOT "no edge". As built the gate
  // read it as edge-absent and hid a just-synced note until the next pull
  // (and an edit in that window re-minted v1 → deterministic-uuid collision).
  assert.equal(edgeGateDisqualifies(row({ uuid: `soil_${UID}::note::v3`, version: 3 }), UID), false)
  assert.equal(edgeGateDisqualifies(row({ withEdge: false }), UID), false, 'a soil_ v1 row, no relations key')
  // the WALKED shapes, for contrast
  assert.equal(edgeGateDisqualifies(row({ relations: [] }), UID), true, 'walked, relations: []')
  assert.equal(edgeGateDisqualifies(row({ withEdge: true }), UID), false, 'walked, with the edge')
  assert.equal(edgeGateDisqualifies(row({ version: 0, relations: [] }), UID), false, 'walked v0 with [] → never')
})

test('noteVersionOfRow: missing/invalid metadata note_version reads 0', () => {
  assert.equal(noteVersionOfRow(row({ version: null })), 0)
  assert.equal(noteVersionOfRow(row({ version: 4 })), 4)
  assert.equal(noteVersionOfRow({ uuid: 'soil_x', metadata: null }), 0)
  assert.equal(noteVersionOfRow({ uuid: 'soil_x' }), 0)
})

// ============================================================================
// The re-add version floor's source (pre-merge fix 2027-01-01)
// ============================================================================

test('latestNoteRow: the highest version across EVERY matching row — an edge-less (cleared) row counts, both disqualifiers ignored', () => {
  const v1 = row({ uuid: `soil_${UID}`, version: 1, withEdge: true, taskSourceId: UID })
  // server-cleared: its edge is gone but the fact stays live + pulled, so
  // it is still in the replica — and it still sets the version floor
  const cleared = row({ uuid: `soil_${UID}::note::v2`, version: 2, relations: [], taskSourceId: UID })
  assert.equal(latestNoteRow([v1, cleared], UID)?.uuid, cleared.uuid)
  assert.equal(latestNoteRow([cleared, v1], UID)?.uuid, cleared.uuid, 'order-independent')
  // the edge idiom alone matches (no task_source_id on the row)
  const edgeOnly = row({ uuid: 'soil_edge-only', version: 5, withEdge: true })
  assert.equal(latestNoteRow([cleared, edgeOnly], UID)?.uuid, 'soil_edge-only')
  // the metadata idiom alone matches (no relations on the row)
  const metaOnly = row({ uuid: 'soil_meta-only', version: 7, taskSourceId: UID })
  assert.equal(latestNoteRow([cleared, metaOnly], UID)?.uuid, 'soil_meta-only')
})

test('latestNoteRow: ignores non-matching rows; null when none match', () => {
  const foreignMeta = row({ uuid: 'soil_foreign-meta', version: 9, taskSourceId: 'other-uid' })
  const foreignEdge = row({
    uuid: 'soil_foreign-edge',
    version: 9,
    relations: [{ relation_type: 'contained_by', target: 'core_other-uid' }],
  })
  const wrongType = row({
    uuid: 'soil_wrong-type',
    version: 9,
    relations: [{ relation_type: 'supersedes', target: `core_${UID}` }],
  })
  assert.equal(latestNoteRow([foreignMeta, foreignEdge, wrongType], UID), null, 'nothing under this uid')
  assert.equal(latestNoteRow([], UID), null)
  // a matching LOW version beats higher-versioned non-matches
  const match = row({ uuid: `soil_${UID}`, version: 1, withEdge: true })
  assert.equal(latestNoteRow([foreignMeta, foreignEdge, wrongType, match], UID)?.uuid, match.uuid)
})

test('latestNoteRow: equal versions break on the larger updated_at-then-uuid key (the head resolvers order)', () => {
  const older = row({ uuid: 'soil_b', version: 2, withEdge: true, updatedAt: '2026-01-01T00:00:00Z' })
  const newer = row({ uuid: 'soil_a', version: 2, withEdge: true, updatedAt: '2026-01-02T00:00:00Z' })
  assert.equal(latestNoteRow([older, newer], UID)?.uuid, 'soil_a', 'the later updated_at wins (uuid order alone would say soil_b)')
  const stampedA = row({ uuid: 'soil_a', version: 2, withEdge: true, updatedAt: '2026-01-01T00:00:00Z' })
  const stampedB = row({ uuid: 'soil_b', version: 2, withEdge: true, updatedAt: '2026-01-01T00:00:00Z' })
  assert.equal(latestNoteRow([stampedA, stampedB], UID)?.uuid, 'soil_b', 'equal stamps → the larger uuid')
  assert.equal(latestNoteRow([stampedB, stampedA], UID)?.uuid, 'soil_b', 'order-independent')
  // both unstamped: the key degrades to the uuid alone
  const bareA = row({ uuid: 'soil_a', version: 2, withEdge: true })
  const bareZ = row({ uuid: 'soil_z', version: 2, withEdge: true })
  assert.equal(latestNoteRow([bareA, bareZ], UID)?.uuid, 'soil_z')
  // version always outranks the stamp
  assert.equal(latestNoteRow([older, row({ uuid: 'soil_c', version: 3, withEdge: true })], UID)?.uuid, 'soil_c')
})
