/**
 * Build-stamp walk invalidation regressions (live incident 2026-12-17):
 * client-semantics deploys (the recurrence kind filter) never move Core, so
 * after reloading into the kind-filter build both liveness gates MATCHED and
 * sessionPull skipped the walk — the store kept the PRE-filter projection
 * (billy's transaction series still rendered). The fix: the walk stamp
 * records the RUNNING build's fingerprint (runningBuildFingerprint(), the
 * document's hashed /assets/ refs); a boot on a different build forces ONE
 * full walk — re-projecting everything under the new semantics — then
 * re-stamps, and quiet ticks resume.
 *
 * Invariants pinned here (the billy MOM-levy fixture follows
 * session-pull-recurrence-kinds.test.ts, the killed-walk harness
 * session-pull-progressive.test.tsx):
 * - THE REGRESSION: a stale pre-filter series in the store + matching
 *   probe/totals stamps + a DIFFERENT stored build stamp → sessionPull must
 *   FULL-walk (not probeSkipped, not delta) and the kind gate must REPLACE
 *   the store (billy gone; occurrence level too); the build meta is
 *   re-written to the running fingerprint and the forcing stops (ONE walk).
 * - A same-fingerprint boot keeps the quiet tick — the P3 probe-skip and
 *   the delta era's verified-empty skip both (the build gate sits before
 *   the gates, not over them).
 * - An empty stored build (cold start) walks the normal cold path and
 *   stamps the build after the completed walk.
 * - A killed forced walk leaves the OLD build stamp (a killed walk stamps
 *   nothing), so the next tick force-walks again — the same kill-safety
 *   rule as every stamp.
 * - LEGACY HERITAGE (parent-verified as the operator's LIVE case): the
 *   freshness bundle predates the build stamp, so the upgraded device's
 *   store carries probe/seq/totals stamps with the build key ABSENT —
 *   that shape force-walks once too (reading it as cold start would have
 *   let the probe gate skip the very first boot and keep the stale
 *   pre-filter projection), then never again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '@tada/core'
import { setWebappModeForTests } from '../src/lib/base.js'
import { DEFAULT_TADA_ZONE } from '../src/lib/mg.js'
import { resetSessionLane, sessionLane, sessionPull } from '../src/lib/session-lane.js'
import { queryLocal, resetSyncEngine } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { runningBuildFingerprint } from '../src/lib/update.js'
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

/** The newest fact's day; fact i lives i days before it (the api's
 *  `realized_at DESC` walk order = newest-first chunk order). */
function dayN(i: number): string {
  return new Date(Date.UTC(2026, 11, 10) - i * 86_400_000).toISOString().slice(0, 10)
}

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
 *  the MOM maid levy: kind:"transaction" plus the finance payload). Its rule
 *  (BYMONTHDAY=19) hits 2026-12-19 — a rendered phantom would show on that
 *  day. */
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

/** The stale PRE-filter projection of the billy row — what the old build's
 *  entityToTemplate (no kind gate; entityToItem maps non-event kinds to
 *  'task') wrote into the store before the filter shipped. */
const STALE_BILLY_SERIES: Item = {
  uid: BILLY_UID,
  kind: 'task',
  title: 'MOM maid levy',
  start: '2026-01-19T00:00',
  timeZone: 'Asia/Singapore',
  status: 'confirmed',
  tags: [],
  refs: [],
  recoveries: [],
  reschedules: [],
  recurrenceRule: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=19',
  createdAt: '2026-02-18T21:23',
  updatedAt: '2026-12-02T23:14',
}

/** The legacy-era Core state: one tada task + the billy series + one tada
 *  series (the kind-gate fixture). */
function kindGateState(): MgState {
  return {
    tasks: [taskRow('core_t1', uid(1))],
    recurrences: [billyRecurrenceRow('core_billy'), tadaSeriesRow('core_rec', uid(2))],
    facts: [],
  }
}

interface MgState {
  tasks: Array<Record<string, unknown>>
  recurrences: Array<Record<string, unknown>>
  facts: Array<Record<string, unknown>>
}

/** The legacy mock /mg wire: live state read per call, /mg call log. Probe
 *  (count:1) and walk (count:100) queries page the same truth — no delta
 *  fields (the P3-gate era the incident ran in). */
