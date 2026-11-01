import { afterEach, describe, expect, it, vi } from 'vitest'
import { reconcileTray, watchTray } from '../src/lib/tray.js'

// Lib-level tests (component tests mock the module wholesale, like push's).

type FakeNote = { tag: string; close: ReturnType<typeof vi.fn> }

function stubWorker(notes: FakeNote[] | null) {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      getRegistration: async () =>
        notes ? { getNotifications: async () => notes } : null,
    },
  })
}

const json = (body: unknown) => ({ ok: true, json: async () => body }) as unknown as Response

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('reconcileTray', () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker
    vi.unstubAllGlobals()
  })

  it('closes the toasts the server answers stale and keeps the live ones', async () => {
    const stale = { tag: 'series|a|2026-11-01T09:00', close: vi.fn() }
    const live = { tag: 'uid|2026-11-01T09:00', close: vi.fn() }
    const tagless = { tag: '', close: vi.fn() }
    stubWorker([stale, live, tagless])
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/notify/stale')
      expect(JSON.parse(String(init?.body)).tags).toEqual([
        'series|a|2026-11-01T09:00',
        'uid|2026-11-01T09:00',
      ])
      return json({ ok: true, stale: ['series|a|2026-11-01T09:00'] })
    })
    vi.stubGlobal('fetch', fetchMock)

    await reconcileTray()

    expect(stale.close).toHaveBeenCalledTimes(1)
    expect(live.close).not.toHaveBeenCalled()
    expect(tagless.close).not.toHaveBeenCalled()
  })

  it('asks nothing when the tray is empty or there is no registration', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    stubWorker([])
    await reconcileTray()
    stubWorker(null)
    await reconcileTray()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('closes nothing on a non-ok answer or a failed fetch, and stays silent about it', async () => {
    const note = { tag: 'x|2026-11-01T09:00', close: vi.fn() }
    stubWorker([note])

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false }) as Response))
    await reconcileTray()
    expect(note.close).not.toHaveBeenCalled()

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    await expect(reconcileTray()).resolves.toBeUndefined()
    expect(note.close).not.toHaveBeenCalled()
  })
})

describe('watchTray', () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker
    vi.unstubAllGlobals()
  })

  it('reconciles on load and on return to visibility; cleanup detaches', async () => {
    stubWorker([{ tag: 'x|2026-11-01T09:00', close: vi.fn() }])
    const fetchMock = vi.fn(async () => json({ ok: true, stale: [] }))
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })

    const stop = watchTray()
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    stop()
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a hidden→hidden transition does not ask', async () => {
    stubWorker([{ tag: 'x|2026-11-01T09:00', close: vi.fn() }])
    const fetchMock = vi.fn(async () => json({ ok: true, stale: [] }))
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })

    const stop = watchTray()
    await flush()
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1) // load only
    stop()
  })
})
