/**
 * Slice C2 — the Electron dual-runtime lane. Everything here runs with
 * `window.memogardenAppkit` INSTALLED (the preload bridge, mocked per the
 * pinned contract): reads/writes/TickTick route over IPC with zero HTTP, the
 * live lane is main-pushed events with zero EventSource, push/tray/session/
 * update collapse onto the main process, and the platform panel covers
 * connection, enrollment, drain and the instance-ID mismatch gesture.
 *
 * The 340 existing tests run bridge-less (web/PWA mode) — this file must
 * never leak its bridge (afterEach removes it).
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import {
  DrainedReadOnlyClientError,
  formatDrainedReadOnlyMessage,
  getElectronBridge,
  isElectronRuntime,
  type AppkitStatus,
  type MemogardenAppkitBridge,
} from '../src/lib/electron-bridge.js'
import { api } from '../src/lib/api.js'
import { queryLocal, queueMutation, resetSyncEngine, triggerFlush, wireSyncTriggers } from '../src/lib/sync-engine.js'
import { getSyncState } from '../src/lib/sync-engine.js'
import { watchStoreEvents } from '../src/lib/live.js'
import { enablePush, disablePush, heartbeatPush, pushState } from '../src/lib/push.js'
import { reconcileTray, watchTray } from '../src/lib/tray.js'
import { authSessionDead, setSessionExpiredHandler, watchForAuthDeath } from '../src/lib/session.js'
import { watchForAppUpdates } from '../src/lib/update.js'
import { localStore } from '../src/lib/sync-store.js'
import { outboxAll } from '../src/lib/offline-db.js'
import { setDetailHandler } from '../src/lib/detail.js'
import { setToastHandler } from '../src/lib/toast.js'
import { PlatformPanel, PlatformStatus } from '../src/components/PlatformPanel.js'

/* ------------------------------------------------------------------ *
 * Bridge harness — a faithful `window.memogardenAppkit` double.
 * ------------------------------------------------------------------ */

const DRAIN_SUMMARY = { drained: 3, duplicates: 1, deferred: 0, rejected: 0, batchesSent: 1, replayedBatches: 0 }

function makeStatus(over: Partial<AppkitStatus> = {}): AppkitStatus {
  return {
    slug: 'tada',
    enrolled: true,
    agentId: 'agent-1',
    instanceUrl: 'https://mg.example',
    instanceId: 'inst-123',
    identityMode: 'none',
    pendingCount: 0,
    drainedCount: 7,
    lastDrainAt: '2026-12-14T08:00:00.000Z',
    lastDrainSummary: { ...DRAIN_SUMMARY },
    lastDrainError: null,
    credentialBackend: 'kwallet',
    storeRoot: '/tmp/memogarden/tada',
    ...over,
  }
}

interface Harness {
  current: AppkitStatus
  invoke: Mock
  on: Mock
  handlers: Map<string, Array<(payload: unknown) => void>>
  overrides: Map<string, (payload?: unknown) => unknown>
  appkit: {
    getStatus: Mock
    drainNow: Mock
    enrollStart: Mock
    enrollPoll: Mock
    enrollClaim: Mock
    getConnection: Mock
    setConnection: Mock
    confirmInstanceId: Mock
  }
  emit: (event: string, payload: unknown) => void
}

function defaultInvoke(action: string, payload: unknown): unknown {
  if (action === 'tada.cmd') {
    const body = payload as { op: string }
    return { ok: true, result: { type: 'noop', op: body.op } }
  }
  if (action === 'tada.syncTickTick') {
    return {
      ok: true,
      counts: { pushed: 1, completedNew: 2, completedTransition: 0, deduped: 0, added: 3, updated: 0, removed: 0 },
      warnings: [],
      log: 'ok',
    }
  }
  if (action === 'tada.notifications.status') {
    return { enabled: false, supported: true, activeCount: 0, stateCount: 0, recentEvents: [] }
  }
  if (action === 'tada.notifications.setEnabled') {
    const body = payload as { enabled: boolean }
    return { ok: true, enabled: body.enabled }
  }
  return { ok: true }
}

