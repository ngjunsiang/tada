/**
 * F1 (tada#3) regressions — the walk-scoped emit/invalidate coalescer at the
 * REAL seam: mock /mg pages walked by the REAL walker, sessionPull's
 * suppressed-emits scope, and invalidateReadQueries counted through a bound
 * QueryClient spy. Harness shapes follow session-pull-progressive.test.tsx
 * (same mock /mg wire, same fixtures).
 *
 * Invariants pinned here:
 * - a walk flushes AT MOST ~4x/second regardless of chunk count: with a
 *   window larger than the walk, every suppressed emit trails into ONE
 *   flush — the guaranteed final one (the old pipeline invalidated per
 *   chunk: 4 sweeps for this wire)
 * - THE UX INVARIANT HOLDS: the walk still renders as it walks — flushes
 *   fire MID-walk (deterministically, while the walk is parked on a gated
 *   page) delivering the applied days' notifications, and the trailing edge
 *   goes flat once the parked walk quiesces; the chip's progress FIELD
 *   stays per-chunk-current regardless of the delivery cadence
 * - the guaranteed final flush happens even when the walk THROWS — with the
 *   window larger than the killed walk's whole lifetime, the ONE
 *   notification the subscriber ever sees is the final flush (progress
 *   cleared, days applied)
 * - non-walk callers keep the immediate notify (no coalescing outside the
 *   walk scope).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueryClient } from '@tanstack/react-query'
import { setWebappModeForTests } from '../src/lib/base.js'
import {
  resetSessionLane,
  sessionLane,
  sessionPull,
  setWalkFlushWindowForTests,
} from '../src/lib/session-lane.js'
import {
  bindQueryClient,
  queryLocal,
  resetSyncEngine,
} from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, pinClock } from './replica.js'
import {
  deleteSessionDatabase,
  resetSessionDbConnection,
} from '../src/lib/session-idb.js'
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

/** The newest fact's day; fact i lives i days before it (newest-first walk
 *  order — today's days populate first). */
