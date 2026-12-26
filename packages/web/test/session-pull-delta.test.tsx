/**
 * P4 delta-pull regressions at the REAL seam (slice C client half): a mock
 * /mg wire modeling the ratified delta contract — live inventory + the two
 * trigger-maintained change_logs, `since_seq` answered with
 * {results, total, start_index, count, vanished, next_seq} (the §6(a)
 * empty-range fast path included), legacy queries answered byte-compat.
 *
 * Invariants pinned here:
 * - THE QUIET TICK: with a cursor stamp, a quiet Core answers the delta
 *   probes (one count-1 query per entity type + the fact plane) with
 *   verified-empty fast-path answers — probeSkipped, stamp advanced to the
 *   minimum echo, no chip, no apply.
 * - PER-TYPE PROBES / THE RESURRECTION CASE (tada#2): a Recurrence-only
 *   in-place amend fires the delta (the old first-type-only probe read it
 *   quiet and stamped past it — the series went stale until a forced full
 *   walk).
 * - THE FUSED DELTA: a changed plane's probe answer IS the pull's first
 *   page; changed rows upsert (in-place entity amends included), the
 *   vanished drop list leaves the day view (fact days re-project from the
 *   REPLICA's journal — untouched entries on shared days survive) and the
 *   replica, stamps advance to the walk's echoes.
 * - EPOCH: an echo BELOW the stamp (the server's log went backwards)
 *   re-stamps the fresh echoes and routes into the cold-start path — the
 *   stale-high cursor is gone the same tick; unchanged data skips, moved
 *   data full-walks, and quiet ticks resume after.
 * - THE VALVE: a delta beyond half the stamped live totals routes into a
 *   full walk (outcome mode 'full', converged state, totals re-stamped).
 * - THE LEGACY FALLBACK: an api whose answers lost the delta fields (a
 *   rollback) never storms full walks — its quiet ticks re-baseline at the
 *   P3 stamp.
 * - CROSS-CHUNK NOTE ARRIVAL: a note fact arriving in a LATER delta than
 *   its event lands on the day entry (idiom-2 linkage, item 10).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { resetSessionLane, sessionLane, sessionPull, setWalkFlushWindowForTests } from '../src/lib/session-lane.js'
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

const DAY = '2026-12-10'

/** A filler day N days before DAY (deep history for realistic totals). */
function fillerDay(n: number): string {
  return new Date(Date.UTC(2026, 11, 10) - n * 86_400_000).toISOString().slice(0, 10)
}

