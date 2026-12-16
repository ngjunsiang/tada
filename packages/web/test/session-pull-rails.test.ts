/** The post-flip pull at the REAL seam (2026-12-16 done-rails cutover
 *  defect): mock /mg pages carrying importer-shaped Event facts (the
 *  translate.py shape as the api's _row_to_fact_response returns them)
 *  through the REAL walker (queryPages → rowToRecord) → sessionPull →
 *  applySyncPull → queryLocal('list', {day}) — plus the break that made the
 *  empty rails permanent on the phone: a viewer pull (the failed flip probe
 *  at cold boot) full-replacing the replica and wiping the lane's pulled
 *  snapshots. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { pullCompanion } from '../src/lib/companion.js'
import { resetSessionLane, sessionPull } from '../src/lib/session-lane.js'
import { queryLocal, resetSyncEngine } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, makeItem, pinClock } from './replica.js'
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

interface FactRowSpec {
  sourceId: string
  title: string
  status: 'completed' | 'cancelled'
  notes?: string
}

/** One Event fact EXACTLY as the api's _row_to_fact_response returns it
 *  (soil.py) for an importer-minted fact (tada-importer translate.py). */
function eventFactRow(spec: FactRowSpec, i: number): Record<string, unknown> {
  return {
    uuid: `soil_fact${String(i).padStart(4, '0')}`,
    type: 'Event',
    data: {
      source_id: spec.sourceId,
      title: spec.title,
      kind: 'task',
      start_at: `${DAY}T01:00:00+00:00`,
      tags: ['garden'],
    },
    metadata: {
      source: 'tada',
      day: DAY,
      status: spec.status,
      resolved_at: `${DAY}T02:00:00+00:00`,
    },
    integrity_hash: `sha256:${i}`,
    fidelity: 'primary',
    realized_at: `${DAY}T02:00:00+00:00`,
    canonical_at: `${DAY}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

/** One drained Task entity row in the /mg query answer shape. */
function taskEntityRow(sourceId: string): Record<string, unknown> {
  return {
    uuid: `core_${sourceId.slice(0, 8)}`,
    type: 'Task',
    data: {
      source_id: sourceId,
      title: 'From Core',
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

function uuid(i: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(i).padStart(12, '0')}`
}

beforeEach(async () => {
  setWebappModeForTests(true)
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
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

describe('sessionPull at the real seam — importer facts become done rails', () => {
  it('pulled Event facts land as queryLocal done rows for past days', async () => {
    const facts: FactRowSpec[] = [
      { sourceId: uuid(1), title: 'water the garden', status: 'completed' },
      { sourceId: uuid(2), title: 'not today', status: 'cancelled' },
      { sourceId: uuid(3), title: 'third thing', status: 'completed' },
    ]
    const factRows = facts.map((f, i) => eventFactRow(f, i))
    const taskRows = [taskEntityRow(makeItem().uid)]

    const bodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
      const body = JSON.parse(String(init?.body)) as {
        op: string
        type?: string
        target_type?: string
        count?: number
        start_index?: number
      }
      expect(body.op).toBe('query')
      bodies.push(body)
      let rows: Record<string, unknown>[]
      if (body.target_type === 'fact') rows = factRows
      else if (body.type === 'Task') rows = taskRows
      else rows = []
      const start = body.start_index ?? 0
      const page = rows.slice(start, start + (body.count ?? 100))
      return jsonResponse(200, {
        ok: true,
        result: { results: page, total: rows.length, start_index: start, count: page.length },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await sessionPull()
    expect(bodies.some((b) => b.target_type === 'fact')).toBe(true)
    expect(outcome.facts).toBe(facts.length)
    expect(outcome.entities).toBe(taskRows.length)

    // (a) the pull applied non-empty snapshots
    expect(localStore.memory.snapshots.size).toBe(1)
    const snap = localStore.memory.snapshots.get(DAY)
    expect(snap?.entries.length).toBe(3)

    // (b) the timeline's per-day read returns the done rows
    const day = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day.type).toBe('day')
    expect(day.day.done.length).toBe(3)
    expect(day.day.done.map((e) => e.title)).toContain('water the garden')
  })

  it('a viewer pull after the lane (the failed-probe cold boot) keeps the pulled done rails', async () => {
    // Lane phase: the flip is advertised, the walk pulls importer facts, the
    // rails land (the test above proves the projection itself).
    const factRows = [
      eventFactRow({ sourceId: uuid(1), title: 'water the garden', status: 'completed' }, 0),
      eventFactRow({ sourceId: uuid(2), title: 'not today', status: 'cancelled' }, 1),
    ]
    const taskRows = [taskEntityRow(makeItem().uid)]
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
      const body = JSON.parse(String(init?.body)) as {
        op: string
        type?: string
        target_type?: string
        count?: number
        start_index?: number
      }
      let rows: Record<string, unknown>[]
      if (body.target_type === 'fact') rows = factRows
      else if (body.type === 'Task') rows = taskRows
      else rows = []
      const start = body.start_index ?? 0
      const page = rows.slice(start, start + (body.count ?? 100))
      return jsonResponse(200, {
        ok: true,
        result: { results: page, total: rows.length, start_index: start, count: page.length },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    await sessionPull()
    expect(localStore.memory.snapshots.get(DAY)?.entries.length).toBe(2)

    // THE DEFECT SHAPE: the phone freezes mid-boot, the flip probe fetch
    // aborts (network TypeError), the previous verdict is `false` — and
    // pullCompanion falls through to the 5.1b viewer pull. The viewer full
    // replace carried `snapshots: []` and erased the lane's pulled rails
    // (items kept flowing, so the phone showed AFLOAT 67 with empty past
    // days forever — 2026-12-16 cutover defect). The viewer still authors
    // no snapshots, but it must carry the existing days through its replace.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/-/health') throw new TypeError('The tab was frozen mid-probe')
        if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
        const body = JSON.parse(String(init?.body)) as { op: string; type?: string; target_type?: string }
        expect(body.op).toBe('query')
        expect(body.target_type).toBeUndefined() // the viewer never walks facts
        const rows = body.type === 'Task' ? taskRows : []
        return jsonResponse(200, {
          ok: true,
          result: { results: rows, total: rows.length, start_index: 0, count: rows.length },
        })
      }),
    )
    await pullCompanion()

    // the pulled rails SURVIVE the viewer replace
    expect(localStore.memory.snapshots.size).toBe(1)
    expect(localStore.memory.snapshots.get(DAY)?.entries.length).toBe(2)
    const day = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day.day.done.length).toBe(2)
  })
})
