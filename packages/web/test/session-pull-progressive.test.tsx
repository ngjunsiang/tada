/**
 * UX-P8 progressive-hydration regressions at the REAL seam: mock /mg pages
 * carrying importer-shaped facts through probe → replica.refresh (the REAL
 * walker, chunks ON) → sessionPull's per-chunk progressive apply →
 * applySyncPull(full:false) → queryLocal('list'). Harness shapes follow
 * session-pull-deletion.test.ts (same mock /mg wire, same fixtures — days
 * parameterized so per-day hydration is observable).
 *
 * Invariants pinned here:
 * - THE UX INVARIANT: a walk killed mid-fact-journal leaves the
 *   ALREADY-APPLIED days rendering (recent days present, later pages' days
 *   absent), walkProgress cleared, and the probe stamp UNSET — the next
 *   pull re-walks and converges. Before this slice the killed walk rendered
 *   NOTHING (the whole pull applied only at walk end).
 * - a completed progressive walk converges to exactly the Core truth, and
 *   the chip-visible progress actually fired mid-walk (subscribe-collected
 *   store snapshots show phase 'facts' with the first chunk's counts).
 * - the probe-skip path never raises walkProgress and applies nothing.
 * - the chip renders walk progress above every other state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { setWebappModeForTests } from '../src/lib/base.js'
import { resetSessionLane, sessionLane, sessionPull, setWalkFlushWindowForTests } from '../src/lib/session-lane.js'
import { queryLocal, resetSyncEngine } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, pinClock } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'
import { SyncStatusChip } from '../src/components/SyncStatusChip.js'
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

/** The newest fact's day; fact i lives i days before it (the api's
 *  `realized_at DESC` walk order = newest-first chunk order). */
function dayN(i: number): string {
  return new Date(Date.UTC(2026, 11, 10) - i * 86_400_000).toISOString().slice(0, 10)
}

interface FactSpec {
  soilUuid: string
  sourceId: string
  title: string
  day: string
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
      start_at: `${spec.day}T01:00:00+00:00`,
      tags: ['garden'],
    },
    metadata: {
      source: 'tada',
      day: spec.day,
      status: 'completed',
      resolved_at: `${spec.day}T02:00:00+00:00`,
    },
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${spec.day}T02:00:00+00:00`,
    canonical_at: `${spec.day}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

/** One drained Task entity row in the /mg query answer shape. */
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

interface MgState {
  tasks: Array<Record<string, unknown>>
  recurrences: Array<Record<string, unknown>>
  facts: Array<Record<string, unknown>>
}

/** The mock /mg wire: live state read per call (array order = walk order),
 *  /mg call log. Probe (count:1) and walk (count:100) queries page the same
 *  truth — exactly the server's newest-first ordering contract. */
