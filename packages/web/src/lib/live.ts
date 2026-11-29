import type { QueryClient } from '@tanstack/react-query'

/** Live store events (§10.68): the serve broadcasts a revision line on every
 *  write — any device's op, CLI writes riding /reload, sync runs. The page
 *  answers each bump with a debounced invalidate-all refetch; a burst (a sync
 *  run, a batch of ops) coalesces into one wave. An (re)open also invalidates
 *  once — covers server restarts (the rev counter resets) and tunnel drops
 *  where events could have been missed. Returns the close function.
 *
 *  EventSource retry is native (3s, served header); the sw passes /events
 *  through untouched (network-only), so nothing here is cached. */
export function watchStoreEvents(qc: QueryClient, Es?: typeof EventSource): () => void {
  const Source = Es ?? (globalThis as { EventSource?: typeof EventSource }).EventSource
  // no EventSource (old jsdom hosts, exotic browsers) — live sync quietly off
  if (!Source) return () => {}
  let timer: ReturnType<typeof setTimeout> | null = null
  const burst = () => {
    timer ??= setTimeout(() => {
      timer = null
      void qc.invalidateQueries()
    }, BURST_MS)
  }
  let firstOpen = true
  const es = new Source('/events')
  es.onopen = () => {
    // the very first open rides the page's initial fetches — skip that wave
    if (firstOpen) {
      firstOpen = false
      return
    }
    burst()
  }
  es.onmessage = burst
  return () => {
    es.close()
    if (timer) clearTimeout(timer)
  }
}

/** A write burst coalesces into one refetch wave. */
const BURST_MS = 400
