/**
 * Live-note read seam (tada#7 notes carrier, contract §6): live items show
 * their notes from the replica's Note FACTS at the session-lane projection
 * seam — entityToItem never maps prose (mg.ts), so the fact head is the
 * only source. Pins the four contract §6 read shapes (edge idiom, head =
 * max note_version, blank head → no notes, metadata-idiom fallback), the
 * delta-pull seam (a same-delta new head lands through the converged
 * re-projection — the delta walk emits entity chunks before the fact
 * plane), and the P3 done-read invariant (a retargeted note resolves
 * through idiom 1 unchanged in snapshotsFromFacts).
 *
 * Harness: the deletion-regression wire (session-pull-retire fixtures)
 * with a minimal change_log — rows carry a seq, `since_seq` filters it,
 * and since_seq queries echo `next_seq` (the delta-plane cursor).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '@tada/core'
import { setWebappModeForTests } from '../src/lib/base.js'
import {
  noteHeadRowFromRows,
  resetSessionLane,
  sessionLane,
  sessionPull,
  snapshotsFromFacts,
} from '../src/lib/session-lane.js'
import { queryLocal, resetSyncEngine } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'
import type { ReplicaRecord } from '@memogarden/appkit/session'

function jsonResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    type: 'default',
    statusText: status === 200 ? 'OK' : 'ERR',
    text: async () => text,
    json: async () => body,
  } as unknown as Response
}

const DAY = '2026-12-15'

/** uuid-shaped source ids (isUuid gates the adapter projection). */
function uid(n: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(n).padStart(12, '0')}`
}

/** One drained entity row in the /mg query answer shape — a live Task. */
function entityRow(coreUuid: string, sourceId: string, title: string): Record<string, unknown> {
  return {
    uuid: coreUuid,
    type: 'Task',
    data: {
      source_id: sourceId,
      title,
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
      refs: { tada: sourceId },
    },
    metadata: null,
    created_at: '2026-12-14T02:00:00Z',
    updated_at: '2026-12-14T02:00:00Z',
  }
}

/** One Note fact row EXACTLY as the api's _row_to_fact_response returns it —
 *  the echoed `relations` only when the caller asks for the edge idiom. */
function liveNoteRow(spec: {
  soilUuid: string
  sourceId: string
  description: string
  version: number
  withEdge?: boolean
}): Record<string, unknown> {
  return {
    uuid: spec.soilUuid,
    type: 'Note',
    data: { description: spec.description },
    metadata: { source: 'tada', task_source_id: spec.sourceId, note_version: spec.version },
    ...(spec.withEdge
      ? { relations: [{ relation_type: 'contained_by', target: `core_${spec.sourceId}` }] }
      : {}),
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${DAY}T02:00:00+00:00`,
    canonical_at: `${DAY}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

interface Sequenced {
  row: Record<string, unknown>
  seq: number
}

interface MgState {
  tasks: Sequenced[]
  recurrences: Sequenced[]
  facts: Sequenced[]
}

let seqCounter = 0
function putTask(state: MgState, row: Record<string, unknown>): void {
  seqCounter += 1
  state.tasks.push({ row, seq: seqCounter })
}
function putFact(state: MgState, row: Record<string, unknown>): void {
  seqCounter += 1
  state.facts.push({ row, seq: seqCounter })
}

/** The stateful /mg wire with a minimal change_log: plain queries page the
 *  whole plane; `since_seq` queries filter it and echo `next_seq` (the
 *  plane's MAX seq) — the delta-probe / delta-walk contract. */
function mgMock(state: MgState) {
  const calls: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/-/health') {
      return jsonResponse(200, { status: 'ok', apps: { tada: { write_lane: true } } })
    }
    if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
    const body = JSON.parse(String(init?.body)) as {
      op: string
      type?: string
      target_type?: string
      count?: number
      start_index?: number
      since_seq?: number
    }
    expect(body.op).toBe('query')
    calls.push(body)
    const plane =
      body.target_type === 'fact'
        ? state.facts
        : body.type === 'Task'
          ? state.tasks
          : body.type === 'Recurrence'
            ? state.recurrences
            : []
    const visible =
      body.since_seq === undefined ? plane : plane.filter((r) => r.seq > body.since_seq!)
    const start = body.start_index ?? 0
    const page = visible.slice(start, start + (body.count ?? 100))
    // the cursor echo is PLANE-scoped (the entity types share the one
    // core.change_log counter; the api scopes next_seq to the plane while
    // results stay scoped to the query's type filter)
    const cursorPlane =
      body.target_type === 'fact' ? state.facts : [...state.tasks, ...state.recurrences]
    return jsonResponse(200, {
      ok: true,
      result: {
        results: page.map((r) => r.row),
        total: body.since_seq === undefined ? plane.length : visible.length,
        start_index: start,
        count: page.length,
        ...(body.since_seq !== undefined
          ? { next_seq: cursorPlane.reduce((m, r) => Math.max(m, r.seq), 0) }
          : {}),
      },
    })
  })
  return { fetchMock, calls }
}

beforeEach(async () => {
  setWebappModeForTests(true)
  resetSyncEngine()
  await deleteSessionDatabase()
  await freshReplica()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  resetSyncEngine()
  resetSessionLane()
  setWebappModeForTests(null)
  resetSessionDbConnection()
})

describe('live-note read seam (tada#7, contract §6)', () => {
  it('a pulled Note fact with a core_-target contained_by edge populates item.notes', async () => {
    const itemUid = uid(1)
    const state: MgState = { tasks: [], recurrences: [], facts: [] }
    putTask(state, entityRow('core_item1', itemUid, 'the live item'))
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note1', sourceId: itemUid, description: 'from the fact head', version: 1, withEdge: true }),
    )
    vi.stubGlobal('fetch', mgMock(state).fetchMock)
    await sessionPull()
    const shown = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(shown.item.notes).toBe('from the fact head')
    // and the ≡ indicator's source exists on the store row
    expect(localStore.memory.items.get(itemUid)?.notes).toBe('from the fact head')
  })

  it('a superseded lower version loses to the head (max note_version wins)', async () => {
    const itemUid = uid(2)
    const state: MgState = { tasks: [], recurrences: [], facts: [] }
    putTask(state, entityRow('core_item2', itemUid, 'head test'))
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_v1', sourceId: itemUid, description: 'old text', version: 1, withEdge: true }),
    )
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_v2', sourceId: itemUid, description: 'new text', version: 2, withEdge: true }),
    )
    vi.stubGlobal('fetch', mgMock(state).fetchMock)
    await sessionPull()
    const shown = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(shown.item.notes).toBe('new text')
  })

  it('a blank head means no notes (P2)', async () => {
    const itemUid = uid(3)
    const state: MgState = { tasks: [], recurrences: [], facts: [] }
    putTask(state, entityRow('core_item3', itemUid, 'blank head'))
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_b1', sourceId: itemUid, description: 'old text', version: 1, withEdge: true }),
    )
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_b2', sourceId: itemUid, description: '', version: 2, withEdge: true }),
    )
    vi.stubGlobal('fetch', mgMock(state).fetchMock)
    await sessionPull()
    const shown = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(shown.item.notes).toBeUndefined()
  })

  it('the metadata idiom resolves a v0 row when the api echoes no relations (import-era; tada#11 keeps v0 rows un-gated)', async () => {
    const itemUid = uid(4)
    const state: MgState = { tasks: [], recurrences: [], facts: [] }
    putTask(state, entityRow('core_item4', itemUid, 'metadata idiom'))
    // A DRAINED v>=1 row whose SERVER-READ relations lack the edge is
    // edge-gated (the cleared shape — see the tada#11 leg below; a row with
    // NO relations key is never gated); the metadata idiom's surviving form
    // for relation-less pulls is the version-less chain: v0.
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_m1', sourceId: itemUid, description: 'via task_source_id', version: 0 }),
    )
    vi.stubGlobal('fetch', mgMock(state).fetchMock)
    await sessionPull()
    const shown = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(shown.item.notes).toBe('via task_source_id')
  })

  it('a same-delta new note head lands through the converged delta re-projection (no full walk)', async () => {
    const itemUid = uid(5)
    const otherUid = uid(599)
    const state: MgState = { tasks: [], recurrences: [], facts: [] }
    putTask(state, entityRow('core_item5', itemUid, 'delta seam'))
    // two facts stamp the delta safety valve's baseline (a 1-row delta must
    // not exceed half the stamped total)
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_d1', sourceId: itemUid, description: 'old text', version: 1, withEdge: true }),
    )
    const unrelatedEvent: Record<string, unknown> = {
      uuid: 'soil_evt_other',
      type: 'Event',
      data: { source_id: otherUid, title: 'done elsewhere', kind: 'task' },
      metadata: { source: 'tada', day: DAY, status: 'completed', resolved_at: `${DAY}T02:00:00+00:00` },
      integrity_hash: 'sha256:evt',
      fidelity: 'primary',
      realized_at: `${DAY}T02:00:00+00:00`,
      canonical_at: `${DAY}T02:00:00+00:00`,
      superseded_by: null,
      superseded_at: null,
    }
    putFact(state, unrelatedEvent)
    vi.stubGlobal('fetch', mgMock(state).fetchMock)
    await sessionPull()
    expect((await queryLocal('show', { ref: itemUid }) as { item: Item }).item.notes).toBe('old text')
    // Core moves: a v2 mint drains remotely; the next pull is a DELTA —
    // its entity chunks ran before the fact plane, so the converged
    // re-projection is what carries the new head to the live row.
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note_d2', sourceId: itemUid, description: 'delta text', version: 2, withEdge: true }),
    )
    const outcome = await sessionPull()
    expect(outcome.mode).toBe('delta')
    expect((await queryLocal('show', { ref: itemUid }) as { item: Item }).item.notes).toBe('delta text')
  })
})

describe('the done-read invariant (P3) — snapshotsFromFacts untouched', () => {
  it('a retargeted note resolves through idiom 1: the edge names the Event fact, the metadata still points at the uid', () => {
    const doneUid = uid(42)
    const event: ReplicaRecord = {
      uuid: 'soil_evt1',
      kind: 'fact',
      type: 'Event',
      data: { source_id: doneUid, title: 'done thing', kind: 'task' },
      metadata: { source: 'tada', day: DAY, status: 'completed', resolved_at: `${DAY}T02:00:00+00:00` },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    // the retarget end state: the head's edge was MOVED onto the Event fact
    // (item→item, the done-phase grammar) while metadata.task_source_id
    // still names the task — idiom 1 must win unchanged.
    const note: ReplicaRecord = {
      uuid: 'soil_note_rt',
      kind: 'fact',
      type: 'Note',
      data: { description: 'moved head' },
      metadata: { source: 'tada', day: DAY, task_source_id: doneUid, note_version: 1 },
      relations: [{ relation_type: 'contained_by', target: 'soil_evt1' }],
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const snaps = snapshotsFromFacts([event, note])
    expect(snaps.length).toBe(1)
    expect(snaps[0]!.entries[0]!.uid).toBe(doneUid)
    expect(snaps[0]!.entries[0]!.notes).toBe('moved head')
  })
})

describe('the tada#11 clearing switch — the §6 edge gate + the cleared registry (read side)', () => {
  /** A replica-shaped Note fact row (the noteHeadRowFromRows input form). */
  function noteRow(spec: {
    uuid: string
    sourceId: string
    description: string
    version: number | null
    withEdge?: boolean
  }): ReplicaRecord {
    const metadata: Record<string, unknown> = { source: 'tada', task_source_id: spec.sourceId }
    if (spec.version !== null) metadata['note_version'] = spec.version
    return {
      uuid: spec.uuid,
      kind: 'fact',
      type: 'Note',
      data: { description: spec.description },
      metadata,
      ...(spec.withEdge
        ? { relations: [{ relation_type: 'contained_by', target: `core_${spec.sourceId}` }] }
        : {}),
      created_at: null,
      updated_at: null,
    }
  }

  it('noteHeadRowFromRows: a drained v>=1 row without the contained_by edge is NOT a candidate; optimistic + v0 rows still resolve', () => {
    const itemUid = uid(60)
    // the cleared shape: the server removed the edge; the WALKED row echoes
    // an EMPTY relations array (a row with NO relations key is "not read
    // yet" — never gated; see the feedback-only test below)
    const cleared: ReplicaRecord = {
      ...noteRow({ uuid: 'soil_cleared', sourceId: itemUid, description: 'cleared head', version: 2 }),
      relations: [],
    }
    expect(noteHeadRowFromRows([cleared], itemUid)).toBeNull()
    // a lower edged version below it still resolves (the gate skips, not dies)
    const v1 = noteRow({ uuid: 'soil_v1', sourceId: itemUid, description: 'older', version: 1, withEdge: true })
    expect(noteHeadRowFromRows([cleared, v1], itemUid)?.uuid).toBe('soil_v1')
    // the optimistic mint→read window: an internal-uuid row with metadata idioms only
    const optimistic = noteRow({ uuid: `${itemUid}::note::v3`, sourceId: itemUid, description: 'optimistic mint', version: 3 })
    expect(noteHeadRowFromRows([cleared, optimistic], itemUid)?.uuid).toBe(`${itemUid}::note::v3`)
    // v0 rows (import-era + done-phase) are NEVER edge-disqualified
    const v0 = noteRow({ uuid: 'soil_import', sourceId: itemUid, description: 'import era', version: 0 })
    expect(noteHeadRowFromRows([v0], itemUid)?.uuid).toBe('soil_import')
  })

  it('noteHeadRowFromRows: a feedback-only row (soil_ uuid, no relations key) is STILL the head — the gate trusts only server-read relations (pre-merge fix 2027-01-01)', () => {
    const itemUid = uid(62)
    // re-keyed by drain feedback, never walked: `relations` is undefined —
    // "not read yet", NOT "no edge". As built the gate read that as
    // edge-absent and hid the just-synced note until the next pull.
    const synced = noteRow({ uuid: 'soil_synced', sourceId: itemUid, description: 'just synced', version: 1 })
    expect(synced.relations).toBeUndefined() // the fixture IS the feedback-only shape
    expect(noteHeadRowFromRows([synced], itemUid)?.uuid).toBe('soil_synced')
  })

  it('a cleared item stops resolving on the CLEARING surface (the registry, idb-backed across lane resets)', async () => {
    const itemUid = uid(61)
    const state: MgState = { tasks: [], recurrences: [], facts: [] }
    putTask(state, entityRow('core_item61', itemUid, 'the cleared item'))
    // the pulled head STILL CARRIES its edge (the relation lane is delta-silent —
    // the row's relations refresh only on a full walk, so the edge gate alone
    // lags on the clearing surface)
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note61', sourceId: itemUid, description: 'soon cleared', version: 1, withEdge: true }),
    )
    vi.stubGlobal('fetch', mgMock(state).fetchMock)
    await sessionPull()
    const before = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(before.item.notes).toBe('soon cleared')

    // THE CLEAR: the registry entry lands in session-idb (enqueueEffects
    // persists it after the journal write — pinned on the write-lane side)
    const { storage } = sessionLane()
    await storage.putNoteClear({ uid: itemUid, version: 1, headRef: 'soil_note61' })
    // a lane reset (reload / new tab) re-loads the registry from idb — the
    // convergence survives. The re-pull must be a FULL walk: the relation
    // lane is delta-silent, so a delta here carries no change rows and a
    // zero-change delta re-projects nothing (the stale notes would ride).
    // Resetting the walk cursor to {} is the in-lane convention for full.
    resetSessionLane()
    // Force the re-pull to actually WALK (a full walk): clear the seq
    // cursor AND the probe stamp — the P3 probe gate would otherwise skip
    // the tick (the mock changed nothing, and a skipped tick applies
    // nothing, so the stale notes would ride).
    await sessionLane().storage.setMeta('last-walk-seq', {})
    await sessionLane().storage.setMeta('last-walk-probe', null)
    await sessionPull()
    const after = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(after.item.notes).toBeUndefined()

    // a re-add above the cleared version resolves again (self-expiring entry)
    putFact(
      state,
      liveNoteRow({ soilUuid: 'soil_note63', sourceId: itemUid, description: 'back again', version: 2, withEdge: true }),
    )
    await sessionPull()
    const readd = (await queryLocal('show', { ref: itemUid })) as { item: Item }
    expect(readd.item.notes).toBe('back again')
  })
})
