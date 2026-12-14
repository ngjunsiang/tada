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
 *  Snapshots are always empty: completed history lives in Core as facts
 *  (R1), which the viewer does not render in v1 — past-day done rails come
 *  back empty rather than fabricated. */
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
  // successful /mg load — stale uids not in this answer are gone. Snapshots
  // carry no facts in v1 (see header).
  await localStore.applySyncPull({
    type: 'sync',
    full: true,
    items,
    series,
    snapshots: [],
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

/** Online/visibility/focus triggers for the viewer (the webapp analogue of
 *  the sync engine's wireSyncTriggers): a comeback re-probes the session via
 *  the pull (dead → banner; live → fresh data). No service-worker message
 *  lane — the viewer has no outbox. */
export function wireCompanionTriggers(): () => void {
  const onComeback = () => void pullCompanion()
  window.addEventListener('online', onComeback)
  document.addEventListener('visibilitychange', onComeback)
  window.addEventListener('focus', onComeback)
  return () => {
    window.removeEventListener('online', onComeback)
    document.removeEventListener('visibilitychange', onComeback)
    window.removeEventListener('focus', onComeback)
  }
}
