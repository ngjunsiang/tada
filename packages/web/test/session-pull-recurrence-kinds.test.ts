/**
 * Recurrence kind-gate regressions at the REAL seam (operator-ruled
 * 2026-12-17): mock /mg pages carrying a billy finance Recurrence (the live
 * core.db MOM-maid-levy shape, kind:"transaction") alongside a tada series
 * through the REAL walker → sessionPull → applySyncPull. The gate lives in
 * mg.ts entityToTemplate ONLY (kind in {task, event} renders; present
 * foreign kind → null; missing/null kind → legacy tolerance). Pinned here:
 * - the end apply (converged replica.all() projection) drops the billy row
 *   and COUNTS it — outcome.skipped increments by exactly the fixtures'
 *   foreign rows (prod census predicts +22 per full load);
 * - the chunk path (slice-A applyEntityChunk) `continue`s it uncounted —
 *   observed as NO applySyncPull payload (chunk or end) ever carrying the
 *   billy uid in series, while a chunk apply really carried the tada series
 *   (vacuous-pass guard);
 * - occurrence level: the billy rule (BYMONTHDAY=19) DOES hit 2026-12-19 —
 *   that day stays clean only because the template never rendered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { resetSessionLane, sessionPull } from '../src/lib/session-lane.js'
import { queryLocal, resetSyncEngine } from '../src/lib/sync-engine.js'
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

/** uuid-shaped source ids (isUuid gates the adapter projection). */
function uid(n: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(n).padStart(12, '0')}`
}

const BILLY_UID = 'bd3dc2b3-7843-4dd4-ac0c-3150ef95f2ed' // the live MOM levy series

/** One tada Task entity row in the /mg query answer shape. */
function taskRow(coreUuid: string, sourceId: string): Record<string, unknown> {
  return {
    uuid: coreUuid,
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

/** One tada Recurrence row: daily at 09:00 Asia/Singapore (01:00Z), so it
 *  projects an occurrence on any queried day (the survivor control). */
function tadaSeriesRow(coreUuid: string, sourceId: string): Record<string, unknown> {
  return {
    uuid: coreUuid,
    type: 'Recurrence',
    data: {
      source_id: sourceId,
      title: 'zz tada series',
      kind: 'task',
      rrule: 'FREQ=DAILY',
      start_at: '2026-12-10T01:00:00+00:00',
      duration: null,
      time_zone: 'Asia/Singapore',
      notify: null,
      tags: [],
      refs: { tada: sourceId },
    },
    metadata: null,
    created_at: '2026-12-14T02:00:00Z',
    updated_at: '2026-12-14T02:00:00Z',
  }
}

/** One billy Recurrence row as the live core.db mints it (2026-12-17 dump —
 *  the MOM maid levy: kind:"transaction" plus the finance payload; billy's
 *  internal uuid-carry fields trimmed). Its rule (BYMONTHDAY=19, anchor
 *  2026-01-18T16:00Z = 2026-01-19T00:00 SG) hits 2026-12-19 — a rendered
 *  phantom would show on that day. */
function billyRecurrenceRow(coreUuid: string): Record<string, unknown> {
  return {
    uuid: coreUuid,
    type: 'Recurrence',
    data: {
      source_id: BILLY_UID,
      title: 'MOM maid levy',
      kind: 'transaction',
      rrule: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=19',
      start_at: '2026-01-18T16:00:00+00:00',
      duration: null,
      time_zone: 'Asia/Singapore',
      notify: null,
      tags: [],
      amount: -60,
      currency: 'SGD',
      account: 'Household',
      category: 'Family',
      notes: null,
      billy_frequency: 'monthly',
      billy_month_anchor: 19,
      billy_source: 'monefy_bin',
      refs: { billy: BILLY_UID },
      scopes: [],
      source: 'billy',
      etag: '2026-12-02T23:14:54.787Z',
    },
    metadata: { source: 'billy' },
    created_at: '2026-02-18T13:23:42Z',
    updated_at: '2026-12-02T15:14:54Z',
  }
}

interface MgState {
  tasks: Array<Record<string, unknown>>
  recurrences: Array<Record<string, unknown>>
  facts: Array<Record<string, unknown>>
}

/** The mock /mg wire: live state read per call, /mg call log, and the
 *  /-/health lane advertisement. Probe (count:1) and walk (count:100)
 *  queries page the same truth. */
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
  return { fetchMock, calls }
}

function kindGateState(): MgState {
  return {
    tasks: [taskRow('core_t1', uid(1))],
    recurrences: [billyRecurrenceRow('core_billy'), tadaSeriesRow('core_rec', uid(2))],
    facts: [],
  }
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

describe('sessionPull recurrence kind gate — foreign series never render', () => {
  it('end apply: the billy transaction series is skipped (skipped increments), never rendered', async () => {
    const { fetchMock } = mgMock(kindGateState())
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await sessionPull()
    // exactly the task + the tada series project; the billy row is dropped
    expect(outcome.entities).toBe(2)
    // and the drop is COUNTED here (the end apply): one foreign row → +1
    expect(outcome.skipped).toBe(1)
    expect(localStore.memory.series.has(BILLY_UID)).toBe(false)
    expect(localStore.memory.series.has(uid(2))).toBe(true)
    expect(localStore.memory.series.size).toBe(1)

    // Occurrence level: the billy rule hits 2026-12-19 (BYMONTHDAY=19), so a
    // rendered phantom WOULD appear there — the day stays clean only because
    // the template never entered the store.
    const levyDay = (await queryLocal('list', { day: '2026-12-19' })) as DayResult
    expect(levyDay.day.occurrences.map((o) => o.templateUid)).not.toContain(BILLY_UID)
    // the tada series (FREQ=DAILY from 2026-12-10) really does project
    const tadaDay = (await queryLocal('list', { day: '2026-12-15' })) as DayResult
    expect(tadaDay.day.occurrences.map((o) => o.templateUid)).toContain(uid(2))
  })

  it('chunk path (slice-A): no apply — chunk or end — ever carries the billy series', async () => {
    const { fetchMock } = mgMock(kindGateState())
    vi.stubGlobal('fetch', fetchMock)
    const applySpy = vi.spyOn(localStore, 'applySyncPull')

    const outcome = await sessionPull()
    expect(outcome.skipped).toBe(1) // the chunk drop itself is uncounted (by design); the end apply recounts it

    // Every payload — per-chunk (full:false) and the converged end apply
    // (full:true) — excludes the billy uid; the filter held on BOTH paths.
    let chunkAppliedTadaSeries = false
    for (const call of applySpy.mock.calls) {
      const payload = call[0] as { full: boolean; series: Array<{ uid: string }> }
      expect(payload.series.map((s) => s.uid)).not.toContain(BILLY_UID)
      if (payload.full === false && payload.series.some((s) => s.uid === uid(2))) chunkAppliedTadaSeries = true
    }
    // vacuous-pass guard: the slice-A chunk path really applied series content
    expect(chunkAppliedTadaSeries).toBe(true)
    applySpy.mockRestore()
  })
})