function installBridge(over: Partial<AppkitStatus> = {}): Harness {
  const handlers = new Map<string, Array<(payload: unknown) => void>>()
  const overrides = new Map<string, (payload?: unknown) => unknown>()
  const h: Harness = {
    current: makeStatus(over),
    invoke: vi.fn(),
    on: vi.fn(),
    handlers,
    overrides,
    appkit: {
      getStatus: vi.fn(),
      drainNow: vi.fn(),
      enrollStart: vi.fn(),
      enrollPoll: vi.fn(),
      enrollClaim: vi.fn(),
      getConnection: vi.fn(),
      setConnection: vi.fn(),
      confirmInstanceId: vi.fn(),
    },
    emit: (event, payload) => {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(payload)
    },
  }
  h.invoke.mockImplementation(async (action: string, payload?: unknown) => {
    const over = h.overrides.get(action)
    if (over) return over(payload)
    return defaultInvoke(action, payload)
  })
  h.on.mockImplementation((event: string, handler: (payload: unknown) => void) => {
    const arr = handlers.get(event) ?? []
    arr.push(handler)
    handlers.set(event, arr)
    return () => {
      handlers.set(event, (handlers.get(event) ?? []).filter((f) => f !== handler))
    }
  })
  // appkit mocks read `h.current` live so tests can flip state mid-flow
  h.appkit.getStatus.mockImplementation(async () => ({ ...h.current }))
  h.appkit.drainNow.mockImplementation(async () => ({ ok: true, summary: { ...DRAIN_SUMMARY }, status: { ...h.current } }))
  h.appkit.enrollStart.mockImplementation(async () => ({
    ok: true,
    id: 'enr-1',
    status: 'pending',
    displayName: 'tada desktop',
    expiresAt: '2026-12-14T09:00:00.000Z',
    claimToken: 'tok-1',
    identityMode: 'none',
  }))
  h.appkit.enrollPoll.mockImplementation(async () => ({ ok: true, id: 'enr-1', status: 'approved', decidedAt: '2026-12-14T08:30:00.000Z' }))
  h.appkit.enrollClaim.mockImplementation(async () => ({
    ok: true,
    agentId: 'agent-9',
    keyId: 'key-1',
    capabilities: ['mg_api'],
    scopeGrants: [],
    status: { ...h.current },
  }))
  h.appkit.getConnection.mockImplementation(async () => ({
    instanceUrl: h.current.instanceUrl,
    instanceId: h.current.instanceId,
    identityMode: h.current.identityMode,
  }))
  h.appkit.setConnection.mockImplementation(async () => ({
    ok: true,
    connection: { instanceUrl: h.current.instanceUrl, instanceId: h.current.instanceId, identityMode: h.current.identityMode },
  }))
  h.appkit.confirmInstanceId.mockImplementation(async () => ({
    ok: true,
    connection: { instanceUrl: h.current.instanceUrl, instanceId: h.current.instanceId, identityMode: h.current.identityMode },
  }))

  const bridge = {
    runtime: 'electron',
    platform: { runtime: 'electron', slug: 'tada', electronVersion: '41.10.7', origin: 'app://tada' },
    appkit: h.appkit,
    app: { invoke: h.invoke, on: h.on },
  } as unknown as MemogardenAppkitBridge
  ;(window as { memogardenAppkit?: unknown }).memogardenAppkit = bridge
  return h
}

function removeBridge(): void {
  delete (window as { memogardenAppkit?: unknown }).memogardenAppkit
}

const flushMicro = () => new Promise((r) => setTimeout(r, 0))

afterEach(() => {
  removeBridge()
  vi.unstubAllGlobals()
  cleanup()
  resetSyncEngine()
  localStore.resetForTests()
  setToastHandler(null)
  setSessionExpiredHandler(null)
  setDetailHandler(null)
})

/* ------------------------------------------------------------------ */

describe('runtime detection', () => {
  it('is true when the preload bridge is present, false when absent', () => {
    expect(isElectronRuntime()).toBe(false)
    expect(getElectronBridge()).toBeNull()
    installBridge()
    expect(isElectronRuntime()).toBe(true)
    expect(getElectronBridge()?.platform.origin).toBe('app://tada')
    removeBridge()
    expect(isElectronRuntime()).toBe(false)
  })
})

