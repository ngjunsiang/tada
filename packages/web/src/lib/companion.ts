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
import { SessionEventStream } from '@memogarden/appkit/session'
import { isWebappMode } from './base.js'
import { entityToItem, entityToTemplate, mgQueryAll, MgAuthError } from './mg.js'
import { authSessionDead } from './session.js'
import { invalidateReadQueries } from './sync-engine.js'
import { localStore } from './sync-store.js'
import { flushSessionLane, webappPull } from './session-lane.js'

let pullInFlight: Promise<void> | null = null

// The P6 push stream (one per tab; wireCompanionTriggers owns its
// lifecycle — construction, close on teardown). Module-level so a
// COMPLETED pull can re-arm it: the stream is opened at boot, which on
// a fresh tab is PRE-auth (401 → EventSource closes hard), and the
// auth-recovery moments (sign-in, re-focus after re-auth, api redeploy)
// are exactly the pulls — one revive attempt per completed pull, never a
// busy loop. `revive()` is a no-op while the stream is live.
let pushStream: SessionEventStream | null = null

function revivePushStreamAfterPull(): void {
  pushStream?.revive()
}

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

/** What triggered a pull. The reason matters for ONE thing only (UX-P8
 *  slice B): the unsupervised 60 s interval tick is GATED by sane defaults
 *  (SaveData / slow connection / low battery — see intervalPullGateSkips),
 *  while every explicit user action (manual/sign-in), a boot, a focus
 *  comeback, a platform-granted background-sync window, or a server push
 *  pulls ungated — those are worth spending the walk on by construction
 *  ('push' is P6: the /mg/events SSE notification lane; the SERVER said
 *  something changed, so the pull is the point). */
export type PullReason =
  | 'boot'
  | 'focus'
  | 'interval'
  | 'background-sync'
  | 'sign-in'
  | 'manual'
  | 'push'

/**
 * Sane-default gates for the 'interval' reason ONLY. Absent APIs never gate
 * (absence is honest — a browser that does not expose connection/battery
 * information gets the same always-pull tick as before):
 * - `navigator.connection.saveData === true` (Data Saver on),
 * - `navigator.connection.effectiveType` '2g' / 'slow-2g',
 * - battery API available and `level < 0.2 && !charging`.
 * A gated tick skips the ENTIRE pull (probe included) and is silent — a
 * later tick under better conditions catches up through the same probe
 * gate, so nothing is lost by waiting.
 */
async function intervalPullGateSkips(): Promise<boolean> {
  const nav = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string }
    getBattery?: () => Promise<{ level: number; charging: boolean }>
  }
  if (nav.connection?.saveData === true) return true
  if (nav.connection?.effectiveType === '2g' || nav.connection?.effectiveType === 'slow-2g') return true
  if (typeof nav.getBattery === 'function') {
    try {
      const battery = await nav.getBattery()
      if (battery.level < 0.2 && !battery.charging) return true
    } catch {
      /* refused battery info → no gate */
    }
  }
  return false
}

/** The webapp's pull trigger (the sync-engine's `pullLatest` for the webapp
 *  runtime): single-flight, offline-aware, and fold-everything-into-status —
 *  failures never blank loaded views, they only drive the status chip and
 *  the auth/offline banners.
 *
 *  Slice 5.1c C4: the flip flag is re-probed first (boot + every comeback);
 *  when the instance advertises the write lane the pull IS the lane's
 *  flush+refresh (session-lane.ts webappPull), otherwise the 5.1b viewer
 *  pull below runs unchanged.
 *
 *  UX-P8 slice B: `reason` gates ONLY the 'interval' tick (see
 *  {@link intervalPullGateSkips} for the asymmetry rationale). Existing bare
 *  callers keep their exact behavior (default reason 'manual', ungated). */
