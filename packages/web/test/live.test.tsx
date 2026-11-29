import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { watchStoreEvents } from '../src/lib/live.js'

/** jsdom has no EventSource — a recording fake doubles as the wiring pin. */
class FakeEventSource {
  static instances: FakeEventSource[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  closed = false
  constructor(url: string) {
    this.url = url
    FakeEventSource.instances.push(this)
  }
  close() {
    this.closed = true
  }
}

afterEach(() => {
  vi.useRealTimers()
  FakeEventSource.instances = []
})

describe('watchStoreEvents — the SSE live-sync client (§10.68)', () => {
  it('opens /events, debounces a burst into one invalidate wave, closes on stop', async () => {
    vi.useFakeTimers()
    const qc = new QueryClient()
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined)
    const stop = watchStoreEvents(qc, FakeEventSource as unknown as typeof EventSource)
    const es = FakeEventSource.instances.at(-1)!
    expect(es.url).toBe('/events')

    // the first open rides the page's initial fetches — skipped
    es.onopen!()
    expect(invalidate).not.toHaveBeenCalled()

    // a burst coalesces: three events inside the window → ONE wave
    es.onmessage!()
    es.onmessage!()
    es.onmessage!()
    expect(invalidate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(400)
    expect(invalidate).toHaveBeenCalledTimes(1)

    // a later event starts a fresh window
    es.onmessage!()
    vi.advanceTimersByTime(400)
    expect(invalidate).toHaveBeenCalledTimes(2)

    stop()
    expect(es.closed).toBe(true)
  })

  it('a REopen (reconnect) invalidates once — covers restarts and tunnel drops', async () => {
    vi.useFakeTimers()
    const qc = new QueryClient()
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined)
    const stop = watchStoreEvents(qc, FakeEventSource as unknown as typeof EventSource)
    const es = FakeEventSource.instances.at(-1)!
    es.onopen!() // first — skipped
    es.onopen!() // a reconnect
    vi.advanceTimersByTime(400)
    expect(invalidate).toHaveBeenCalledTimes(1)
    stop()
  })
})
