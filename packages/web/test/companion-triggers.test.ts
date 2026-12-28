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
 * - P6 entity-change push: the /mg/events SSE stream is the URGENCY lane —
 *   entity_changed / fact_changed notifications trigger ONE coalesced pull
 *   (a burst costs exactly one tick; single-flight is the coalescer), the
 *   'push' reason is never gated (the server said it changed), a dead
 *   stream never disables liveness (the 60s interval still pulls), a
 *   closed stream revives on the next comeback, and teardown closes the
 *   stream.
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

// ============================================================================
// P6 entity-change push — the SSE stream is the URGENCY lane
// ============================================================================

/** EventSource double (jsdom has none): records instances + listeners so
 *  tests drive frames and lifecycle events. ReadyState mimics WHATWG
 *  (1 connecting/open, 2 closed). */
class FakeSSE {
  static readonly instances: FakeSSE[] = []
  readonly readyState = 1
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  readonly listeners = new Map<string, Array<(event: { data: unknown }) => void>>()
  closed = false

  constructor(readonly url: string) {
    FakeSSE.instances.push(this)
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  close(): void {
    this.closed = true
  }

  emit(type: string, data: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data })
  }
}

function stubSSE(): void {
  FakeSSE.instances.length = 0
  vi.stubGlobal('EventSource', FakeSSE)
}

function lastStream(): FakeSSE {
  expect(FakeSSE.instances.length).toBeGreaterThan(0)
  return FakeSSE.instances[FakeSSE.instances.length - 1]
}

describe('P6 entity-change push lane', () => {
  it('subscribes /mg/events for the P6 vocabulary; teardown closes the stream', () => {
    stubSSE()
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)

    stopTriggers = wireCompanionTriggers()
    const source = lastStream()
    expect(source.url).toBe('/mg/events')
    expect(source.listeners.has('entity_changed')).toBe(true)
    expect(source.listeners.has('fact_changed')).toBe(true)
    expect(source.listeners.has('artifact_delta')).toBe(false)

    stopTriggers?.()
    stopTriggers = null
    expect(source.closed).toBe(true)
  })

  it('a burst of notifications coalesces into ONE trailing pull (~3 s debounce); a manual pull during the window runs immediately; teardown cancels the armed pull', async () => {
    stubSSE()
    const { fetchMock, mgCalls, urls } = mgMock()
    vi.stubGlobal('fetch', fetchMock)

    // Fake timers FIRST so the debounce timer lands on the fake clock. One
    // health fetch per pull cycle (webappPull re-probes the flip flag) is
    // the pull counter.
    vi.useFakeTimers()
    stopTriggers = wireCompanionTriggers()

    // Three rapid notifications: ZERO immediate fetches — the first event
    // arms the trailing window, the rest are absorbed by the armed timer.
    for (const seq of [1, 2, 3]) {
      lastStream().emit('entity_changed', JSON.stringify({ changes: [{ uuid: `e${seq}`, seq }] }))
    }
    expect(fetchMock).not.toHaveBeenCalled()

    // Crossing the window: exactly ONE pull cycle for the whole burst (the
    // coalesced events are covered by the pull's own probes).
    await vi.advanceTimersByTimeAsync(3_500)
    expect(urls.filter((u) => u === '/-/health')).toHaveLength(1)
    expect(mgCalls.length).toBeGreaterThan(0)

    // A manual pull during a NEW window runs immediately, unaffected by the
    // debounce — and the event's armed pull still lands AFTER it (never
    // lost, just deferred past the window).
    lastStream().emit('entity_changed', JSON.stringify({ changes: [{ uuid: 'z', seq: 8 }] }))
    const healthBefore = urls.filter((u) => u === '/-/health').length
    const manual = pullCompanion({ reason: 'manual' })
    await vi.advanceTimersByTimeAsync(1_000)
    await manual
    const afterManual = urls.filter((u) => u === '/-/health').length
    expect(afterManual).toBe(healthBefore + 1) // immediate — no 3 s wait
    await vi.advanceTimersByTimeAsync(3_000)
    expect(urls.filter((u) => u === '/-/health')).toHaveLength(afterManual + 1) // the armed pull landed

    // Teardown cancels the armed pull — a wake after stop() is a no-op.
    stopTriggers?.()
    stopTriggers = null
    lastStream().emit('entity_changed', JSON.stringify({ changes: [{ uuid: 'q', seq: 9 }] }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(urls.filter((u) => u === '/-/health')).toHaveLength(afterManual + 1)
  })

  it("reason 'push' pulls ungated (SaveData on — the server said it changed)", async () => {
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    setConnection({ saveData: true })

    await pullCompanion({ reason: 'push' })
    expect(fetchMock).toHaveBeenCalled()
  })

  it('a CLOSED stream never disables liveness — the interval timer still pulls', async () => {
    stubSSE()
    const { fetchMock, mgCalls } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    // Fake timers FIRST so the wiring's setInterval lands on the fake clock.
    vi.useFakeTimers()
    stopTriggers = wireCompanionTriggers()
    // The api refuses the stream (auth death / redeploy) → hard close.
    const source = lastStream()
    Object.defineProperty(source, 'readyState', { value: 2, configurable: true })
    source.onerror?.()

    try {
      // Step the fake clock until the interval tick's pull chain lands
      // (each advance flushes the chain's microtasks; the 60 s tick fires
      // somewhere in the first two dozen steps).
      for (let i = 0; i < 24 && mgCalls.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(5_000)
      }
      expect(mgCalls.length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a comeback revives a closed stream — one fresh subscription, no busy loop', async () => {
    stubSSE()
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)

    stopTriggers = wireCompanionTriggers()
    expect(FakeSSE.instances.length).toBe(1)
    const dead = lastStream()
    Object.defineProperty(dead, 'readyState', { value: 2, configurable: true })
    dead.onerror?.()

    // The next focus/comeback: revive first, then pull.
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(FakeSSE.instances.length).toBe(2))
    expect(lastStream().url).toBe('/mg/events')

    // A revive is one attempt per comeback, not a retry storm: idling
    // without focus events creates no further instances.
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(FakeSSE.instances.length).toBe(2)
  })

  it('a COMPLETED pull re-arms a closed stream — the sign-in recovery lane (boot opens pre-auth)', async () => {
    stubSSE()
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)

    stopTriggers = wireCompanionTriggers()
    // The boot-time open on a fresh tab is PRE-auth: the api refuses the
    // stream and EventSource closes hard.
    const dead = lastStream()
    Object.defineProperty(dead, 'readyState', { value: 2, configurable: true })
    dead.onerror?.()

    // The post-login pull (App's onSignedIn → pullCompanion, reason
    // 'manual') completes → the stream re-arms with the now-live session.
    await pullCompanion({ reason: 'manual' })
    await vi.waitFor(() => expect(FakeSSE.instances.length).toBe(2))
    expect(lastStream().url).toBe('/mg/events')
    // One attempt per completed pull — not a loop.
    const count = FakeSSE.instances.length
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(FakeSSE.instances.length).toBe(count)
  })

  it('a runtime without EventSource wires interval-only liveness (absence is honest)', () => {
    const { fetchMock } = mgMock()
    vi.stubGlobal('fetch', fetchMock)
    // jsdom has no EventSource and we do NOT stub it in — construction
    // throws, wiring stays alive, nothing throws out.
    expect(() => {
      stopTriggers = wireCompanionTriggers()
    }).not.toThrow()
    stopTriggers?.()
    stopTriggers = null
  })
})