describe('sync routing — reads and writes ride tada.cmd over IPC', () => {
  it('queryLocal invokes tada.cmd with zero fetch and returns the result', async () => {
    const h = installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await queryLocal<{ type: string; op: string }>('list', { day: '2026-12-14' })

    expect(result).toEqual({ type: 'noop', op: 'list' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.invoke).toHaveBeenCalledWith('tada.cmd', { op: 'list', args: { day: '2026-12-14' } })
  })

  it('queueMutation invokes tada.cmd with an opId and client-minted uid, and never touches the outbox', async () => {
    const h = installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await queueMutation({ op: 'add', args: { title: 'hello' } })

    expect(outcome.opId).toBeTruthy()
    expect((outcome.result as { op: string }).op).toBe('add')
    const payload = h.invoke.mock.calls[0][1] as { opId: string; args: { uid?: string } }
    expect(payload.opId).toBeTruthy()
    expect(payload.args.uid).toBeTruthy() // mintArgs keeps the optimistic-UI contract
    expect(await outboxAll()).toEqual([]) // the main process is the outbox (§7.2)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a plain ok:false rejection surfaces as a plain error', async () => {
    const h = installBridge()
    h.overrides.set('tada.cmd', () => ({ ok: false, error: 'validation failed', code: 'validation' }))
    await expect(queueMutation({ op: 'done', args: { ref: 'x' } })).rejects.toThrow('validation failed')
  })

  it('drained_record_readonly throws DrainedReadOnlyClientError AND raises the clear toast (§7.2)', async () => {
    const h = installBridge()
    h.overrides.set('tada.cmd', () => ({
      ok: false,
      error: 'record already drained',
      code: 'drained_record_readonly',
      internalUuid: 'iu-1',
      globalUuid: 'gu-1',
    }))
    const toasts: string[] = []
    setToastHandler((m) => toasts.push(m))

    const err = await queueMutation({ op: 'done', args: { ref: 'drained-1' } }).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(DrainedReadOnlyClientError)
    const ro = err as DrainedReadOnlyClientError
    expect(ro.code).toBe('drained_record_readonly')
    expect(ro.internalUuid).toBe('iu-1')
    expect(ro.globalUuid).toBe('gu-1')
    expect(ro.message).toBe(formatDrainedReadOnlyMessage())
    expect(toasts).toContain(formatDrainedReadOnlyMessage())
  })
})

describe('api.syncTickTick — the in-app TickTick lane', () => {
  it('routes via tada.syncTickTick with zero fetch', async () => {
    const h = installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const res = await api.syncTickTick()

    expect(res.counts).toEqual({ pushed: 1, completedNew: 2, completedTransition: 0, deduped: 0, added: 3, updated: 0, removed: 0 })
    expect(res.warnings).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.invoke).toHaveBeenCalledWith('tada.syncTickTick')
  })

  it('an ok:false answer throws an ApiError with the main-process code', async () => {
    const h = installBridge()
    h.overrides.set('tada.syncTickTick', () => ({ ok: false, error: 'ticktick offline', code: 'upstream' }))
    await expect(api.syncTickTick()).rejects.toMatchObject({ message: 'ticktick offline', code: 'upstream' })
  })
})