export async function pullCompanion(opts: { reason?: PullReason } = {}): Promise<void> {
  if (!isWebappMode()) return // never in the PWA/Electron builds
  await localStore.ensureReady()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    localStore.setSyncStatus('offline')
    return
  }
  // The gate rides AFTER the offline check (offline already short-circuits)
  // and BEFORE single-flight: a gated tick is not a pull at all — it must
  // not join (or start) one, and it sets no status (silent skip).
  if ((opts.reason ?? 'manual') === 'interval' && (await intervalPullGateSkips())) return
  pullInFlight ??= (async () => {
    try {
      // webappPull returns the LANE DECISION ('lane' | 'viewer') — only a
      // 'lane' verdict replaces the pull (the lane flushed + refreshed
      // itself); 'viewer' must FALL THROUGH to the 5.1b pull below. (C5
      // fix: a bare truthiness check treated the 'viewer' STRING as true
      // and skipped the viewer pull entirely — a fresh-profile companion
      // never fetched, never saw the 401, and never raised the login
      // banner. Caught by E2E S16, pinned by the write-lane routing test.)
      if ((await webappPull()) === 'lane') {
        revivePushStreamAfterPull()
        return
      }
      localStore.setSyncStatus('syncing')
      await loadOnce()
      localStore.setSyncError(null)
      localStore.setSyncStatus('idle')
      invalidateReadQueries()
      revivePushStreamAfterPull()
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
 *  hidden-tab timers to ≥1/min anyway; single-flight absorbs the overlap.
 *  UX-P8 slice B: the tick is the one GATED pull — SaveData / 2g / low
 *  battery ticks skip silently (intervalPullGateSkips); a later good tick
 *  catches up. */
const COMPANION_PULL_INTERVAL_MS = 60_000

/** Periodic background sync request (UX-P8 slice B): the browser picks the
 *  actual cadence at or above this floor — 12 h for a once-a-day-level
 *  catch-up pull; the 60 s in-tab interval stays the fine-grained lane. */
const PERIODIC_SYNC_MIN_INTERVAL_MS = 12 * 60 * 60 * 1000

/** F2 (tada#3): the push lane's trailing-debounce window (see
 *  {@link wireCompanionTriggers} for the mechanism and the storm math —
 *  ~100-160 server writes/day with bursts each used to cost a full pull
 *  cycle). Within ~4× the pull-cycle floor, generous enough that a phone's
 *  real pull (flush + probes + any walk) stays inside one window's
 *  amortized cost. */
const COMPANION_PUSH_PULL_DEBOUNCE_MS = 3_000

/** Best-effort background-sync registration (attempt, never throw — an
 *  absent API, a denied permission, or no active worker are all silent
 *  skips; absence is honest):
 * - periodic 'tada-pull' only for the INSTALLED-PWA context (standalone
 *   display) where Chromium exposes `registration.periodicSync` and grants
 *   wakes at its own cadence ≥ the requested minInterval;
 * - one-off 'tada-flush' wherever the Background Synchronization API
 *   exists — the browser grants a flush window when connectivity returns,
 *   even with no focused tab. */
async function registerBackgroundSync(): Promise<void> {
  try {
    if (!('serviceWorker' in navigator)) return
    const registration = await navigator.serviceWorker.ready
    const periodic = (registration as ServiceWorkerRegistration & { periodicSync?: { register: (tag: string, opts: { minInterval: number }) => Promise<void> } }).periodicSync
    const installed =
      typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches
    if (periodic && installed) {
      try {
        await periodic.register('tada-pull', { minInterval: PERIODIC_SYNC_MIN_INTERVAL_MS })
      } catch {
        /* permission not granted / unsupported → silent skip */
      }
    }
    const sync = (registration as ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }).sync
    if (sync) {
      try {
        await sync.register('tada-flush')
      } catch {
        /* unsupported for this origin/worker → silent skip */
      }
    }
  } catch {
    /* no SW control / registration gone → silent skip */
  }
}

/** Online/visibility/focus triggers for the viewer (the webapp analogue of
 *  the sync engine's wireSyncTriggers): a comeback re-probes the session via
 *  the pull (dead → banner; live → fresh data). P3 added the 60 s interval
 *  timer; UX-P8 slice B adds (a) the service-worker message lane — the sw.js
 *  background-sync wake lanes postMessage `{ tada: 'pull' | 'flush' }` and
 *  the page routes them through its own session lane (the worker itself
 *  holds no credentials and no IDB), and (b) the one-shot background-sync
 *  registration attempt. Unknown payloads are ignored; the handlers never
 *  throw into the SW event.
 *
 *  P6 entity-change push: the /mg/events SSE stream is the URGENCY lane —
 *  entity_changed / fact_changed notifications (the api names what moved:
 *  table, uuid, feed seq; never row data) trigger pulls with reason 'push'
 *  (ungated — the server said something changed). F2 (tada#3): the pulls
 *  are DEBOUNCED — the server's fan-out is global (every Core+Soil write
 *  from every app reaches the phone, the phone's own echoes included), so
 *  the old per-event pull ran a full health+flush+probes+walk cycle per
 *  notification with single-flight-only coalescing (an event arriving
 *  AFTER a pull completed started a new one — a burst longer than one
 *  pull's duration became back-to-back main-thread cycles). The FIRST
 *  event arms ONE trailing pull ~3 s out; events arriving during the
 *  window are absorbed by the armed timer, NOT a reset — a storm can never
 *  starve convergence (worst-case staleness is the window), and pulls
 *  start at most ~one window apart. The event carries no data, so the
 *  pull re-reads through the app's OWN scoped delta pull — scope
 *  visibility is never bypassed. Manual / focus / background-sync pulls
 *  and the gated 60 s interval keep their exact immediate behavior. The
 *  60 s interval stays the liveness fallback (missed events, suspended
 *  tabs, gated conditions); EventSource's native retry covers transport
 *  blips, and a stream the api CLOSED (refused auth — notably the
 *  boot-time open on a fresh tab is PRE-auth — or a redeploy) revives on
 *  the next comeback focus AND on the next COMPLETED pull (one revive
 *  attempt each, never a busy loop — the debounced pulls ride
 *  pullCompanion, so the re-arm keeps working). A runtime without
 *  EventSource (and a failed construction) is a silent skip — absence is
 *  honest, the interval owns liveness as before. */
export function wireCompanionTriggers(): () => void {
  // F2 (tada#3): the push lane's trailing debounce (see the doc above).
  let disposed = false
  let pushPullTimer: ReturnType<typeof setTimeout> | null = null
  const schedulePushPull = (): void => {
    if (disposed || pushPullTimer !== null) return // torn down / window's pull already armed
    pushPullTimer = setTimeout(() => {
      pushPullTimer = null
      void pullCompanion({ reason: 'push' }).catch(() => {})
    }, COMPANION_PUSH_PULL_DEBOUNCE_MS)
  }
  try {
    pushStream = new SessionEventStream({
      path: '/mg/events',
      onChange: schedulePushPull,
    })
  } catch {
    pushStream = null // no EventSource here — interval-only liveness
  }
  const onComeback = () => {
    pushStream?.revive()
    void pullCompanion({ reason: 'focus' })
  }
  window.addEventListener('online', onComeback)
  document.addEventListener('visibilitychange', onComeback)
  window.addEventListener('focus', onComeback)
  const timer = setInterval(() => void pullCompanion({ reason: 'interval' }), COMPANION_PULL_INTERVAL_MS)
  const onSwMessage = (event: MessageEvent) => {
    const payload = event.data as { tada?: unknown } | null | undefined
    if (!payload || typeof payload !== 'object') return
    try {
      if (payload['tada'] === 'pull') {
        void pullCompanion({ reason: 'background-sync' }).catch(() => {})
      } else if (payload['tada'] === 'flush') {
        void flushSessionLane().catch(() => {})
      }
      // anything else (unknown tags/shapes) is ignored
    } catch {
      /* never throw into the service-worker event */
    }
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', onSwMessage)
  }
  void registerBackgroundSync()
  return () => {
    disposed = true
    clearInterval(timer)
    if (pushPullTimer !== null) {
      clearTimeout(pushPullTimer)
      pushPullTimer = null
    }
    pushStream?.close()
    pushStream = null
    window.removeEventListener('online', onComeback)
    document.removeEventListener('visibilitychange', onComeback)
    window.removeEventListener('focus', onComeback)
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('message', onSwMessage)
    }
  }
}
