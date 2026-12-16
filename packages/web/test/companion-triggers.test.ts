/**
 * UX-P8 slice B regressions — mobile-aware pull triggers at the REAL seams:
 * pullCompanion's reason-gated interval tick (the ONLY gated reason) and
 * the service-worker message lane (sw.js's background-sync wakes routed
 * through the page's own session lane — the worker itself stays
 * credential-free and IDB-free).
 *
 * Invariants pinned here:
 * - the interval tick skips the ENTIRE pull (probe included, zero fetches)
 *   under SaveData / 2g / slow-2g / low-battery-not-charging; absent APIs
 *   never gate; charging or a healthy battery never gates.
 * - explicit/platform reasons (focus here; boot/sign-in/manual/
 *   background-sync by construction) pull ungated.
 * - `{ tada: 'pull' }` wakes the pull path (health probe first — the
 *   webappPull flip-flag lane), `{ tada: 'flush' }` wakes the flush path
 *   (sessionPull's probes WITHOUT a health fetch — flushSessionLane goes
 *   straight to the outbox + convergence pull); unknown payloads and
 *   non-objects are ignored; nothing throws into the SW event.
 * - background-sync registration: periodic 'tada-pull' only for the
 *   installed (standalone) context with the API present, one-off
 *   'tada-flush' wherever the API exists; a missing API or a rejected
 *   register is a silent skip (attempt, never throw).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { pullCompanion, wireCompanionTriggers } from '../src/lib/companion.js'
import { resetSessionLane } from '../src/lib/session-lane.js'
import { resetSyncEngine } from '../src/lib/sync-engine.js'
import { freshReplica, pinClock } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'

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

/** Minimal /mg wire: the health advertisement (write lane ON) + paginated
 *  query answers; every URL logged for path assertions. */
function mgMock() {
  const urls: string[] = []
  const mgCalls: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    urls.push(url)
    if (url === '/-/health') {
      return jsonResponse(200, { status: 'ok', apps: { tada: { write_lane: true } } })
    }
    if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
    const body = JSON.parse(String(init?.body)) as { count?: number }
    mgCalls.push(body)
    return jsonResponse(200, { ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
  })
  return { fetchMock, urls, mgCalls }
}

// -- navigator stubbing (own-property define + delete; the P123 onLine pattern) --

function setConnection(conn: unknown): void {
  Object.defineProperty(navigator, 'connection', { value: conn, configurable: true })
}

function setBattery(level: number, charging: boolean): void {
  Object.defineProperty(navigator, 'getBattery', {
    value: async () => ({ level, charging }),
    configurable: true,
  })
}

interface SwStub {
  registration: {
    periodicSync?: { register: ReturnType<typeof vi.fn> }
    sync?: { register: ReturnType<typeof vi.fn> }
  }
  emit: (data: unknown) => void
}

function stubServiceWorker(registration: SwStub['registration']): SwStub {
  const messageHandlers = new Set<(event: MessageEvent) => void>()
  const worker = {
    addEventListener: (type: string, handler: (event: MessageEvent) => void) => {
      if (type === 'message') messageHandlers.add(handler)
    },
    removeEventListener: (type: string, handler: (event: MessageEvent) => void) => {
      if (type === 'message') messageHandlers.delete(handler)
    },
    ready: Promise.resolve(registration as unknown as ServiceWorkerRegistration),
  }
  Object.defineProperty(navigator, 'serviceWorker', { value: worker, configurable: true })
  return {
    registration,
    emit: (data: unknown) => {
      for (const handler of [...messageHandlers]) handler({ data } as MessageEvent)
    },
  }
}

function unstubNavigator(): void {
  for (const prop of ['connection', 'getBattery', 'serviceWorker']) {
    delete (navigator as unknown as Record<string, unknown>)[prop]
  }
}

let stopTriggers: (() => void) | null = null

beforeEach(async () => {
  setWebappModeForTests(true)
  resetSyncEngine()
  resetSessionLane()
  await deleteSessionDatabase()
  await freshReplica()
  pinClock('2026-12-15T10:00')
})

