/**
 * Cleared-notes registry + §6 edge gate semantics (tada#11 clearing
 * switch, `provisional(2026-12-31)`): the entry/predicate gating, the
 * edge gate's three-part disjunction (optimistic + v0 rows NEVER
 * edge-disqualified), and the re-add version rule. The surfaces' own
 * persistence (session-idb store / app_local json) is pinned on their
 * sides (packages/web + packages/electron test suites).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  edgeGateDisqualifies,
  findNoteClearEntry,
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
}): NoteClearRow {
  const metadata: Record<string, unknown> = {}
  if (over.version !== null) metadata['note_version'] = over.version ?? 1
  return {
    uuid: over.uuid ?? `soil_${UID}::note`,
    metadata,
    ...(over.relations !== undefined
      ? { relations: over.relations }
      : over.withEdge
        ? { relations: [{ relation_type: 'contained_by', target: `core_${UID}` }] }
        : {}),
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
  assert.equal(edgeGateDisqualifies(row({ withEdge: false }), UID), true, 'no relations at all')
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

test('noteVersionOfRow: missing/invalid metadata note_version reads 0', () => {
  assert.equal(noteVersionOfRow(row({ version: null })), 0)
  assert.equal(noteVersionOfRow(row({ version: 4 })), 4)
  assert.equal(noteVersionOfRow({ uuid: 'soil_x', metadata: null }), 0)
  assert.equal(noteVersionOfRow({ uuid: 'soil_x' }), 0)
})