function mgMock(state: MgState) {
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

/** Subscribe-collect every walkProgress value the store emits during the
 *  closure (emit() is synchronous, so a synchronous collector sees each
 *  per-chunk update without timers). */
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
// THE UX INVARIANT — a killed walk leaves its applied days rendering
// ============================================================================

describe('sessionPull progressive hydration — the walk renders as it walks', () => {
  it(
    'a walk killed mid-fact-journal keeps the already-applied days on screen (stamp unset, walkProgress cleared); the next pull converges',
    { timeout: 30_000 },
    async () => {
      // 1,100 facts = 11 pages of 100 (the lane's default pageSize); the
      // lane's factPersistPages 10 flushes after page 10 → chunk 1 (facts
      // 0..999, one day each) is durable + applied BEFORE the kill.
      const facts = Array.from({ length: 1_100 }, (_, i) =>
        eventFactRow({ soilUuid: `soil_f${i}`, sourceId: uid(i + 1), title: `done thing ${i}`, day: dayN(i) }),
      )
      const state: MgState = { tasks: [taskRow('core_t1', uid(9001))], recurrences: [], facts }
      const healthy = mgMock(state)
      const base = healthy.fetchMock.getMockImplementation()!
      let factWalkPages = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { count?: number; target_type?: string }
          if (String(input) === '/mg' && body.count !== 1 && body.target_type === 'fact') {
            factWalkPages++
            // Kill from the 11th fact WALK page onward (transport death — the
            // tab-frozen shape, EVERY retry attempt included): pages 1-10
            // flushed + applied as chunk 1, page 11's rows were in the flush
            // buffer only, and the walk dies through its full retry budget.
            if (factWalkPages >= 11) throw new TypeError('tab frozen mid-journal')
          }
          return base(input, init)
        }),
      )

      const { seen, unsub } = collectWalkProgress()
      await expect(sessionPull()).rejects.toThrow('tab frozen mid-journal')
      unsub()

      // THE POINT: the days from the applied chunk RENDER — today-equivalent
      // (fact 0) and chunk 1's last row (fact 999) alike.
      for (const i of [0, 1, 500, 999]) {
        const day = (await queryLocal('list', { day: dayN(i) })) as DayResult
        expect(day.day.done.map((e) => e.title)).toContain(`done thing ${i}`)
      }
      // Later pages' days are absent (never flushed / never applied).
      for (const i of [1000, 1099]) {
        const day = (await queryLocal('list', { day: dayN(i) })) as DayResult
        expect(day.day.done.map((e) => e.title)).toEqual([])
      }
      // The entity chunk applied too (additive, full:false).
      expect(localStore.memory.items.size).toBe(1)

      // Chip-visible progress fired mid-walk: phase 'facts' with chunk 1's
      // exact counts, then CLEARED once the rejection settled.
      const nonNull = seen.filter((p) => p !== null) as Array<{
        phase: string
        factsApplied: number
        factsTotal: number | null
        daysHydrated: number
      }>
      expect(nonNull.length).toBeGreaterThan(0)
      expect(nonNull.some((p) => p.phase === 'facts' && p.factsApplied === 1_000 && p.daysHydrated === 1_000)).toBe(true)
      expect(nonNull.every((p) => p.factsTotal === 1_100)).toBe(true)
      expect(localStore.snapshotState().walkProgress).toBeNull()

      // A killed walk stamps nothing — the next tick re-walks…
      const { storage } = sessionLane()
      expect(await storage.getMeta('last-walk-probe')).toBeUndefined()

      // …and the next (healthy) pull converges ALL days, including the lost
      // page 11, then stamps.
      vi.stubGlobal('fetch', healthy.fetchMock)
      const outcome = await sessionPull()
      expect(outcome.probeSkipped).toBeUndefined()
      expect(outcome.facts).toBe(1_100)
      for (const i of [0, 999, 1000, 1099]) {
        const day = (await queryLocal('list', { day: dayN(i) })) as DayResult
        expect(day.day.done.map((e) => e.title)).toContain(`done thing ${i}`)
      }
      expect(await storage.getMeta('last-walk-probe')).toBeDefined()
      expect(localStore.snapshotState().walkProgress).toBeNull()
    },
  )

  it(
    'a completed progressive walk converges to the same state as the old atomic apply — with chip-visible progress mid-walk',
    { timeout: 20_000 },
    async () => {
      // 1,050 facts → chunk 1 (facts 0..999) + remainder chunk (facts
      // 1000..1049) → the accumulated-day re-apply + final full apply run.
      const facts = Array.from({ length: 1_050 }, (_, i) =>
        eventFactRow({ soilUuid: `soil_f${i}`, sourceId: uid(i + 1), title: `done thing ${i}`, day: dayN(i) }),
      )
      const state: MgState = {
        tasks: [taskRow('core_t1', uid(9001)), taskRow('core_t2', uid(9002))],
        recurrences: [],
        facts,
      }
      const { fetchMock } = mgMock(state)
      vi.stubGlobal('fetch', fetchMock)

      const { seen, unsub } = collectWalkProgress()
      const outcome = await sessionPull()
      unsub()

      expect(outcome.probeSkipped).toBeUndefined()
      expect(outcome.facts).toBe(1_050)
      expect(outcome.entities).toBe(2)

      // Converged = Core truth, everywhere: the end-of-walk FULL apply
      // re-projects replica.all() idempotently over the progressive applies.
      expect(localStore.memory.snapshots.size).toBe(1_050)
      expect(localStore.memory.items.size).toBe(2)
      for (const i of [0, 500, 999, 1000, 1049]) {
        const day = (await queryLocal('list', { day: dayN(i) })) as DayResult
        expect(day.day.done.map((e) => e.title)).toContain(`done thing ${i}`)
      }

      // The chip saw real progress: the first chunk's phase-'facts' snapshot
      // (1000 applied / 1000 distinct days / probe total 1050).
      const nonNull = seen.filter((p) => p !== null) as Array<{
        phase: string
        factsApplied: number
        factsTotal: number | null
        daysHydrated: number
      }>
      expect(nonNull.length).toBeGreaterThan(0)
      expect(nonNull.some((p) => p.phase === 'facts' && p.factsApplied === 1_000 && p.daysHydrated === 1_000)).toBe(true)
      // Cleared at walk end.
      expect(localStore.snapshotState().walkProgress).toBeNull()
      const { storage } = sessionLane()
      expect(await storage.getMeta('last-walk-probe')).toBeDefined()
    },
  )

  it('the probe-skip path never raises walkProgress and applies nothing', async () => {
    const state: MgState = {
      tasks: [taskRow('core_t1', uid(9001))],
      recurrences: [],
      facts: [eventFactRow({ soilUuid: 'soil_f1', sourceId: uid(1), title: 'first', day: dayN(0) })],
    }
    const { fetchMock } = mgMock(state)
    vi.stubGlobal('fetch', fetchMock)

    // First pull walks + stamps (and may flash walkProgress — fine).
    await sessionPull()
    const entriesAfterFirst = localStore.memory.snapshots.get(dayN(0))?.entries.length
    expect(entriesAfterFirst).toBe(1)

    // Second pull: stamp matches → probe-only. No walkProgress at any point,
    // memory untouched.
    const { seen, unsub } = collectWalkProgress()
    const outcome = await sessionPull()
    unsub()
    expect(outcome.probeSkipped).toBe(true)
    expect(seen.every((p) => p === null)).toBe(true)
    expect(localStore.snapshotState().walkProgress).toBeNull()
    expect(localStore.memory.snapshots.get(dayN(0))?.entries.length).toBe(1)
    expect(localStore.memory.items.size).toBe(1)
  })
})

