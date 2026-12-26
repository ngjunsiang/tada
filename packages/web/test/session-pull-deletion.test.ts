/**
 * Sync-reliability regressions at the REAL seam (2026-12-16 tada-sync
 * investigation, P1+P3): mock /mg pages carrying importer-shaped facts
 * (session-pull-rails fixtures' shapes) through probe → replica.refresh
 * (the REAL walker) → sessionPull → applySyncPull → queryLocal('list').
 *
 * Invariants pinned here:
 * - deletion propagation (P1): after a completed post-forget walk whose
 *   answer omits a previously-present entity/fact, the day view no longer
 *   renders its projections (the zz staleness case: the retired series
 *   VANISHES from the projected occurrences and the done rails), the appkit
 *   replica rows are gone, and deletedItems/deletedSeries reached the UI
 *   store — while everything still present survives (no over-deletion).
 * - cheap freshness (P3): an unchanged Core answers the probe with the same
 *   stamp → no full walk runs; a changed Core → the walk runs.
 * - conservative stamps: a walk killed mid-flight never stamps the probe —
 *   the next pull walks again.
 * - the 60 s interval (P3): an idle-but-visible tab converges without user
 *   interaction; cleanup stops the timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { wireCompanionTriggers } from '../src/lib/companion.js'
import { resetSessionLane, sessionLane, sessionPull } from '../src/lib/session-lane.js'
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

/** uuid-shaped source ids (isUuid gates the adapter projection). */
function uid(n: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(n).padStart(12, '0')}`
}

interface FactSpec {
  soilUuid: string
  sourceId: string
  title: string
}

/** One Event fact EXACTLY as the api's _row_to_fact_response returns it
 *  (soil.py) for an importer-minted fact (tada-importer translate.py). */
function eventFactRow(spec: FactSpec): Record<string, unknown> {
  return {
    uuid: spec.soilUuid,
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
      status: 'completed',
      resolved_at: `${DAY}T02:00:00+00:00`,
    },
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${DAY}T02:00:00+00:00`,
    canonical_at: `${DAY}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

/** One drained entity row in the /mg query answer shape. */
function entityRow(coreUuid: string, sourceId: string, kind: 'Task' | 'Recurrence', over: Record<string, unknown> = {}): Record<string, unknown> {
  const data: Record<string, unknown> =
    kind === 'Task'
      ? {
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
        }
      : {
          source_id: sourceId,
          title: 'zz test series',
          kind: 'task',
          rrule: 'FREQ=DAILY',
          // 01:00Z = 09:00 Asia/Singapore on DAY — one projected occurrence
          start_at: `${DAY}T01:00:00+00:00`,
          duration: null,
          time_zone: 'Asia/Singapore',
          notify: null,
          tags: [],
          refs: { tada: sourceId },
        }
  return {
    uuid: coreUuid,
    type: kind,
    data: { ...data, ...over },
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

/** The mock /mg wire: live state read per call (mutate `state` between
 *  pulls), /mg call log, and the /-/health lane advertisement. Probe
 *  (count:1) and walk (count:100) queries page the same truth. */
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

beforeEach(async () => {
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
// P1 — deletion propagation (the zz staleness regression)
// ============================================================================

describe('sessionPull deletion propagation — the completed walk is the truth snapshot', () => {
  it('a completed post-forget walk retires the zz series, its projected occurrences, and its fact rows', async () => {
    const zzUid = uid(9)
    const survivorUid = uid(1)
    const doomedUid = uid(2)
    const state: MgState = {
      tasks: [entityRow('core_surv', survivorUid, 'Task'), entityRow('core_doom', doomedUid, 'Task')],
      recurrences: [entityRow('core_zz', zzUid, 'Recurrence')],
      facts: [
        eventFactRow({ soilUuid: 'soil_zz', sourceId: uid(8), title: 'zz occurrence done' }),
        eventFactRow({ soilUuid: 'soil_surv', sourceId: uid(3), title: 'survivor done' }),
      ],
    }
    const { fetchMock } = mgMock(state)
    vi.stubGlobal('fetch', fetchMock)

    // Walk 1: zz is live — the series projects onto DAY and its completed
    // occurrence renders on the done rail.
    const outcome1 = await sessionPull()
    expect(outcome1.entities).toBe(3)
    expect(outcome1.facts).toBe(2)
    const day1 = (await queryLocal('list', { day: DAY })) as DayResult
    expect(day1.day.occurrences.map((o) => o.templateUid)).toContain(zzUid)
    expect(day1.day.done.map((e) => e.title)).toContain('zz occurrence done')
    expect(localStore.memory.series.has(zzUid)).toBe(true)

    // THE FORGET: Core retires zz (soft delete + supersession — entity rows
    // and its facts leave every /mg answer from now on).
    state.tasks = [entityRow('core_surv', survivorUid, 'Task')]
    state.recurrences = []
    state.facts = [eventFactRow({ soilUuid: 'soil_surv', sourceId: uid(3), title: 'survivor done' })]

    // Walk 2 (the pre-fix walks DID complete here — and still rendered zz):
    const outcome2 = await sessionPull()
    expect(outcome2.probeSkipped).toBeUndefined() // the probe moved → walked
    const day2 = (await queryLocal('list', { day: DAY })) as DayResult
    // the projected zz occurrence VANISHES from the day (the upsert-only
    // replica used to re-project it forever)
    expect(day2.day.occurrences).toEqual([])
    // the done rail drops the zz entry, keeps the survivor (no over-deletion)
    expect(day2.day.done.map((e) => e.title)).toEqual(['survivor done'])
    // the UI store received real deletedItems/deletedSeries
    expect(localStore.memory.series.has(zzUid)).toBe(false)
    expect(localStore.memory.items.has(doomedUid)).toBe(false)
    expect(localStore.memory.items.has(survivorUid)).toBe(true)
    // the appkit replica rows themselves are gone (the grows-forever leak dies)
    const { replica } = sessionLane()
    expect(await replica.get('core_zz')).toBeNull()
    expect(await replica.get('core_doom')).toBeNull()
    expect(await replica.get('soil_zz')).toBeNull()
    expect(await replica.get('core_surv')).not.toBeNull()
    expect(await replica.get('soil_surv')).not.toBeNull()
  })
})

// ============================================================================
// P3 — probe-before-walk (cheap freshness)
// ============================================================================

describe('sessionPull probe-before-walk', () => {
  it('an unchanged Core answers the probe with the same stamp — no full walk runs; a changed Core walks', async () => {
    const state: MgState = {
      tasks: [entityRow('core_t1', uid(1), 'Task')],
      recurrences: [],
      facts: [
        eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'first' }),
        eventFactRow({ soilUuid: 'soil_f2', sourceId: uid(3), title: 'second' }),
      ],
    }
    const { fetchMock, calls } = mgMock(state)
    vi.stubGlobal('fetch', fetchMock)

    // First pull: no stamp → the walk runs and stamps.
    const outcome1 = await sessionPull()
    expect(outcome1.probeSkipped).toBeUndefined()
    expect(localStore.memory.snapshots.get(DAY)?.entries.length).toBe(2)

    // Second pull, unchanged Core: three one-row probes, NO walk, no apply,
    // no invalidation — memory untouched. (This mock carries no delta
    // fields, so no cursor stamp ever forms: the quiet tick is the P3
    // probe-gate alone.)
    calls.length = 0
    const outcome2 = await sessionPull()
    expect(outcome2.probeSkipped).toBe(true)
    expect(calls.length).toBe(3)
    expect(calls.every((b) => b['count'] === 1)).toBe(true)
    expect(localStore.memory.snapshots.get(DAY)?.entries.length).toBe(2)

    // Core moves (a fact lands) → the probe differs → the walk runs again.
    state.facts = [
      ...state.facts,
      eventFactRow({ soilUuid: 'soil_f3', sourceId: uid(4), title: 'third thing' }),
    ]
    calls.length = 0
    const outcome3 = await sessionPull()
    expect(outcome3.probeSkipped).toBeUndefined()
    expect(calls.some((b) => b['target_type'] === 'fact' && b['count'] === 100)).toBe(true)
    expect(localStore.memory.snapshots.get(DAY)?.entries.length).toBe(3)
  })

  it('a killed walk never stamps the probe — the next pull walks again (conservative freshness)', { timeout: 20_000 }, async () => {
    const state: MgState = {
      tasks: [entityRow('core_t1', uid(1), 'Task')],
      recurrences: [],
      facts: [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'first' })],
    }
    const healthy = mgMock(state)
    const base = healthy.fetchMock.getMockImplementation()!
    let mgCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/mg') {
          mgCalls++
          const body = JSON.parse(String(init?.body)) as { count?: number }
          // kill the WALK (not the probes) — every retry, the tab stays dead
          if (body.count !== 1) throw new TypeError('tab frozen mid-walk')
        }
        return base(input, init)
      }),
    )
    await expect(sessionPull()).rejects.toThrow()
    // P2 rode out the death with the full retry budget: 6 probes (three
    // P3 freshness + three per-type sentinel seq harvests — tada#2) + the
    // walk's Task page attempted 4 times (initial + 3 retries)
    expect(mgCalls).toBe(10)
    const { storage } = sessionLane()
    // no stamp: a killed walk is NOT a truth snapshot
    expect(await storage.getMeta('last-walk-probe')).toBeUndefined()

    // the next pull walks again (the probe has nothing to match against)
    vi.stubGlobal('fetch', healthy.fetchMock)
    const outcome = await sessionPull()
    expect(outcome.probeSkipped).toBeUndefined()
    expect(outcome.entities).toBe(1)
    expect(await storage.getMeta('last-walk-probe')).toBeDefined()
  })
})

// ============================================================================
// P3 — the 60 s interval timer (idle-tab convergence)
// ============================================================================

describe('wireCompanionTriggers interval', () => {
  it('an idle-but-visible tab converges on the 60 s tick; cleanup stops the timer', { timeout: 30_000 }, async () => {
    const state: MgState = {
      tasks: [entityRow('core_t1', uid(1), 'Task')],
      recurrences: [],
      facts: [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2), title: 'first' })],
    }
    const { fetchMock, calls } = mgMock(state)
    vi.stubGlobal('fetch', fetchMock)
    // Fake ONLY the interval timers: fake-indexeddb schedules its
    // transactions on setImmediate, which full fake timers would freeze —
    // the pull must keep running on real microtasks while the 60 s ticks
    // fire virtually.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const stop = wireCompanionTriggers()
      // Tick 1 (t=60s): the pull walks (no stamp yet) — probes + full walk.
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(() => {
        // the pull ran (3 P3 probes + 3 per-type sentinel seq harvests —
        // all one-row)
        expect(calls.filter((b) => b['count'] === 1).length).toBe(6)
        expect(calls.some((b) => b['target_type'] === 'fact' && b['count'] === 100)).toBe(true) // and walked
      })
      // Ticks 2-3 (t=120s, 180s): unchanged Core → probe-only pulls.
      // (One tick per advance + a settle: a second tick fired mid-pull joins
      // the single-flight pull instead of issuing its own probes.)
      const before = calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(() => expect(calls.length - before).toBe(3))
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(() => expect(calls.length - before).toBe(6))
      // Detached: no further pulls, ever.
      stop()
      const afterStop = calls.length
      await vi.advanceTimersByTimeAsync(180_000)
      await new Promise((resolve) => setTimeout(resolve, 50)) // real timer — let any stray pull surface
      expect(calls.length).toBe(afterStop)
    } finally {
      vi.useRealTimers()
    }
  })
})
