/** The companion webapp's pull orchestration (slice 5.1b decision 17): one
 *  /mg inventory load — Task + Recurrence entities over the BFF cookie —
 *  translated by mg.ts and applied to the SAME local replica the PWA sync
 *  engine maintains (sync-store.ts). The replica's IndexedDB persistence is
 *  the offline read cache (§5.3 posture: IndexedDB read cache, no
 *  filesystem): a full pull REPLACES it, so it always holds exactly the
 *  last successful /mg load, and offline boots hydrate from it. No writes,
 *  no outbox, no /cmd, no SSE — the viewer degrades to the cached render
 *  plus a non-blocking banner when the platform is unreachable or the
 *  session is dead (re-auth on reconnect, spec §11.2).
 *
 *  Snapshots are never authored here: completed history lives in Core as
 *  facts (R1), which the viewer does not render in v1 — its own pull carries
 *  no snapshot rows, and pre-flip past-day done rails come back empty rather
 *  than fabricated. What the pull DOES carry is whatever snapshot days the
 *  write lane already projected (see loadOnce below): a viewer pull must
 *  never erase the lane's pulled rails. */
import type { Item } from '@tada/core'
import { defaultZone } from '@tada/core'
import { isWebappMode } from './base.js'
import { entityToItem, entityToTemplate, mgQueryAll, MgAuthError } from './mg.js'
import { authSessionDead } from './session.js'
import { invalidateReadQueries } from './sync-engine.js'
import { localStore } from './sync-store.js'
import { webappPull } from './session-lane.js'

let pullInFlight: Promise<void> | null = null

/** How many Core rows were dropped by the adapter's identity gate (skipped,
 *  never invented) — surfaced in tests and diagnostics. */
export interface CompanionLoad {
  items: Item[]
  series: Item[]
  skipped: number
}

/** One full /mg load, applied to the replica as an atomic full replace. */
async function loadOnce(): Promise<CompanionLoad> {
  const [taskRows, recurrenceRows] = await Promise.all([mgQueryAll('Task'), mgQueryAll('Recurrence')])
  const items: Item[] = []
  let skipped = 0
  for (const row of taskRows) {
    const item = entityToItem(row)
    if (item) items.push(item)
    else skipped += 1
  }
  const series: Item[] = []
  for (const row of recurrenceRows) {
    const template = entityToTemplate(row)
    if (template) series.push(template)
    else skipped += 1
  }
  // Full replace: the replica (memory + IndexedDB) is the cache of the last
  // successful /mg load — stale uids not in this answer are gone. The viewer
  // never projects facts (R1: no view rebuilds), so it carries no snapshot
  // rows of its own — but a full replace with `snapshots: []` would also
  // DESTROY the done rails the write lane's session pull projected from Core
  // facts: post-flip, this viewer pull runs whenever the flip probe fails at
  // cold boot (a phone tab frozen mid-fetch aborts the probe → the previous
  // verdict is `false`), and that wipe made the pulled rails unbootable while
  // items kept refreshing (AFLOAT 67, past days empty — the 2026-12-16
  // companion cutover defect). Carry the existing snapshot days through the
  // replace instead: the viewer still authors none, and pre-flip
  // memory.snapshots is empty so the payload is exactly what it always was.
  await localStore.applySyncPull({
    type: 'sync',
    full: true,
    items,
    series,
    snapshots: [...localStore.memory.snapshots.values()],
    deletedItems: [],
    deletedSeries: [],
    syncCursor: 0,
    dbEpoch: 'companion',
    hasMore: false,
    nextCursor: null,
    zone: defaultZone(),
  })
  return { items, series, skipped }
}

/** The webapp's pull trigger (the sync-engine's `pullLatest` for the webapp
 *  runtime): single-flight, offline-aware, and fold-everything-into-status —
 *  failures never blank loaded views, they only drive the status chip and
 *  the auth/offline banners.
 *
 *  Slice 5.1c C4: the flip flag is re-probed first (boot + every comeback);
 *  when the instance advertises the write lane the pull IS the lane's
 *  flush+refresh (session-lane.ts webappPull), otherwise the 5.1b viewer
 *  pull below runs unchanged. */
export async function pullCompanion(): Promise<void> {
  if (!isWebappMode()) return // never in the PWA/Electron builds
  await localStore.ensureReady()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    localStore.setSyncStatus('offline')
    return
  }
  pullInFlight ??= (async () => {
    try {
      // webappPull returns the LANE DECISION ('lane' | 'viewer') — only a
      // 'lane' verdict replaces the pull (the lane flushed + refreshed
      // itself); 'viewer' must FALL THROUGH to the 5.1b pull below. (C5
      // fix: a bare truthiness check treated the 'viewer' STRING as true
      // and skipped the viewer pull entirely — a fresh-profile companion
      // never fetched, never saw the 401, and never raised the login
      // banner. Caught by E2E S16, pinned by the write-lane routing test.)
      if ((await webappPull()) === 'lane') return
      localStore.setSyncStatus('syncing')
      await loadOnce()
      localStore.setSyncError(null)
      localStore.setSyncStatus('idle')
      invalidateReadQueries()
    } catch (err) {
      if (err instanceof MgAuthError) {
        // mgQueryAll already raised the LoginPanel banner via the 401 lane
        localStore.setSyncStatus('auth-expired')
        localStore.setSyncError(null)
        return
      }
      // a failed load must never blank cached views — classify like the PWA
      // pull does: dead session (probe) → auth-expired; else offline/error
      if (await authSessionDead()) {
        localStore.setSyncStatus('auth-expired')
        localStore.setSyncError(null)
      } else {
        localStore.setSyncStatus(navigator.onLine === false ? 'offline' : 'error')
        localStore.setSyncError(err instanceof Error ? err.message : 'load failed')
      }
    } finally {
      pullInFlight = null
    }
  })()
  return pullInFlight
}

/** The companion's pull interval (P3): an idle-but-visible tab converges
 *  without any user interaction — the desktop's dead air between
 *  operator-driven focus events is what kept it stale all evening. Cheap by
 *  construction: pullCompanion is single-flight, and the lane path's
 *  probe-before-walk makes an unchanged tick three one-row queries (the
 *  viewer path's fallback pull is a 2-page entity walk). Browsers throttle
 *  hidden-tab timers to ≥1/min anyway; single-flight absorbs the overlap. */
const COMPANION_PULL_INTERVAL_MS = 60_000

/** Online/visibility/focus triggers for the viewer (the webapp analogue of
 *  the sync engine's wireSyncTriggers): a comeback re-probes the session via
 *  the pull (dead → banner; live → fresh data). No service-worker message
 *  lane — the viewer has no outbox. P3 adds the 60 s interval timer. */
export function wireCompanionTriggers(): () => void {
  const onComeback = () => void pullCompanion()
  window.addEventListener('online', onComeback)
  document.addEventListener('visibilitychange', onComeback)
  window.addEventListener('focus', onComeback)
  const timer = setInterval(() => void pullCompanion(), COMPANION_PULL_INTERVAL_MS)
  return () => {
    clearInterval(timer)
    window.removeEventListener('online', onComeback)
    document.removeEventListener('visibilitychange', onComeback)
    window.removeEventListener('focus', onComeback)
  }
}
