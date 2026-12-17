/**
 * The lane-completion resurrection regression, pinned END TO END at the
 * real seam (the 2026-12-17 fix slice; operator-ratified spec
 * `notes/sync-reliability/tada-lane-completion-fix-spec.md` §Test
 * requirements: "the walk after a done converges the float GONE").
 *
 * The live defect this pins: "Set up Christmas tree" done in the
 * companion at 13:04 resurrected in AFLOAT — the lane's done translation
 * drained a status-blind amend (payload `status: confirmed`, no
 * completion marker), Core's Task entities stayed live-open, and every
 * convergence walk re-projected the float. The fix drains a RETIRE
 * (Task ends by CONVERSION — Tombstone + supersede server-side), so the
 * walk after the done finds the row GONE from include_superseded=False
 * answers: P1 deletion propagation drops the float, and the done rail
 * renders from the fact pair.
 *
 * The wire is the deletion-regression harness (session-pull-deletion
 * fixtures, MOM-levy shapes) plus a /mg/drain leg that applies the
 * retire faithfully: a retired entity leaves every query answer (the
 * include_superseded=False posture the api pins in test_drain.py), and
 * the drained fact pair lands in the journal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { flushSessionLane, resetSessionLane, sessionLane, sessionPull } from '../src/lib/session-lane.js'
import { queueMutation, queryLocal, resetSyncEngine } from '../src/lib/sync-engine.js'
import { setWriteLaneForTests } from '../src/lib/write-lane.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, pinClock } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'
import type { DayResult } from '../src/lib/api.js'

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

const DAY = '2026-12-10'

/** uuid-shaped source ids (isUuid gates the adapter projection). */
function uid(n: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(n).padStart(12, '0')}`
}

interface FactSpec {
  soilUuid: string
  sourceId: string
  title: string
  day?: string
  status?: string
}

/** One Event fact EXACTLY as the api's _row_to_fact_response returns it
 *  (soil.py) for a drain-minted fact (metadata.source/day/status). */
function eventFactRow(spec: FactSpec): Record<string, unknown> {
  return {
    uuid: spec.soilUuid,
    type: 'Event',
    data: {
      source_id: spec.sourceId,
      title: spec.title,
      kind: 'task',
      start_at: null,
      tags: [],
    },
    metadata: {
      source: 'tada',
      day: spec.day ?? DAY,
      status: spec.status ?? 'completed',
      resolved_at: `${spec.day ?? DAY}T02:00:00+00:00`,
    },
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${spec.day ?? DAY}T02:00:00+00:00`,
    canonical_at: `${spec.day ?? DAY}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

/** One drained entity row in the /mg query answer shape — a FLOATING task
 *  (no start_at): the AFLOAT-resident shape the defect resurrected. */
function entityRow(coreUuid: string, sourceId: string, title: string, over: Record<string, unknown> = {}): Record<string, unknown> {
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
      ...over,
    },
    metadata: null,
    created_at: '2026-12-14T02:00:00Z',
    updated_at: '2026-12-14T02:00:00Z',
  }
}

interface MgState {
  tasks: Array<Record<string, unknown>>
  recurrences: Array<Record<string, unknown>>
  facts: Array<Record<string, unknown>>
}

/** The mock /mg wire: live state read per call (a retire MUTATES it), the
 *  /mg call log, and a /mg/drain leg that applies retire + fact records
 *  faithfully (per-record mapped report; the server mechanics are pinned
 *  by the api suite in memogarden-api tests/test_drain.py). */
function mgMock(state: MgState) {
  const calls: Array<Record<string, unknown>> = []
  const drainBodies: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/-/health') {
      return jsonResponse(200, { status: 'ok', apps: { tada: { write_lane: true } } })
    }
    if (url === '/mg/drain') {
      const body = JSON.parse(String(init?.body)) as {
        batch_id: string
        records: Array<{ internal_uuid: string; type: string; op: string; payload: Record<string, unknown> }>
      }
      drainBodies.push(body as unknown as Record<string, unknown>)
      const results = body.records.map((rec) => {
        if (rec.op === 'retire') {
          // resolve like the server (refs → global), then supersede: the
          // row leaves every live answer from now on
          const key = rec.internal_uuid.startsWith('core_')
            ? rec.internal_uuid
            : `core_${rec.internal_uuid.slice(0, 8)}`
          const byRef = state.tasks.findIndex(
            (t) => (t.data as Record<string, unknown>)['refs'] &&
              ((t.data as Record<string, unknown>)['refs'] as Record<string, string>)['tada'] === rec.internal_uuid,
          )
          if (byRef >= 0) {
            state.tasks.splice(byRef, 1)
            return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: key }
          }
          const byUuid = state.tasks.findIndex((t) => t.uuid === rec.internal_uuid)
          if (byUuid >= 0) {
            state.tasks.splice(byUuid, 1)
            return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: rec.internal_uuid }
          }
          return {
            internal_uuid: rec.internal_uuid,
            status: 'rejected',
            reason: 'retire for unknown internal uuid (no prior drained create)',
          }
        }
        if (rec.op === 'create' && (rec.type === 'Event' || rec.type === 'Note')) {
          const payload = rec.payload as { data?: Record<string, unknown>; metadata?: Record<string, unknown> }
          if (rec.type === 'Event') {
            state.facts.push(
              eventFactRow({
                soilUuid: `soil_${rec.internal_uuid.slice(0, 8)}`,
                sourceId: String(payload.data?.['source_id']),
                title: String(payload.data?.['title']),
                day: String(payload.metadata?.['day']),
                status: String(payload.metadata?.['status']),
              }),
            )
          }
          return {
            internal_uuid: rec.internal_uuid,
            status: 'mapped',
            global_uuid: `soil_${rec.internal_uuid.slice(0, 8)}`,
          }
        }
        return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: `core_${rec.internal_uuid.slice(0, 8)}` }
      })
      return jsonResponse(200, { batch_id: body.batch_id, results })
    }
    if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
    const body = JSON.parse(String(init?.body)) as {
      op: string
      type?: string
      target_type?: string
      count?: number
      start_index?: number
    }
    expect(body.op).toBe('query')
    calls.push(body)
    let rows: Array<Record<string, unknown>>
    if (body.target_type === 'fact') rows = state.facts
    else if (body.type === 'Task') rows = state.tasks
    else if (body.type === 'Recurrence') rows = state.recurrences
    else rows = []
    const start = body.start_index ?? 0
    const page = rows.slice(start, start + (body.count ?? 100))
    return jsonResponse(200, {
      ok: true,
      result: { results: page, total: rows.length, start_index: start, count: page.length },
    })
  })
  return { fetchMock, calls, drainBodies }
}

beforeEach(async () => {
  setWebappModeForTests(true)
  setWriteLaneForTests(true)
  resetSyncEngine()
  resetSessionLane()
  await deleteSessionDatabase()
  await freshReplica()
  pinClock('2026-12-15T10:00')
})

afterEach(async () => {
  vi.unstubAllGlobals()
  resetSyncEngine()
  resetSessionLane()
  setWriteLaneForTests(null)
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

describe('the walk after a done converges the float GONE (the resurrection regression)', () => {
  it('done → retire drains → the next walk drops the AFLOAT float; the done rail carries the memory', async () => {
    // the live-defect fixture: "Set up Christmas tree", a floating task
    const treeUid = uid(1225)
    const survivorUid = uid(1226)
    const state: MgState = {
      tasks: [entityRow('core_tree', treeUid, 'Set up Christmas tree'), entityRow('core_surv', survivorUid, 'survivor')],
      recurrences: [],
      facts: [],
    }
    const { fetchMock, drainBodies } = mgMock(state)
    vi.stubGlobal('fetch', fetchMock)

    // Walk 1: the float is live in Core — AFLOAT renders it.
    const outcome1 = await sessionPull()
    expect(outcome1.entities).toBe(2)
    const floating1 = (await queryLocal('list', { floating: true })) as { items: Array<{ uid: string }> }
    expect(floating1.items.map((i) => i.uid)).toContain(treeUid)

    // THE DONE, through the real lane: the dispatcher applies locally, the
    // translation enqueues retire + fact pair, the flush drains them (the
    // mock supersedes the row server-side), and the post-flush convergence
    // refresh runs the walk that must converge the float away.
    const { result } = await queueMutation({ op: 'done', args: { ref: treeUid } })
    expect((result as { item: { uid: string } }).item.uid).toBe(treeUid)
    const outcome = await flushSessionLane()
    expect(outcome.flushed).toBeGreaterThanOrEqual(2) // retire + Event (+ Note)
    // the wire carried the retire (empty payload) and the completed fact
    const records = drainBodies.flatMap((b) => b['records'] as Array<Record<string, unknown>>)
    const retireRecord = records.find((r) => r['op'] === 'retire')
    expect(retireRecord).toBeDefined()
    expect(retireRecord!['type']).toBe('Task')
    expect(retireRecord!['internal_uuid']).toBe(treeUid)
    expect(retireRecord!['payload']).toEqual({})
    expect(records.some((r) => r['type'] === 'Event' && (r['payload'] as Record<string, unknown>)['metadata'] !== undefined)).toBe(true)

    // THE WALK AFTER THE DONE: Core no longer answers with the retired
    // row — the float is GONE from AFLOAT (the resurrection is dead), the
    // row left the UI store, and the done rail renders the memory from
    // the fact pair. The survivor is untouched (no over-deletion).
    expect(state.tasks.map((t) => (t.data as Record<string, unknown>)['source_id'])).not.toContain(treeUid)
    await sessionPull()
    const floating2 = (await queryLocal('list', { floating: true })) as { items: Array<{ uid: string }> }
    expect(floating2.items.map((i) => i.uid)).not.toContain(treeUid)
    expect(floating2.items.map((i) => i.uid)).toContain(survivorUid)
    expect(localStore.memory.items.has(treeUid)).toBe(false)
    expect(localStore.memory.items.has(survivorUid)).toBe(true)
    const day = (await queryLocal('list', { day: '2026-12-15' })) as DayResult
    expect(day.day.done.map((e) => e.uid)).toContain(treeUid)
    // the appkit replica row is gone too (deletion reconciliation)
    const { replica } = sessionLane()
    expect(await replica.get('core_tree')).toBeNull()
    expect(await replica.get('core_surv')).not.toBeNull()
  })

  it('a series end stamps source_status: ended — the walk renders the series cancelled, occurrences stop', async () => {
    const seriesUid = uid(1300)
    const state: MgState = {
      tasks: [],
      recurrences: [
        {
          uuid: 'core_series',
          type: 'Recurrence',
          data: {
            source_id: seriesUid,
            title: 'MOM levy series',
            kind: 'task',
            rrule: 'FREQ=MONTHLY',
            start_at: `${DAY}T01:00:00+00:00`,
            duration: null,
            time_zone: 'Asia/Singapore',
            notify: null,
            tags: [],
            refs: { tada: seriesUid },
          },
          metadata: null,
          created_at: '2026-12-14T02:00:00Z',
          updated_at: '2026-12-14T02:00:00Z',
        },
      ],
      facts: [],
    }
    const { fetchMock } = mgMock(state)
    vi.stubGlobal('fetch', fetchMock)

    // Walk 1: the live series projects an occurrence on DAY.
    await sessionPull()
    const day1 = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day1.day.occurrences.length).toBe(1)

    // THE SERIES END (the B fix): the template cancels locally, the amend
    // drains source_status: 'ended', and Core answers with the stamp.
    await queueMutation({ op: 'cancel', args: { ref: seriesUid } })
    ;(state.recurrences[0]!.data as Record<string, unknown>)['source_status'] = 'ended'
    ;(state.recurrences[0]!.data as Record<string, unknown>)['status'] = 'cancelled'

    // The walk after the end: the series renders CANCELLED (the stamp's
    // projection) and generates no occurrences — no resurrection.
    await sessionPull()
    const day2 = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day2.day.occurrences.length).toBe(0)
    const shown = (await queryLocal('show', { ref: seriesUid })) as { item?: { status?: string } }
    expect(shown.item?.status).toBe('cancelled')
  })
})