describe('live events — main-pushed instead of SSE', () => {
  /** Recording EventSource double: if ANY constructor runs, the web lane leaked. */
  class RecordingEventSource {
    static instances: RecordingEventSource[] = []
    constructor() {
      RecordingEventSource.instances.push(this)
    }
  }

  it('subscribes to store-changed / drain-status / navigate with zero EventSource', async () => {
    const h = installBridge()
    ;(globalThis as { EventSource?: unknown }).EventSource = RecordingEventSource
    const qc = new QueryClient()
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined)
    let bumps = 0
    const offBumps = localStore.subscribe(() => {
      bumps++
    })
    const seenRefs: string[] = []
    setDetailHandler((uid) => seenRefs.push(uid))

    const stop = watchStoreEvents(qc)

    expect(h.on).toHaveBeenCalledWith('store-changed', expect.any(Function))
    expect(h.on).toHaveBeenCalledWith('drain-status', expect.any(Function))
    expect(h.on).toHaveBeenCalledWith('navigate', expect.any(Function))
    expect(RecordingEventSource.instances).toHaveLength(0)

    h.emit('store-changed', { rev: 2, source: 'cmd' })
    h.emit('drain-status', makeStatus({ pendingCount: 4 }))
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1))
    expect(bumps).toBeGreaterThanOrEqual(1)
    expect(getSyncState().syncStatus).toBe('pending')

    h.emit('navigate', { path: '/i/abc%20123' })
    await vi.waitFor(() => expect(seenRefs).toEqual(['abc 123']))

    stop()
    offBumps()
    delete (globalThis as { EventSource?: unknown }).EventSource
  })

  it('drain-status folds an unenrolled store into the local-only chip and an error into the error chip', async () => {
    const h = installBridge({ enrolled: false, agentId: null, pendingCount: 2 })
    const qc = new QueryClient()
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined)
    const stop = watchStoreEvents(qc)

    h.emit('drain-status', h.current)
    await vi.waitFor(() => expect(getSyncState().syncStatus).toBe('offline'))

    h.emit('drain-status', makeStatus({ lastDrainError: { code: 'drain_failed', message: 'boom' } }))
    await vi.waitFor(() => expect(getSyncState().syncStatus).toBe('error'))
    expect(getSyncState().syncError).toBe('boom')

    stop()
  })
})

