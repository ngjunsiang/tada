import { afterEach, describe, expect, it, vi } from 'vitest'
import { disablePush, heartbeatPush } from '../src/lib/push.js'

// Direct tests for the lib (kept out of push-button.test.tsx, which mocks this
// module wholesale for the component tests).

type FakeSub = {
  endpoint: string
  unsubscribe: ReturnType<typeof vi.fn>
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } }
}

function fakeSub(endpoint = 'https://push.example/abc'): FakeSub {
  return {
    endpoint,
    unsubscribe: vi.fn(async () => true),
    toJSON: () => ({ endpoint, keys: { p256dh: 'k', auth: 'a' } }),
  }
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

const json = (body: unknown) => ({ ok: true, json: async () => body }) as unknown as Response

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

describe('heartbeatPush', () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker
    vi.unstubAllGlobals()
  })

  const heartbeatCall = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://push.example/abc' }),
  }

  it('checks in by endpoint; a known answer stops there', async () => {
    const sub = fakeSub()
    stubWorker(sub)
    const fetchMock = vi.fn(async () => json({ ok: true, known: true }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(heartbeatPush()).resolves.toBeUndefined()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith('/push/heartbeat', heartbeatCall)
  })

  it('an unknown endpoint re-registers the full subscription (the context is alive)', async () => {
    const sub = fakeSub()
    stubWorker(sub)
    const fetchMock = vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith('/push/heartbeat') ? json({ ok: true, known: false }) : ({ ok: true }) as Response,
    )
    vi.stubGlobal('fetch', fetchMock)

    await heartbeatPush()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenLastCalledWith('/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    })
  })

  it('every failure mode is silent — network death, bad status, bad body', async () => {
    for (const respond of [
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => ({ ok: false, status: 500 }) as unknown as Response,
      () => ({ ok: true, json: () => Promise.reject(new Error('bad json')) }) as unknown as Response,
    ]) {
      const sub = fakeSub()
      stubWorker(sub)
      const fetchMock = vi.fn(respond as () => Promise<Response>)
      vi.stubGlobal('fetch', fetchMock)

      await expect(heartbeatPush()).resolves.toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })

  it('no subscription is a no-op (no fetch)', async () => {
    stubWorker(null)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await heartbeatPush()

    expect(fetchMock).not.toHaveBeenCalled()
  })
})