afterEach(async () => {
  stopTriggers?.()
  stopTriggers = null
  vi.useRealTimers()
  vi.unstubAllGlobals()
  unstubNavigator()
  resetSyncEngine()
  resetSessionLane()
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

// ============================================================================
// The interval gate — ONLY the 'interval' reason is gated
// ============================================================================

describe('pullCompanion interval gate (UX-P8 slice B)', () => {
  it('saveData=true skips the entire interval pull (zero fetches); a focus pull is ungated', async () => {
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    setConnection({ saveData: true })

    await pullCompanion({ reason: 'interval' })
    expect(fetchMock).not.toHaveBeenCalled()

    // An explicit user-adjacent reason never gates — the walk is worth it.
    await pullCompanion({ reason: 'focus' })
    expect(fetchMock).toHaveBeenCalled()
  })

  it('2g and slow-2g skip the interval pull; a fast connection pulls', async () => {
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)

    setConnection({ effectiveType: '2g' })
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock).not.toHaveBeenCalled()

    setConnection({ effectiveType: 'slow-2g' })
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock).not.toHaveBeenCalled()

    setConnection({ effectiveType: '4g' })
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock).toHaveBeenCalled()
  })

  it('a low, discharging battery skips the interval pull; charging or healthy never gates', async () => {
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)

    setBattery(0.15, false)
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock).not.toHaveBeenCalled()

    setBattery(0.1, true)
    let before = fetchMock.mock.calls.length
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before)

    setBattery(0.8, false)
    before = fetchMock.mock.calls.length
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before)
  })

  it('absent connection/battery APIs never gate (absence is honest)', async () => {
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    // No navigator.connection, no navigator.getBattery — jsdom defaults.
    await pullCompanion({ reason: 'interval' })
    expect(fetchMock).toHaveBeenCalled()
  })
})

// ============================================================================
// The service-worker message lane — the SW wakes, the page syncs
// ============================================================================

describe('wireCompanionTriggers SW message lane (UX-P8 slice B)', () => {
  it("'{ tada: pull }' wakes the pull path and '{ tada: flush }' the flush path; unknown payloads are ignored; cleanup detaches", async () => {
    const { fetchMock, urls, mgCalls } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    const sw = stubServiceWorker({}) // no background-sync APIs here (tested below)

    stopTriggers = wireCompanionTriggers()

    // 'pull' → pullCompanion → webappPull → the flip-flag health fetch first.
    sw.emit({ tada: 'pull' })
    await vi.waitFor(() => {
      expect(urls.filter((u) => u === '/-/health').length).toBe(1)
      expect(mgCalls.length).toBeGreaterThan(0) // the sessionPull probes ran
    })

    // 'flush' → flushSessionLane: straight to the outbox + convergence pull —
    // NO health fetch this time, but /mg probes fire.
    const mgBefore = mgCalls.length
    const healthBefore = urls.filter((u) => u === '/-/health').length
    sw.emit({ tada: 'flush' })
    await vi.waitFor(() => {
      expect(mgCalls.length).toBeGreaterThan(mgBefore)
      expect(urls.filter((u) => u === '/-/health').length).toBe(healthBefore)
    })

    // Unknown payloads: ignored entirely (no fetches, no throws).
    const snap = mgCalls.length
    sw.emit({ tada: 'wat' })
    sw.emit('not-an-object')
    sw.emit(null)
    sw.emit(undefined)
    expect(mgCalls.length).toBe(snap)

    // Cleanup detaches the message lane — a wake after stop() is a no-op.
    stopTriggers?.()
    stopTriggers = null
    const after = mgCalls.length
    sw.emit({ tada: 'pull' })
    expect(mgCalls.length).toBe(after)
  })
})

// ============================================================================
// Background-sync registration — attempt, never throw
// ============================================================================

describe('background-sync registration (UX-P8 slice B)', () => {
  it('standalone + periodicSync present → periodic tada-pull (12 h floor) + one-off tada-flush registered', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(display-mode: standalone)' }))
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    const registration = {
      periodicSync: { register: vi.fn(async () => {}) },
      sync: { register: vi.fn(async () => {}) },
    }
    stubServiceWorker(registration)

    stopTriggers = wireCompanionTriggers()
    await vi.waitFor(() => {
      expect(registration.periodicSync?.register).toHaveBeenCalledWith('tada-pull', {
        minInterval: 12 * 60 * 60 * 1000,
      })
      expect(registration.sync?.register).toHaveBeenCalledWith('tada-flush')
    })
  })

  it('missing periodicSync API → periodic registration silently skipped; sync.register rejection is swallowed (no unhandled throw)', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(display-mode: standalone)' }))
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    const registration = {
      sync: { register: vi.fn(async () => { throw new Error('not allowed for this origin') }) },
    }
    stubServiceWorker(registration)

    stopTriggers = wireCompanionTriggers()
    // The one-off sync register was attempted and its rejection swallowed…
    await vi.waitFor(() => expect(registration.sync?.register).toHaveBeenCalledWith('tada-flush'))
    // …and wiring itself still completed (the interval lane was set up — a
    // real tick would pull; assert wiring alive by detaching cleanly).
    const still = stopTriggers
    expect(() => still?.()).not.toThrow()
    stopTriggers = null
    expect(fetchMock).not.toHaveBeenCalled() // registration never fetches
  })

  it('not installed (no standalone display) → periodic skipped even with the API present; absent sync API skipped silently', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    const registration = {
      periodicSync: { register: vi.fn(async () => {}) },
    }
    stubServiceWorker(registration)

    stopTriggers = wireCompanionTriggers()
    // Let the fire-and-forget registration settle.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(registration.periodicSync?.register).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
