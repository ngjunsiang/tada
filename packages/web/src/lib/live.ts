import type { QueryClient } from '@tanstack/react-query'
import { getElectronBridge, isElectronRuntime, type AppkitStatus } from './electron-bridge.js'
import { openDetail } from './detail.js'
import { applyAppkitStatus, localStore } from './sync-store.js'
import { pullLatest } from './sync-engine.js'

/**
 * Live store events (§10.68), offline-first (Layer 4): the serve broadcasts a
 * revision line on every write — any device's op, CLI writes riding /reload,
 * sync runs. The page answers each bump with a debounced incremental
 * `sync.pull` (updating the IndexedDB replica) followed by a local-query
 * invalidate, instead of refetching 18 day endpoints. An (re)open also pulls
 * once — covers server restarts (the rev counter resets) and tunnel drops.
 *
 * EventSource retry is native (3s, served header); the sw passes /events
 * through untouched (network-only). Offline: the socket simply fails and
 * retried connects stay cheap — local reads are unaffected.
 *
 * Electron runtime: no SSE, no HTTP. The main process pushes the same three
 * signals over the preload bridge instead: `store-changed` (bump + invalidate
 * — queries re-run against the main-process store over IPC), `drain-status`
 * (fold the drain counters into the sync chip), and `navigate` (a desktop
 * notification click lands on the item detail card).
 */
export function watchStoreEvents(qc: QueryClient, Es?: typeof EventSource): () => void {
  if (isElectronRuntime()) return watchElectronStoreEvents(qc)
  const Source = Es ?? (globalThis as { EventSource?: typeof EventSource }).EventSource
  // no EventSource (old jsdom hosts, exotic browsers) — live sync quietly off
  if (!Source) return () => {}
  let timer: ReturnType<typeof setTimeout> | null = null
  const burst = () => {
    timer ??= setTimeout(() => {
      timer = null
      void pullLatest().then(() => {
        // pullLatest already invalidates the bound client on success; this
        // explicit invalidate covers a failed pull (offline) so views still
        // refetch from the (stale but loaded) replica.
        qc.invalidateQueries()
      })
    }, BURST_MS)
  }
  let firstOpen = true
  const es = new Source('/events')
  es.onopen = () => {
    // the very first open rides the page's initial sync — skip that wave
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

/** A write burst coalesces into one sync.pull wave. */
const BURST_MS = 400

/** Electron lane: main-pushed events instead of SSE (see above). */
function watchElectronStoreEvents(qc: QueryClient): () => void {
  const bridge = getElectronBridge()
  if (!bridge) return () => {}
  let timer: ReturnType<typeof setTimeout> | null = null
  const bump = () => {
    timer ??= setTimeout(() => {
      timer = null
      localStore.bumpVersion()
      qc.invalidateQueries()
    }, BURST_MS)
  }
  const offStore = bridge.app.on('store-changed', bump)
  const offDrain = bridge.app.on('drain-status', (payload) => {
    if (payload && typeof payload === 'object') applyAppkitStatus(payload as AppkitStatus)
  })
  const offNavigate = bridge.app.on('navigate', (payload) => {
    const path = (payload as { path?: unknown } | null)?.path
    if (typeof path !== 'string') return
    // notification clicks carry "/i/<ref>" — land on the item detail card
    const m = /^\/i\/(.+)$/.exec(path)
    if (!m) return
    let ref = m[1]
    try {
      ref = decodeURIComponent(ref)
    } catch {
      /* keep the raw ref */
    }
    openDetail(ref)
  })
  return () => {
    offStore()
    offDrain()
    offNavigate()
    if (timer) clearTimeout(timer)
  }
}
