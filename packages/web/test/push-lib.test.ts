import { afterEach, describe, expect, it, vi } from 'vitest'
import { disablePush } from '../src/lib/push.js'

// Direct tests for the lib (kept out of push-button.test.tsx, which mocks this
// module wholesale for the component tests).

type FakeSub = { endpoint: string; unsubscribe: ReturnType<typeof vi.fn> }

function fakeSub(endpoint = 'https://push.example/abc'): FakeSub {
  return { endpoint, unsubscribe: vi.fn(async () => true) }
}

function stubWorker(sub: FakeSub | null) {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      getRegistration: async () =>
        sub ? { pushManager: { getSubscription: async () => sub } } : null,
    },
  })
}

describe('disablePush', () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker
    vi.unstubAllGlobals()
  })

  it('unsubscribes browser-side, then retires the server copy by endpoint', async () => {
    const sub = fakeSub()
    stubWorker(sub)
    const fetchMock = vi.fn(async () => ({ ok: true }) as Response)
    vi.stubGlobal('fetch', fetchMock)

    await disablePush()

    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/push/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://push.example/abc' }),
    })
  })

  it('no subscription is a no-op (no fetch)', async () => {
    stubWorker(null)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await disablePush()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a failed server ack is swallowed — the sweep prunes the orphan', async () => {
    const sub = fakeSub()
    stubWorker(sub)
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))

    await expect(disablePush()).resolves.toBeUndefined()
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('a failed browser unsubscribe propagates (the device is still subscribed)', async () => {
    const sub = fakeSub()
    sub.unsubscribe.mockRejectedValue(new Error('InvalidStateError'))
    stubWorker(sub)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(disablePush()).rejects.toThrow('InvalidStateError')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