function dayN(i: number): string {
  return new Date(Date.UTC(2026, 11, 10) - i * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function eventFactRow(
  soilUuid: string,
  sourceId: string,
  day: string,
): Record<string, unknown> {
  return {
    uuid: soilUuid,
    type: 'Event',
    data: {
      source_id: sourceId,
      title: `done thing ${sourceId}`,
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
    integrity_hash: `sha256:${soilUuid}`,
    fidelity: 'primary',
    realized_at: `${day}T02:00:00+00:00`,
    canonical_at: `${day}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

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

/** The mock /mg wire (progressive suite's shape): probe (count:1) and walk
 *  (count:100) queries page the same truth, newest-first. */
function mgMock(state: MgState) {
  const calls: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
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
        result: {
          results: page,
          total: rows.length,
          start_index: start,
          count: page.length,
        },
      })
    },
  )
  return { fetchMock, calls }
}

/** Subscribe-collect every walkProgress value the store NOTIFIES (under the
 *  coalescer: one entry per flush, not per chunk). */
function collectNotifications(): {
  seen: Array<unknown>
  count: () => number
  unsub: () => void
} {
  const seen: Array<unknown> = []
  let n = 0
  const unsub = localStore.subscribe(() => {
    n += 1
    seen.push(localStore.snapshotState().walkProgress)
  })
  return { seen, count: () => n, unsub }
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
  setWalkFlushWindowForTests(0) // restore the suite-wide synchronous mode
  resetSyncEngine()
  resetSessionLane()
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

describe('sessionPull walk flush coalescer (F1, tada#3)', () => {
  it(
    'N chunks cost ≤ ceil(duration/window)+1 flushes — far below one sweep per chunk',
    { timeout: 30_000 },
    async () => {
      // 1,050 facts = 2 fact chunks (10-page flush + the 50-row remainder)
      // + 1 entity chunk + the walk-end full apply = 4 invalidations under
      // the old per-chunk pipeline. Coalesced with a window larger than the
      // walk itself: every suppressed emit trails into ONE flush (the
      // guaranteed final one) — ≤ ceil(duration/window)+1 per the sweep's
      // pinned bound (the walk's fake-clock duration is not zero — IDB
      // macrotasks tick it — so the bound is COMPUTED, not hoped).
      const facts = Array.from({ length: 1_050 }, (_, i) =>
        eventFactRow(`soil_f${i}`, uid(i + 1), dayN(i)),
      )
      const state: MgState = {
        tasks: [taskRow('core_t1', uid(9001)), taskRow('core_t2', uid(9002))],
        recurrences: [],
        facts,
      }
      const { fetchMock } = mgMock(state)
      vi.stubGlobal('fetch', fetchMock)
      vi.stubGlobal('requestAnimationFrame', undefined) // the trailing-timer path
      vi.useFakeTimers()
      setWalkFlushWindowForTests(5_000)

      const invalidateSpy = vi.fn()
      bindQueryClient({
        invalidateQueries: invalidateSpy,
      } as unknown as QueryClient)
      const { count, seen, unsub } = collectNotifications()

      const pull = sessionPull()
      const t0 = Date.now() // the mocked clock — fake timers own Date
      await vi.advanceTimersByTimeAsync(30_000)
      await pull
      const bound = Math.ceil((Date.now() - t0) / 5_000) + 1
      unsub()
      // Back to real timers before any further IndexedDB reads — a fake-IDB
      // op issued with no future advance would never fire.
      vi.useRealTimers()

      expect(invalidateSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
      expect(invalidateSpy.mock.calls.length).toBeLessThanOrEqual(bound)
      expect(count()).toBeLessThanOrEqual(bound)
      // Far below per-chunk regardless of the clock shape: 4 sweeps before.
      expect(invalidateSpy.mock.calls.length).toBeLessThan(4)
      // Coalescing broke nothing: the walk converged to Core truth.
      expect(localStore.memory.snapshots.size).toBe(1_050)
      expect(localStore.memory.items.size).toBe(2)
      const day = (await queryLocal('list', { day: dayN(0) })) as DayResult
      expect(day.day.done.map((e) => e.title)).toContain(
        `done thing ${uid(1)}`,
      )
      expect(localStore.snapshotState().walkProgress).toBeNull()
      expect(seen.length).toBeGreaterThan(0)
    },
  )

  it(
    'the walk still renders as it walks — a flush fires MID-walk (parked walk), chip field stays per-chunk current',
    { timeout: 30_000 },
    async () => {
      // 1,100 facts: chunk 1 (facts 0..999) applies after walk page 10; page
      // 11 parks until the test releases it — the walk is deterministically
      // alive while the coalesce window elapses.
      const facts = Array.from({ length: 1_100 }, (_, i) =>
        eventFactRow(`soil_f${i}`, uid(i + 1), dayN(i)),
      )
      const state: MgState = {
        tasks: [taskRow('core_t1', uid(9001))],
        recurrences: [],
        facts,
      }
      const base = mgMock(state)
      const baseFetch = base.fetchMock.getMockImplementation()!
      let releasePage11: (() => void) | null = null
      const parked = new Promise<void>((resolve) => {
        releasePage11 = resolve
      })
      let factWalkPages = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as {
            count?: number
            target_type?: string
          }
          if (
            String(input) === '/mg' &&
            body.count !== 1 &&
            body.target_type === 'fact'
          ) {
            factWalkPages += 1
            if (factWalkPages >= 11) await parked
          }
          return baseFetch(input, init)
        }),
      )
      vi.stubGlobal('requestAnimationFrame', undefined)
      vi.useFakeTimers()
      setWalkFlushWindowForTests(250)

      const invalidateSpy = vi.fn()
      bindQueryClient({
        invalidateQueries: invalidateSpy,
      } as unknown as QueryClient)
      const { count, seen, unsub } = collectNotifications()

      let settled = false
      const raw = sessionPull()
      void raw.catch(() => {})
      void raw.finally(() => {
        settled = true
      })

      // Let chunk 1 land (1,000 applied days). IDB macrotasks tick the fake
      // clock, so the exact landing time is not pinned — the walk is PARKED
      // on page 11 from here on, deterministically alive.
      for (let i = 0; i < 400 && localStore.memory.snapshots.size < 1_000; i++) {
        await vi.advanceTimersByTimeAsync(5)
      }
      expect(localStore.memory.snapshots.size).toBe(1_000)
      expect(settled).toBe(false) // the walk is parked, alive mid-journal

      // The chip's progress FIELD is per-chunk current regardless of what
      // the flush cadence has delivered so far.
      const field = localStore.snapshotState().walkProgress
      expect(field).toMatchObject({
        phase: 'facts',
        factsApplied: 1_000,
        daysHydrated: 1_000,
      })

      // A flush fires MID-walk (the walk is parked — nothing else can end
      // it) and delivers the applied state to subscribers: the UX-P8
      // renders-as-it-walks invariant under coalescing.
      const before = count()
      await vi.advanceTimersByTimeAsync(400)
      expect(count()).toBeGreaterThan(before)
      const delivered = seen.slice(before).filter((p) => p !== null) as Array<{
        phase?: string
        factsApplied?: number
        daysHydrated?: number
      }>
      expect(
        delivered.some(
          (p) =>
            p.phase === 'facts' &&
            p.factsApplied === 1_000 &&
            p.daysHydrated === 1_000,
        ),
      ).toBe(true)
      expect(invalidateSpy.mock.calls.length).toBeGreaterThanOrEqual(1)

      // Trailing, not repeating: once the parked walk's in-flight chunk
      // apply settles (its own suppressed emits drain), idling fires
      // nothing — quiesce until a FULL quiet second elapses, then pin the
      // flat window.
      let stable = count()
      let quietMs = 0
      while (quietMs < 1_000) {
        await vi.advanceTimersByTimeAsync(250)
        const now = count()
        if (now === stable) quietMs += 250
        else {
          stable = now
          quietMs = 0
        }
      }
      await vi.advanceTimersByTimeAsync(1_500)
      expect(count()).toBe(stable)

      // Release: the walk finishes, stamps, and the final flush clears the
      // chip with the walk-end invalidation.
      releasePage11?.()
      await vi.advanceTimersByTimeAsync(5_000)
      await raw
      unsub()
      expect(count()).toBeGreaterThan(stable)
      expect(seen[seen.length - 1]).toBeNull()
      expect(localStore.memory.snapshots.size).toBe(1_100)
      expect(localStore.snapshotState().walkProgress).toBeNull()
    },
  )

  it(
    'the final flush happens even when the walk THROWS — one notification, progress cleared, applied days persist',
    { timeout: 30_000 },
    async () => {
      const facts = Array.from({ length: 1_100 }, (_, i) =>
        eventFactRow(`soil_f${i}`, uid(i + 1), dayN(i)),
      )
      const state: MgState = {
        tasks: [taskRow('core_t1', uid(9001))],
        recurrences: [],
        facts,
      }
      const base = mgMock(state)
      const baseFetch = base.fetchMock.getMockImplementation()!
      let factWalkPages = 0
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as {
            count?: number
            target_type?: string
          }
          if (
            String(input) === '/mg' &&
            body.count !== 1 &&
            body.target_type === 'fact'
          ) {
            factWalkPages += 1
            // Kill from the 11th fact walk page onward — every retry
            // attempt included (the tab-frozen shape).
            if (factWalkPages >= 11)
              throw new TypeError('tab frozen mid-journal')
          }
          return baseFetch(input, init)
        }),
      )
      vi.stubGlobal('requestAnimationFrame', undefined)
      // A window LARGER than the killed walk's whole lifetime (backoff
      // retries cost ~7 s of fake time, plus the IDB clock ticks) — no
      // window flush can ever fire, so the only notification possible is
      // the final one.
      vi.useFakeTimers()
      setWalkFlushWindowForTests(60_000)

      const invalidateSpy = vi.fn()
      bindQueryClient({
        invalidateQueries: invalidateSpy,
      } as unknown as QueryClient)
      const { count, seen, unsub } = collectNotifications()

      let settled = false
      const raw = sessionPull()
      void raw.catch(() => {})
      // Track settlement WITHOUT leaking the derived rejection (finally
      // passes it through — swallow it; raw itself is asserted below).
      raw
        .finally(() => {
          settled = true
        })
        .catch(() => {})
      // Advance well past the retry budget (~7 s of backoff + attempt work).
      for (let i = 0; i < 120 && !settled; i++) {
        await vi.advanceTimersByTimeAsync(250)
      }
      await expect(raw).rejects.toThrow('tab frozen mid-journal')
      unsub()
      // Back to real timers before any further IndexedDB reads — a fake-IDB
      // op issued with no future advance would never fire.
      vi.useRealTimers()

      // Exactly ONE notification — the guaranteed final flush: progress
      // cleared, and the already-applied chunk-1 days are on screen.
      expect(count()).toBe(1)
      expect(seen[0]).toBeNull()
      expect(invalidateSpy.mock.calls.length).toBe(1)
      expect(localStore.memory.snapshots.size).toBe(1_000)
      const day = (await queryLocal('list', { day: dayN(0) })) as DayResult
      expect(day.day.done.map((e) => e.title)).toContain(
        `done thing ${uid(1)}`,
      )
      // A killed walk stamps nothing — the next tick re-walks.
      const { storage } = sessionLane()
      expect(await storage.getMeta('last-walk-probe')).toBeUndefined()
    },
  )

  it('non-walk callers keep the immediate notify — nothing coalesces outside the walk scope', async () => {
    // Production window in force; no sessionPull has ever opened the scope.
    setWalkFlushWindowForTests(250)
    vi.useFakeTimers()
    const { count, unsub } = collectNotifications()
    localStore.setSyncStatus('error')
    expect(count()).toBe(1) // delivered synchronously, no timer advance
    localStore.setWalkProgress({
      phase: 'entities',
      factsApplied: 0,
      factsTotal: null,
      daysHydrated: 0,
    })
    expect(count()).toBe(2)
    expect(localStore.snapshotState().syncStatus).toBe('error')
    unsub()
  })
})