describe('triggerFlush — the manual drain gesture', () => {
  it('delegates to appkit.drainNow when pending, folding the fresh status into the chip', async () => {
    const h = installBridge({ pendingCount: 2 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    h.appkit.drainNow.mockImplementationOnce(async () => {
      h.current = { ...h.current, pendingCount: 0, drainedCount: h.current.drainedCount + 2 }
      return { ok: true as const, summary: { ...DRAIN_SUMMARY }, status: { ...h.current } }
    })

    const outcome = await triggerFlush()

    expect(outcome).toMatchObject({ flushed: DRAIN_SUMMARY.drained, remaining: 0, authExpired: false })
    expect(h.appkit.drainNow).toHaveBeenCalledTimes(1)
    expect(getSyncState().syncStatus).toBe('idle')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('an unenrolled store no-ops cleanly into the local-only chip (no drain, no HTTP)', async () => {
    const h = installBridge({ enrolled: false, agentId: null, pendingCount: 1 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await triggerFlush()

    expect(outcome).toMatchObject({ flushed: 0, remaining: 1 })
    expect(h.appkit.drainNow).not.toHaveBeenCalled()
    expect(getSyncState().syncStatus).toBe('offline')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ensureReady marks the store ready without any IndexedDB hydration', async () => {
    installBridge()
    await localStore.ensureReady()
    expect(localStore.ready).toBe(true)
  })

  it('wireSyncTriggers nudges the drain on window focus without any SW or HTTP lane', async () => {
    const h = installBridge({ pendingCount: 1 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    h.appkit.drainNow.mockImplementation(async () => {
      h.current = { ...h.current, pendingCount: 0 }
      return { ok: true as const, summary: { ...DRAIN_SUMMARY }, status: { ...h.current } }
    })

    const stop = wireSyncTriggers()
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(h.appkit.drainNow).toHaveBeenCalledTimes(1))
    expect(fetchMock).not.toHaveBeenCalled()
    stop()
    window.dispatchEvent(new Event('focus'))
    await flushMicro()
    expect(h.appkit.drainNow).toHaveBeenCalledTimes(1) // detached
  })
})

describe('push — native notifications instead of VAPID web-push', () => {
  it('pushState reads tada.notifications.status with zero fetch', async () => {
    const h = installBridge()
    h.overrides.set('tada.notifications.status', () => ({ enabled: true, supported: true, activeCount: 1, stateCount: 1, recentEvents: [] }))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(pushState()).resolves.toBe('on')
    expect(h.invoke).toHaveBeenCalledWith('tada.notifications.status')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('enablePush calls setEnabled(true); disablePush setEnabled(false); heartbeat is a no-op', async () => {
    const h = installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(enablePush()).resolves.toBeUndefined()
    expect(h.invoke).toHaveBeenCalledWith('tada.notifications.setEnabled', { enabled: true })

    await expect(disablePush()).resolves.toBeUndefined()
    expect(h.invoke).toHaveBeenCalledWith('tada.notifications.setEnabled', { enabled: false })

    await expect(heartbeatPush()).resolves.toBeUndefined()
    expect(h.invoke).toHaveBeenCalledTimes(2) // enable + disable only
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('an unsupported backend reads as unsupported; a failed enable throws the main-process message', async () => {
    const h = installBridge()
    h.overrides.set('tada.notifications.status', () => ({ enabled: false, supported: false, activeCount: 0, stateCount: 0, recentEvents: [] }))
    await expect(pushState()).resolves.toBe('unsupported')

    h.overrides.set('tada.notifications.setEnabled', () => ({ ok: false, error: { code: 'no_daemon', message: 'no notification daemon' } }))
    await expect(enablePush()).rejects.toThrow('no notification daemon')
  })
})

describe('tray / session / update — clean no-ops, zero HTTP', () => {
  it('reconcileTray and watchTray never fetch /notify/stale', async () => {
    installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })

    await reconcileTray()
    const stop = watchTray()
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicro()
    stop()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('authSessionDead is always false and watchForAuthDeath never probes /health', async () => {
    installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const expired = vi.fn()
    setSessionExpiredHandler(expired)

    await expect(authSessionDead()).resolves.toBe(false)
    watchForAuthDeath(new TypeError('Failed to fetch'))
    await flushMicro()

    expect(expired).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('watchForAppUpdates never fetches the served shell', async () => {
    installBridge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })

    const stop = watchForAppUpdates()
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    await flushMicro()
    stop()

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('PlatformStatus pill', () => {
  it('renders the compact trigger with the current sync word', async () => {
    installBridge({ pendingCount: 3 })
    localStore.setPendingCount(3)
    render(createElement(PlatformStatus, { onOpen: () => {} }))
    const pill = await screen.findByTestId('platform-status-trigger')
    expect(pill.textContent).toContain('mg ·')
    expect(pill.textContent).toContain('3 pending')
  })
})

describe('PlatformPanel — connection, enrollment, drain, mismatch', () => {
  it('renders runtime info, the connection URL, and the drain counters', async () => {
    installBridge({ pendingCount: 4, drainedCount: 12 })
    render(createElement(PlatformPanel, { onClose: () => {} }))

    await screen.findByTestId('platform-panel')
    // The panel shell paints immediately, but the appkit status (keyring,
    // URL, counters, agent chip) rides the async getStatus round-trip —
    // settle the render before asserting the status-backed text, or the
    // assertions race the paint (the PlatformPanel flake).
    await vi.waitFor(() => {
      const panel = screen.getByTestId('platform-panel')
      expect(panel.textContent).toContain('Electron 41.10.7')
      expect(panel.textContent).toContain('app://tada')
      expect(panel.textContent).toContain('kwallet')
      expect((screen.getByTestId('platform-url-input') as HTMLInputElement).value).toBe('https://mg.example')
      expect(screen.getByTestId('platform-pending-count').textContent).toBe('4')
      expect(screen.getByTestId('platform-drained-count').textContent).toBe('12')
      expect(screen.getByTestId('platform-agent-id').textContent).toBe('agent-1')
    })
    // panel closes via its own button
    fireEvent.click(screen.getByLabelText('close platform panel'))
  })

  it('drain now calls drainNow and shows the refreshed counts', async () => {
    const h = installBridge({ pendingCount: 4 })
    h.appkit.drainNow.mockImplementationOnce(async () => {
      h.current = { ...h.current, pendingCount: 0, drainedCount: h.current.drainedCount + 4 }
      return { ok: true as const, summary: { ...DRAIN_SUMMARY }, status: { ...h.current } }
    })
    render(createElement(PlatformPanel, { onClose: () => {} }))
    await screen.findByTestId('platform-panel')

    fireEvent.click(screen.getByTestId('platform-drain-now'))

    await vi.waitFor(() => expect(h.appkit.drainNow).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(screen.getByTestId('platform-pending-count').textContent).toBe('0'))
    expect(screen.getByTestId('platform-drained-count').textContent).toBe('11')
  })

  it('enrollment flow: start shows the pending id, check/claim claims it and flips the badge', async () => {
    const h = installBridge({ enrolled: false, agentId: null, instanceId: null })
    render(createElement(PlatformPanel, { onClose: () => {} }))
    await screen.findByTestId('platform-panel')
    expect(screen.queryByTestId('platform-agent-id')).toBeNull()

    fireEvent.click(screen.getByTestId('platform-enroll-start'))
    await vi.waitFor(() => expect(h.appkit.enrollStart).toHaveBeenCalledWith({ instanceUrl: 'https://mg.example' }))
    await screen.findByText("enr-1") // the <code> enrollment id

    h.appkit.enrollClaim.mockImplementationOnce(async () => {
      h.current = { ...h.current, enrolled: true, agentId: 'agent-9', instanceId: 'inst-123' }
      return { ok: true as const, agentId: 'agent-9', keyId: 'key-1', capabilities: ['mg_api'], scopeGrants: [], status: { ...h.current } }
    })
    fireEvent.click(screen.getByTestId('platform-enroll-claim'))

    await vi.waitFor(() => expect(h.appkit.enrollPoll).toHaveBeenCalledWith('enr-1'))
    await vi.waitFor(() => expect(h.appkit.enrollClaim).toHaveBeenCalledWith('enr-1', 'tok-1'))
    await vi.waitFor(() => expect(screen.getByTestId('platform-agent-id').textContent).toBe('agent-9'))
  })

  it('a pending enrollment reports back instead of claiming early', async () => {
    const h = installBridge({ enrolled: false, agentId: null })
    h.appkit.enrollPoll.mockImplementation(async () => ({ ok: true, id: 'enr-1', status: 'pending' }))
    const toasts: string[] = []
    setToastHandler((m) => toasts.push(m))
    render(createElement(PlatformPanel, { onClose: () => {} }))
    await screen.findByTestId('platform-panel')

    fireEvent.click(screen.getByTestId('platform-enroll-start'))
    await screen.findByText("enr-1") // the <code> enrollment id
    fireEvent.click(screen.getByTestId('platform-enroll-claim'))

    await vi.waitFor(() => expect(h.appkit.enrollPoll).toHaveBeenCalledWith('enr-1'))
    await vi.waitFor(() => expect(toasts.some((t) => /awaiting approval/i.test(t))).toBe(true))
    expect(h.appkit.enrollClaim).not.toHaveBeenCalled()
  })

  it('instance_id_mismatch surfaces the confirm gesture; confirming re-pins to the observed id (§8.1)', async () => {
    const h = installBridge({ pendingCount: 2 })
    h.appkit.drainNow.mockImplementationOnce(async () => ({
      ok: false as const,
      error: {
        code: 'instance_id_mismatch',
        message: 'store pinned to inst-123 but the instance reports inst-999',
        expectedInstanceId: 'inst-123',
        actualInstanceId: 'inst-999',
        url: 'https://mg.example',
      },
    }))
    render(createElement(PlatformPanel, { onClose: () => {} }))
    await screen.findByTestId('platform-panel')
    expect(screen.queryByTestId('platform-confirm-instance-id')).toBeNull()

    fireEvent.click(screen.getByTestId('platform-drain-now'))
    const confirm = await screen.findByTestId('platform-confirm-instance-id')
    expect(screen.getByTestId('platform-panel').textContent).toContain('instance ID mismatch')

    fireEvent.click(confirm)
    await vi.waitFor(() => expect(h.appkit.confirmInstanceId).toHaveBeenCalledWith('https://mg.example', 'inst-999'))
    await vi.waitFor(() => expect(screen.queryByTestId('platform-confirm-instance-id')).toBeNull())
  })

  it('the notifications toggle maps onto tada.notifications.setEnabled', async () => {
    const h = installBridge()
    h.overrides.set('tada.notifications.status', () => ({ enabled: true, supported: true, activeCount: 2, stateCount: 2, recentEvents: [] }))
    render(createElement(PlatformPanel, { onClose: () => {} }))

    const toggle = (await screen.findByTestId('platform-notify-toggle')) as HTMLInputElement
    await vi.waitFor(() => expect(toggle.checked).toBe(true))

    fireEvent.click(toggle)
    await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledWith('tada.notifications.setEnabled', { enabled: false }))
    await vi.waitFor(() => expect(toggle.checked).toBe(false))
  })
})