/** uuid-shaped source ids (isUuid gates the adapter projection). */
function uid(n: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(n).padStart(12, '0')}`
}

/** N filler facts on distinct deep-history days (the store's bulk). */
function fillerFacts(from: number, n: number): Row[] {
  return Array.from({ length: n }, (_, i) => eventFactRow({ soilUuid: `soil_x${from + i}`, sourceId: uid(100 + from + i), day: fillerDay(from + i) }))
}

type Row = Record<string, unknown>

/** One drained Task entity row in the /mg query answer shape. */
function taskRow(coreUuid: string, sourceId: string, over: Record<string, unknown> = {}): Row {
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
    ...over,
  }
}

/** One tada Recurrence (series template) row — the shape entityToTemplate
 *  projects into the store's series (rrule → recurrenceRule). */
function seriesRow(coreUuid: string, sourceId: string, dataOver: Record<string, unknown> = {}): Row {
  return {
    uuid: coreUuid,
    type: 'Recurrence',
    data: {
      source_id: sourceId,
      title: 'a tada series',
      kind: 'task',
      rrule: 'FREQ=DAILY',
      start_at: '2026-12-10T01:00:00+00:00',
      duration: null,
      time_zone: 'Asia/Singapore',
      notify: null,
      tags: [],
      refs: { tada: sourceId },
      ...dataOver,
    },
    metadata: null,
    created_at: '2026-12-14T02:00:00Z',
    updated_at: '2026-12-14T02:00:00Z',
  }
}

interface FactSpec {
  soilUuid: string
  sourceId: string
  title?: string
  day?: string
}

/** One Event fact EXACTLY as the api's _row_to_fact_response returns it. */
function eventFactRow(spec: FactSpec): Row {
  const day = spec.day ?? DAY
  return {
    uuid: spec.soilUuid,
    type: 'Event',
    data: {
      source_id: spec.sourceId,
      title: spec.title ?? `done thing ${spec.sourceId.slice(-2)}`,
      kind: 'task',
      start_at: `${day}T01:00:00+00:00`,
      tags: ['garden'],
    },
    metadata: {
      source: 'tada',
      day,
      status: 'completed',
      resolved_at: `${day}T02:00:00+00:00`,
    },
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${day}T02:00:00+00:00`,
    canonical_at: `${day}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

/** One Note fact in the drain-lane shape (idiom 2: task_source_id). */
function noteFactRow(spec: { soilUuid: string; eventSourceId: string; description: string; day?: string }): Row {
  const day = spec.day ?? DAY
  return {
    uuid: spec.soilUuid,
    type: 'Note',
    data: { description: spec.description },
    metadata: { source: 'tada', day, task_source_id: spec.eventSourceId },
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${day}T02:30:00+00:00`,
    canonical_at: `${day}T02:30:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

// ============================================================================
// The delta-capable mock /mg wire
// ============================================================================

interface LogEntry {
  seq: number
  uuid: string
}

interface DeltaState {
  tasks: Row[]
  recurrences: Row[]
  facts: Row[]
  coreLog: LogEntry[]
  soilLog: LogEntry[]
}

function makeDeltaState(): DeltaState {
  return { tasks: [], recurrences: [], facts: [], coreLog: [], soilLog: [] }
}

function logInsert(state: DeltaState, plane: 'core' | 'soil', uuid: string): void {
  if (plane === 'core') state.coreLog.push({ seq: state.coreLog.length + 1, uuid })
  else state.soilLog.push({ seq: state.soilLog.length + 1, uuid })
}

function maxSeq(state: DeltaState, plane: 'core' | 'soil'): number {
  const log = plane === 'core' ? state.coreLog : state.soilLog
  return log.length > 0 ? log[log.length - 1].seq : 0
}

/** Re-seed the change_logs from scratch (an instance reset): the counters
 *  restart at 1 over whatever rows the caller re-logs. */
function resetLogs(state: DeltaState): void {
  state.coreLog = []
  state.soilLog = []
}

function deltaMock(state: DeltaState) {
  const calls: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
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
    let live: Row[]
    if (body.target_type === 'fact') live = state.facts
    else if (body.type === 'Task') live = state.tasks
    else if (body.type === 'Recurrence') live = state.recurrences
    else live = []
    const start = body.start_index ?? 0
    const count = body.count ?? 100
    let page: Row[]
    let total: number
    const extra: Record<string, unknown> = {}
    if (typeof body.since_seq === 'number') {
      const plane = body.target_type === 'fact' ? 'soil' : 'core'
      const log = plane === 'soil' ? state.soilLog : state.coreLog
      const range = log.filter((e) => e.seq > body.since_seq!)
      const liveUuids = new Set(
        (plane === 'soil' ? state.facts : [...state.tasks, ...state.recurrences]).map((r) => r['uuid']),
      )
      if (range.length === 0) {
        // §6(a) empty-range fast path: the change_log alone.
        page = []
        total = 0
      } else {
        const changed = new Set(range.map((e) => e.uuid))
        const changedLive = live.filter((r) => changed.has(r['uuid']))
        total = changedLive.length
        page = changedLive.slice(start, start + count)
        extra['vanished'] = [...new Set(range.filter((e) => !liveUuids.has(e.uuid)).map((e) => e.uuid))]
      }
      extra['next_seq'] = maxSeq(state, plane)
    } else {
      // Legacy byte-compat: plain newest-first paging, no delta fields.
      total = live.length
      page = live.slice(start, start + count)
    }
    return jsonResponse(200, {
      ok: true,
      result: { results: page, total, start_index: start, count: page.length, ...extra },
    })
  })
  return { fetchMock, calls }
}

function collectWalkProgress(): { seen: Array<unknown>; unsub: () => void } {
  const seen: Array<unknown> = []
  const unsub = localStore.subscribe(() => {
    seen.push(localStore.snapshotState().walkProgress)
  })
  return { seen, unsub }
}

beforeEach(async () => {
  // F1 (tada#3): this file pins PER-CHUNK chip observability with real
  // timers — run the walk coalescer in its synchronous per-chunk mode (the
  // coalesced cadence itself is pinned by session-pull-coalesce.test.ts).
  setWalkFlushWindowForTests(0)
  setWebappModeForTests(true)
  resetSyncEngine()
  resetSessionLane()
  await deleteSessionDatabase()
  await freshReplica()
  pinClock('2026-12-15T10:00')
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetSyncEngine()
  resetSessionLane()
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

// ============================================================================
// The quiet tick + the fused delta
// ============================================================================

describe('sessionPull delta walks (P4)', () => {
  it('a quiet tick is one count-1 delta query per entity type + the fact plane — probeSkipped, stamp advanced, no chip, no apply', async () => {
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.facts = [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2) })]
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'soil', 'soil_f1')
    const { fetchMock, calls } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)

    // Cold start: the full walk stamps the cursors + totals.
    const cold = await sessionPull()
    expect(cold.mode).toBe('full')
    const { storage } = sessionLane()
    expect(await storage.getMeta('last-walk-seq')).toEqual({ entity: 1, fact: 1 })

    // Quiet tick: three count-1 delta queries (Task, Recurrence, facts),
    // all fast-path empty.
    calls.length = 0
    const { seen, unsub } = collectWalkProgress()
    const quiet = await sessionPull()
    unsub()
    expect(quiet.probeSkipped).toBe(true)
    expect(calls.length).toBe(3)
    for (const body of calls) {
      expect(body['count']).toBe(1)
      expect(typeof body['since_seq']).toBe('number')
    }
    expect(calls.map((b) => b['type'])).toEqual(['Task', 'Recurrence', undefined])
    expect(seen.every((p) => p === null)).toBe(true)
    expect(localStore.snapshotState().walkProgress).toBeNull()
    // The stamp advanced to the MINIMUM of the per-type echoes (same values
    // — the log did not move).
    expect(await storage.getMeta('last-walk-seq')).toEqual({ entity: 1, fact: 1 })
    // Nothing was re-applied: the day still holds exactly its entry.
    expect(localStore.memory.snapshots.get(DAY)?.entries.length).toBe(1)
  })

  it('a changed Core pulls as a fused delta — changed rows upsert, vanished leave the day and the replica, stamps advance', async () => {
    const state = makeDeltaState()
    state.tasks = [
      taskRow('core_t1', uid(1)),
      ...Array.from({ length: 6 }, (_, i) => taskRow(`core_x${i}`, uid(60 + i))), // the entity plane's bulk
    ]
    state.facts = [
      eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'survivor' }),
      eventFactRow({ soilUuid: 'soil_f2', sourceId: uid(3), title: 'doomed' }),
      ...fillerFacts(10, 6), // the fact journal's bulk (a realistic valve baseline)
    ]
    for (const t of state.tasks) logInsert(state, 'core', t['uuid'] as string)
    for (const f of state.facts) logInsert(state, 'soil', f['uuid'] as string)
    const { fetchMock } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)

    const cold = await sessionPull()
    expect(cold.mode).toBe('full')
    const day0 = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day0.day.done.map((e) => e.title)).toEqual(['survivor', 'doomed'])

    // Core moves: an in-place entity amend (uuid stable — invisible to any
    // totals probe, caught by the delta), a new fact, a superseded fact.
    state.tasks[0] = taskRow('core_t1', uid(1), {
      data: { ...(taskRow('core_t1', uid(1))['data'] as Record<string, unknown>), title: 'amended in place' },
    })
    state.facts.push(eventFactRow({ soilUuid: 'soil_f3', sourceId: uid(4), title: 'newcomer' }))
    state.facts = state.facts.filter((f) => f['uuid'] !== 'soil_f2')
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'soil', 'soil_f3')
    logInsert(state, 'soil', 'soil_f2')

    const { seen, unsub } = collectWalkProgress()
    const delta = await sessionPull()
    unsub()
    expect(delta.mode).toBe('delta')
    expect(delta.entities).toBe(1)
    expect(delta.facts).toBe(1)
    expect(delta.vanished).toBe(1)

    // THE SHARED-DAY INVARIANT: the untouched entry SURVIVES the delta's
    // whole-day re-projection; the vanished entry leaves.
    const day = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day.day.done.map((e) => e.title)).toEqual(['survivor', 'newcomer'])
    // The in-place amend landed.
    expect(localStore.memory.items.get(uid(1))?.title).toBe('amended in place')
    // The replica dropped the vanished row.
    const { replica, storage } = sessionLane()
    expect(await replica.get('soil_f2')).toBeNull()
    expect(await replica.get('soil_f1')).not.toBeNull()
    expect(await replica.get('soil_f3')).not.toBeNull()
    // Stamps advanced to the walk's echoes (core: 7 cold inserts + the
    // amend; soil: 8 cold inserts + the insert/delete pair).
    expect(await storage.getMeta('last-walk-seq')).toEqual({ entity: 8, fact: 10 })
    // The delta chip fired mid-walk and cleared at the end. The ruled
    // denominator rode the probe's first pages: 1 changed Task + 1 changed
    // live fact + the vanished drop = 3 total changes.
    const nonNull = seen.filter((p) => p !== null) as Array<{
      mode?: string
      changesApplied?: number
      factsTotal?: number | null
    }>
    expect(nonNull.some((p) => p.mode === 'delta' && (p.changesApplied ?? 0) >= 2)).toBe(true)
    expect(nonNull.some((p) => p.mode === 'delta' && p.factsTotal === 3)).toBe(true)
    expect(localStore.snapshotState().walkProgress).toBeNull()
  })

  it('an epoch reset (the change_log going backwards) re-stamps the fresh echoes; unchanged data skips, and quiet ticks resume', async () => {
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1)), taskRow('core_t2', uid(5))]
    state.facts = [
      eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2) }),
      eventFactRow({ soilUuid: 'soil_f2', sourceId: uid(3) }),
    ]
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'core', 'core_t2')
    logInsert(state, 'soil', 'soil_f1')
    logInsert(state, 'soil', 'soil_f2')
    const { fetchMock, calls } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)

    const cold = await sessionPull()
    expect(cold.mode).toBe('full')
    const { storage } = sessionLane()
    expect(await storage.getMeta('last-walk-seq')).toEqual({ entity: 2, fact: 2 })

    // THE RESET: the instance re-seeded — the change_logs restart at 1 over
    // a SHORTER history, so every plane's MAX is now below the stamp.
    resetLogs(state)
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'soil', 'soil_f1')

    // The epoch tick: the cursor is CLEARED (no stamp a later killed walk
    // could mistake for caught-up), then the P3 gate decides — unchanged
    // data (totals + newest unchanged) → probeSkipped.
    calls.length = 0
    const epoch = await sessionPull()
    expect(epoch.probeSkipped).toBe(true)
    expect(await storage.getMeta('last-walk-seq')).toEqual({})
    expect(calls.length).toBe(6) // 3 delta probes (Task, Recurrence, facts) + 3 P3 probes

    // The NEXT tick stays on the conservative cold path (no cursor): an
    // unchanged Core skips at the P3 gate (3 queries) until data moves and
    // a completed walk re-stamps the delta era.
    calls.length = 0
    const quiet = await sessionPull()
    expect(quiet.probeSkipped).toBe(true)
    expect(calls.length).toBe(3)
  })

  it('the valve routes a lost-era delta into a full walk — converged, totals re-stamped', async () => {
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.facts = [
      eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'keep' }),
      eventFactRow({ soilUuid: 'soil_f2', sourceId: uid(3), title: 'gone 2' }),
      eventFactRow({ soilUuid: 'soil_f3', sourceId: uid(4), title: 'gone 3' }),
      eventFactRow({ soilUuid: 'soil_f4', sourceId: uid(5), title: 'gone 4' }),
    ]
    logInsert(state, 'core', 'core_t1')
    for (const f of state.facts) logInsert(state, 'soil', f['uuid'] as string)
    const { fetchMock } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)

    const cold = await sessionPull()
    expect(cold.mode).toBe('full')

    // THE LOST ERA: 3 of 4 facts superseded at once (4 changed live + 3
    // vanished = 7 > half the stamped 5).
    state.facts = [
      eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'keep' }),
      eventFactRow({ soilUuid: 'soil_f5', sourceId: uid(6), title: 'new 5' }),
      eventFactRow({ soilUuid: 'soil_f6', sourceId: uid(7), title: 'new 6' }),
      eventFactRow({ soilUuid: 'soil_f7', sourceId: uid(8), title: 'new 7' }),
      eventFactRow({ soilUuid: 'soil_f8', sourceId: uid(9), title: 'new 8' }),
    ]
    for (const uuid of ['soil_f5', 'soil_f6', 'soil_f7', 'soil_f8', 'soil_f2', 'soil_f3', 'soil_f4']) {
      logInsert(state, 'soil', uuid)
    }

    const fallback = await sessionPull()
    expect(fallback.mode).toBe('full')
    const day = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day.day.done.map((e) => e.title).sort()).toEqual(['keep', 'new 5', 'new 6', 'new 7', 'new 8'])
    const { replica, storage } = sessionLane()
    for (const gone of ['soil_f2', 'soil_f3', 'soil_f4']) {
      expect(await replica.get(gone)).toBeNull()
    }
    // The fresh totals rode the fallback walk (the valve's next baseline).
    expect(await storage.getMeta('last-walk-totals')).toEqual({
      entities: { Task: 1, Recurrence: 0 },
      facts: 5,
    })
  })

  it('a note fact arriving in a LATER delta than its event lands on the day entry (cross-chunk note arrival)', async () => {
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.facts = [
      eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'with a why' }),
      ...fillerFacts(20, 4),
    ]
    logInsert(state, 'core', 'core_t1')
    for (const f of state.facts) logInsert(state, 'soil', f['uuid'] as string)
    const { fetchMock } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)

    await sessionPull()
    expect(localStore.memory.snapshots.get(DAY)?.entries[0]?.notes).toBeUndefined()

    // The note arrives one delta later (the drain lane's task_source_id
    // shape — idiom 2 linkage).
    state.facts.push(
      noteFactRow({ soilUuid: 'soil_n1', eventSourceId: uid(2), description: 'the why' }),
    )
    logInsert(state, 'soil', 'soil_n1')
    const delta = await sessionPull()
    expect(delta.mode).toBe('delta')
    expect(delta.facts).toBe(1)
    const day = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day.day.done.map((e) => e.notes)).toEqual(['the why'])
  })

  it('a legacy-shaped probe answer (a rolled-back api) falls back to the P3 gate instead of storming full walks', async () => {
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.facts = [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2) })]
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'soil', 'soil_f1')
    const modern = deltaMock(state)
    vi.stubGlobal('fetch', modern.fetchMock)

    // Cold start on the modern api (stamps form).
    await sessionPull()

    // THE ROLLBACK: the api stopped carrying the delta fields entirely.
    const legacy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = (await modern.fetchMock(input, init)) as Response
      const body = (await response.json()) as { result?: Record<string, unknown> }
      if (body.result) {
        delete body.result['next_seq']
        delete body.result['vanished']
      }
      return jsonResponse(200, body)
    })
    vi.stubGlobal('fetch', legacy)

    // Unchanged data → the legacy gate matches → a quiet (if costlier) tick,
    // NOT a full walk.
    const callsBefore = legacy.mock.calls.length
    const outcome = await sessionPull()
    expect(outcome.probeSkipped).toBe(true)
    expect(legacy.mock.calls.length - callsBefore).toBe(6) // 3 legacy probes (Task, Recurrence, facts) + 3 P3 probes
  })

  it('RESURRECTION (tada#2): a Recurrence-only amend fires the delta — the non-first type probe sees it, the series converges, no full walk', async () => {
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.recurrences = [
      seriesRow('core_r1', uid(7)),
      seriesRow('core_r2', uid(8)),
      seriesRow('core_r3', uid(9)),
      seriesRow('core_r4', uid(10)),
    ]
    state.facts = [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2) })]
    for (const t of state.tasks) logInsert(state, 'core', t['uuid'] as string)
    for (const r of state.recurrences) logInsert(state, 'core', r['uuid'] as string)
    logInsert(state, 'soil', 'soil_f1')
    const { fetchMock, calls } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)

    const cold = await sessionPull()
    expect(cold.mode).toBe('full')
    const { storage } = sessionLane()
    expect(await storage.getMeta('last-walk-seq')).toEqual({ entity: 5, fact: 1 })

    // THE DEFECT SHAPE (tada#2): an in-place amend to ONLY the non-first
    // type — the series-end stamp (an rrule UNTIL), uuid stable, invisible
    // to the totals probes. The old first-type-only probe read this tick
    // quiet, stamped past it, and the series stayed stale until a forced
    // full walk.
    state.recurrences[3] = seriesRow('core_r4', uid(10), { rrule: 'FREQ=DAILY;UNTIL=20261220' })
    logInsert(state, 'core', 'core_r4')

    calls.length = 0
    const { seen, unsub } = collectWalkProgress()
    const delta = await sessionPull()
    unsub()
    // The delta fired — the OLD code stamped quiet here instead.
    expect(delta.mode).toBe('delta')
    expect(delta.entities).toBe(1)
    // The series amendment landed in the UI store.
    expect(localStore.memory.series.get(uid(10))?.recurrenceRule).toBe('FREQ=DAILY;UNTIL=20261220')
    // The stamp advanced past the amend (the per-type echoes' minimum).
    expect(await storage.getMeta('last-walk-seq')).toEqual({ entity: 6, fact: 1 })
    // Probe economics: exactly the three count-1 probes, and every walked
    // query consumed its fused first page — the changed Recurrence page
    // carried the amend, so NO further page fetches at all.
    expect(calls.length).toBe(3)
    for (const body of calls) {
      expect(body['count']).toBe(1)
      expect(typeof body['since_seq']).toBe('number')
    }
    // The delta chip fired mid-walk (denominator 1 — the changed series)
    // and cleared at walk end.
    const nonNull = seen.filter((p) => p !== null) as Array<{ mode?: string; factsTotal?: number | null }>
    expect(nonNull.some((p) => p.mode === 'delta' && p.factsTotal === 1)).toBe(true)
    expect(localStore.snapshotState().walkProgress).toBeNull()
  })
})