// ============================================================================
// The chip — walk progress outranks every other state
// ============================================================================

describe('SyncStatusChip walk progress (UX-P8)', () => {
  it('renders the ruled plain syncing chip while a walk is applying — above error and every other state', () => {
    localStore.setSyncError('sync failed')
    localStore.setSyncStatus('error')
    render(<SyncStatusChip />)
    act(() => {
      localStore.setWalkProgress({ phase: 'facts', factsApplied: 500, factsTotal: 1_050, daysHydrated: 120 })
    })
    expect(screen.getByRole('status').textContent).toContain('syncing … (500/1050)')

    // Probe total unknown (facts not walked) → bare `syncing …`, no fraction.
    act(() => {
      localStore.setWalkProgress({ phase: 'entities', factsApplied: 0, factsTotal: null, daysHydrated: 0 })
    })
    expect(screen.getByRole('status').textContent).toContain('syncing …')
    expect(screen.getByRole('status').textContent).not.toContain('/')
    // The ruled copy retires the jargon entirely.
    expect(screen.getByRole('status').textContent).not.toContain('hydrating')
  })

  it('renders the ruled delta chip (P4) — syncing … (applied/total) while a delta applies, bare while the total is unknown', () => {
    localStore.setSyncError('sync failed')
    localStore.setSyncStatus('error')
    render(<SyncStatusChip />)
    act(() => {
      localStore.setWalkProgress({ mode: 'delta', phase: 'facts', factsApplied: 0, factsTotal: 8, daysHydrated: 0, changesApplied: 5 })
    })
    expect(screen.getByRole('status').textContent).toContain('syncing … (5/8)')
    expect(screen.getByRole('status').textContent).not.toContain('hydrating')
    // Total unknown → bare `syncing …`.
    act(() => {
      localStore.setWalkProgress({ mode: 'delta', phase: 'facts', factsApplied: 0, factsTotal: null, daysHydrated: 0, changesApplied: 5 })
    })
    expect(screen.getByRole('status').textContent).toContain('syncing …')
    expect(screen.getByRole('status').textContent).not.toContain('/')
    act(() => {
      localStore.setWalkProgress(null)
    })
  })

  it('walkProgress null (no walk) → the chip behaves exactly as before', () => {
    localStore.setWalkProgress(null)
    localStore.setSyncStatus('idle')
    render(<SyncStatusChip />)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