function mgMock(state: MgState) {
  const calls: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
    const body = JSON.parse(String(init?.body)) as { op: string; type?: string; target_type?: string; count?: number; start_index?: number }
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

// ============================================================================
// The delta-capable mock /mg wire (the killed-walk harness runs on it, so a
// same-build boot would be a verified-empty DELTA skip — the forced walk's
// full mode is then proof the BUILD stamp forced it, not Core movement)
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

type Row = Record<string, unknown>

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

interface FactSpec {
  soilUuid: string
  sourceId: string
  title?: string
  day?: string
}

/** One Event fact EXACTLY as the api's _row_to_fact_response returns it. */
function eventFactRow(spec: FactSpec): Row {
  const day = spec.day ?? dayN(0)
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

/** Make the jsdom document look like the deployed app shell that pulled the
 *  named hashed bundle (update.test.tsx's dressDocument pattern) — the
 *  fingerprint sessionPull's build gate reads. Returns it (and guards the
 *  dressing: an empty fingerprint would silently disable the gate). */
function dressBuild(bundle: string): string {
  document.head.innerHTML = `<link rel="stylesheet" href="/assets/${bundle}.css">`
  document.body.innerHTML = `<script type="module" src="/assets/${bundle}.js"></script>`
  const fingerprint = runningBuildFingerprint()
  expect(fingerprint).not.toBe('')
  return fingerprint
}

/** Inject the stale pre-filter series additively — the exact applySyncPull
 *  shape the old build's chunk path applied with. */
async function seedStaleBillySeries(): Promise<void> {
  const changed = await localStore.applySyncPull({
    type: 'sync',
    full: false,
    items: [],
    series: [STALE_BILLY_SERIES],
    snapshots: [],
    deletedItems: [],
    deletedSeries: [],
    syncCursor: 0,
    dbEpoch: 'session-lane',
    hasMore: false,
    nextCursor: null,
    zone: DEFAULT_TADA_ZONE,
  })
  expect(changed).toBe(true)
  expect(localStore.memory.series.has(BILLY_UID)).toBe(true)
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
  document.head.innerHTML = ''
  document.body.innerHTML = ''
})

describe('sessionPull build-stamp invalidation — client-semantics deploys re-converge', () => {
  it('THE REGRESSION: a different stored build forces ONE full walk — the kind gate replaces the stale pre-filter store', async () => {
    const oldFp = dressBuild('index-filterless')
    const { fetchMock, calls } = mgMock(kindGateState())
    vi.stubGlobal('fetch', fetchMock)
    const { storage } = sessionLane()

    // Boot 1 (the filterless build): the pull completes and stamps the
    // probe + totals + the OLD build's fingerprint.
    const first = await sessionPull()
    expect(first.mode).toBe('full')
    expect(first.entities).toBe(2)
    expect(first.skipped).toBe(1) // the CURRENT code's kind gate counts the billy row
    expect(await storage.getMeta('last-walk-build')).toBe(oldFp)
    expect(await storage.getMeta('last-walk-probe')).toBeDefined()

    // The stale pre-filter store: the OLD build's chunk apply wrote the
    // billy series (its adapter had no kind gate). The phantom is on screen.
    await seedStaleBillySeries()

    // Boot 2 (reload into the kind-filter build): NOTHING moved in Core —
    // the P3 gate alone would probeSkipped and keep the phantom (the live
    // incident). The build stamp must force the re-projection.
    const runningFp = dressBuild('index-kindfilter')
    expect(runningFp).not.toBe(oldFp)
    const outcome = await sessionPull()
    expect(outcome.probeSkipped).toBeUndefined()
    expect(outcome.mode).toBe('full')
    expect(outcome.entities).toBe(2)
    expect(outcome.skipped).toBe(1)

    // The kind-gated projection REPLACED the store — the stale template is
    // gone (template level and occurrence level: BYMONTHDAY=19 hits
    // 2026-12-19, so a rendered phantom would show there).
    expect(localStore.memory.series.has(BILLY_UID)).toBe(false)
    expect(localStore.memory.series.size).toBe(1)
    const levyDay = (await queryLocal('list', { day: '2026-12-19' })) as DayResult
    expect(levyDay.day.occurrences.map((o) => o.templateUid)).not.toContain(BILLY_UID)
    const tadaDay = (await queryLocal('list', { day: '2026-12-15' })) as DayResult
    expect(tadaDay.day.occurrences.map((o) => o.templateUid)).toContain(uid(2))

    // Stamps re-written: the build meta carries the RUNNING fingerprint.
    expect(await storage.getMeta('last-walk-build')).toBe(runningFp)
    expect(await storage.getMeta('last-walk-probe')).toBeDefined()

    // ONE walk, then quiet ticks resume: the third pull probeSkips again.
    calls.length = 0
    const third = await sessionPull()
    expect(third.probeSkipped).toBe(true)
    expect(calls.length).toBe(3) // the P3 probe only — no walk
    expect(await storage.getMeta('last-walk-build')).toBe(runningFp)
  })

  it('a same-fingerprint boot keeps the P3 probe-skip — no walk, no apply', async () => {
    dressBuild('index-kindfilter')
    const { fetchMock, calls } = mgMock(kindGateState())
    vi.stubGlobal('fetch', fetchMock)
    const { storage } = sessionLane()

    const first = await sessionPull()
    expect(first.mode).toBe('full')
    expect(await storage.getMeta('last-walk-build')).toBe(runningBuildFingerprint())

    // Same build, quiet Core: the P3 gate skips exactly as before — the
    // build stamp adds nothing to a same-build quiet tick.
    calls.length = 0
    const second = await sessionPull()
    expect(second.probeSkipped).toBe(true)
    expect(second.mode).toBeUndefined()
    expect(calls.length).toBe(3) // the P3 probe only
    expect(await storage.getMeta('last-walk-build')).toBe(runningBuildFingerprint())
  })

  it('an empty stored build (cold start) walks the normal cold path and stamps the build after', async () => {
    const fp = dressBuild('index-kindfilter')
    const { fetchMock } = mgMock(kindGateState())
    vi.stubGlobal('fetch', fetchMock)
    const { storage } = sessionLane()

    // Fresh database: no build stamp, no probe stamp — the plain cold start.
    expect(await storage.getMeta('last-walk-build')).toBeUndefined()
    const outcome = await sessionPull()
    expect(outcome.mode).toBe('full')
    expect(outcome.probeSkipped).toBeUndefined()
    expect(localStore.memory.series.has(BILLY_UID)).toBe(false) // the gate held on the cold walk too

    // The build stamped after the completed walk + apply.
    expect(await storage.getMeta('last-walk-build')).toBe(fp)
    expect(await storage.getMeta('last-walk-probe')).toBeDefined()
  })

  it('a same-fingerprint boot on the delta era keeps the verified-empty delta skip (the build gate sits before the delta branch, not over it)', async () => {
    dressBuild('index-kindfilter')
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.facts = [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(2) })]
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'soil', 'soil_f1')
    const { fetchMock, calls } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)
    const { storage } = sessionLane()

    const cold = await sessionPull()
    expect(cold.mode).toBe('full')

    // Same build, quiet Core: one count-1 delta probe per entity type plus
    // the fact plane (three), probeSkipped — the build gate did not force a
    // walk, and the delta fast path stays cheap.
    calls.length = 0
    const quiet = await sessionPull()
    expect(quiet.probeSkipped).toBe(true)
    expect(calls.length).toBe(3)
    for (const body of calls) {
      expect(body['count']).toBe(1)
      expect(typeof body['since_seq']).toBe('number')
    }
    expect(await storage.getMeta('last-walk-build')).toBe(runningBuildFingerprint())
  })

  it('LEGACY HERITAGE: a pre-feature store (probe/seq/totals stamped, build stamp ABSENT) force-walks once on first boot — the kind gate replaces the stale store, then quiet ticks resume', async () => {
    dressBuild('index-freshness')
    const state = makeDeltaState()
    state.tasks = [taskRow('core_t1', uid(1))]
    state.recurrences = [billyRecurrenceRow('core_billy'), tadaSeriesRow('core_rec', uid(2))]
    logInsert(state, 'core', 'core_t1')
    logInsert(state, 'core', 'core_billy')
    logInsert(state, 'core', 'core_rec')
    const { fetchMock, calls } = deltaMock(state)
    vi.stubGlobal('fetch', fetchMock)
    const { storage } = sessionLane()

    // The freshness bundle's cold boot stamps probe/seq/totals — its code
    // predates the build stamp, so the key it could not write is cleared
    // back to absent below (the exact live heritage shape).
    const cold = await sessionPull()
    expect(cold.mode).toBe('full')
    expect(await storage.getMeta('last-walk-probe')).toBeDefined()
    expect(await storage.getMeta('last-walk-seq')).toBeDefined()
    expect(await storage.getMeta('last-walk-totals')).toBeDefined()
    await storage.setMeta('last-walk-build', undefined)

    // The operator's desktop when the build-stamp build first boots: the
    // stale pre-filter series on screen, Core UNCHANGED — the delta probe
    // would answer verified-empty and keep the phantom.
    await seedStaleBillySeries()
    expect(await storage.getMeta('last-walk-build')).toBeUndefined()

    const runningFp = dressBuild('index-kindfilter')
    const outcome = await sessionPull()
    expect(outcome.probeSkipped).toBeUndefined()
    expect(outcome.mode).toBe('full')
    expect(outcome.entities).toBe(2)
    expect(outcome.skipped).toBe(1)
    expect(localStore.memory.series.has(BILLY_UID)).toBe(false)
    expect(localStore.memory.series.size).toBe(1)
    const levyDay = (await queryLocal('list', { day: '2026-12-19' })) as DayResult
    expect(levyDay.day.occurrences.map((o) => o.templateUid)).not.toContain(BILLY_UID)

    // The heritage walk wrote the build meta (exactly once per upgraded
    // device — from here the comparison branch owns the gate)…
    expect(await storage.getMeta('last-walk-build')).toBe(runningFp)

    // …and the next tick is the delta-era quiet skip.
    calls.length = 0
    const second = await sessionPull()
    expect(second.probeSkipped).toBe(true)
    expect(calls.length).toBe(3) // the per-type delta probes (Task, Recurrence, facts)
    expect(await storage.getMeta('last-walk-build')).toBe(runningFp)
  })

  it(
    'a killed forced walk leaves the OLD build stamp — the next tick force-walks again',
    { timeout: 60_000 },
    async () => {
      const oldFp = dressBuild('index-filterless')
      // 1,100 facts = 11 pages of 100; the lane's factPersistPages 10
      // flushes after page 10, so chunk 1 is durable + applied BEFORE the
      // kill at page 11 (the progressive harness's tab-frozen shape).
      const state = makeDeltaState()
      state.tasks = [taskRow('core_t1', uid(9001))]
      state.facts = Array.from({ length: 1_100 }, (_, i) =>
        eventFactRow({ soilUuid: `soil_f${i}`, sourceId: uid(i + 1), title: `done thing ${i}`, day: dayN(i) }),
      )
      logInsert(state, 'core', 'core_t1')
      for (const f of state.facts) logInsert(state, 'soil', f['uuid'] as string)
      const healthy = deltaMock(state)
      vi.stubGlobal('fetch', healthy.fetchMock)
      const { storage } = sessionLane()

      // Boot 1 (the filterless build) completes: probe/seq/totals + the OLD
      // build stamped.
      const first = await sessionPull()
      expect(first.mode).toBe('full')
      expect(first.facts).toBe(1_100)
      expect(await storage.getMeta('last-walk-build')).toBe(oldFp)
      const seqAfterFirst = await storage.getMeta('last-walk-seq')

      // Reload into the new build. NOTHING moved in Core — a same-build
      // boot would be a verified-empty delta skip (probeSkipped), so the
      // full walk that follows is forced by the BUILD stamp alone…
      const runningFp = dressBuild('index-kindfilter')
      const base = healthy.fetchMock.getMockImplementation()!
      let factWalkPages = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { count?: number; target_type?: string }
          if (String(input) === '/mg' && body.count !== 1 && body.target_type === 'fact') {
            factWalkPages++
            // Kill from the 11th fact WALK page onward — transport death,
            // EVERY retry attempt included.
            if (factWalkPages >= 11) throw new TypeError('tab frozen mid-journal')
          }
          return base(input, init)
        }),
      )
      // …and that forced walk dies mid-flight.
      await expect(sessionPull()).rejects.toThrow('tab frozen mid-journal')

      // Kill-safety: the OLD build stamp survives (a killed walk stamps
      // nothing), so the next tick force-walks again instead of reading as
      // converged. The seq stamp is untouched too.
      expect(await storage.getMeta('last-walk-build')).toBe(oldFp)
      expect(await storage.getMeta('last-walk-seq')).toEqual(seqAfterFirst)

      // The next (healthy) tick: forced again — a FULL walk under the new
      // build (unchanged Core would never open one on its own) converges,
      // then the build re-stamps and the forcing stops.
      vi.stubGlobal('fetch', healthy.fetchMock)
      const third = await sessionPull()
      expect(third.mode).toBe('full')
      expect(third.probeSkipped).toBeUndefined()
      expect(third.facts).toBe(1_100)
      expect(await storage.getMeta('last-walk-build')).toBe(runningFp)
    },
  )
})
