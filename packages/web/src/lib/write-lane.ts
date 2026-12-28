/**
 * The webapp write lane's flip flag (slice 5.1c C4; client-platform spec
 * §7.2 "The Core-era flip", rulings 2026-12-14). The platform advertises a
 * flipped app in `GET /-/health` as `apps: {<slug>: {write_lane: true}}`
 * — additive, flipped apps only. The write lane activates ONLY when
 * advertised: absent flag = the 5.1b read-only viewer posture, bit for
 * bit. One-way in practice — the flag is operator-set in the platform
 * config.toml and no client code path ever un-sets it; the client merely
 * mirrors what the instance advertises, re-probed at boot + on focus
 * (same trigger family as the pull).
 *
 * The probe is best-effort and non-blocking: a network failure keeps the
 * previous value (default false), never demands a login (the advertisement
 * is public plumbing, §8.2).
 *
 * OF-29 (lane-seen-active marker): the false default has a nasty edge on a
 * USED device — an offline cold boot's probe dies before settling, the
 * verdict stays false, and the first write lands in ReadOnlyViewerError
 * even though this device has seen the lane live for weeks. So once a
 * probe CONFIRMS the advertisement, the verdict is also persisted as a
 * localStorage marker ("this device has seen the lane active"), and
 * writeLaneActive() reads live-probe OR marker. localStorage (never
 * IndexedDB): it must be readable synchronously at boot, before any probe
 * settles, and survive an IDB teardown/rebuild. The marker is never
 * cleared by app code — the flip is one-way in practice (operator-set in
 * the platform config, no client path un-sets it), and a stale marker can
 * only make the lane queue writes for a later drain, never lose one.
 */

import { isWebappMode } from './base.js'

/** The advertisement shape this client consumes (the platform may add keys). */
interface HealthAdvertisement {
  apps?: Record<string, { write_lane?: boolean } | undefined>
}

export const HEALTH_PATH = '/-/health'
const APP_SLUG = 'tada'

/** The persisted "lane seen active" marker (OF-29). Dotted `tada.` namespace
 *  (tada.tl.pos) with kebab segments (tada-add-draft, tada-theme), value '1'. */
export const LANE_SEEN_ACTIVE_KEY = 'tada.lane-seen-active'

/** True when this device has ever seen a probe confirm the advertisement. */
export function hasLaneSeenActiveMarker(): boolean {
  return localStorage.getItem(LANE_SEEN_ACTIVE_KEY) === '1'
}

function persistLaneSeenActive(): void {
  localStorage.setItem(LANE_SEEN_ACTIVE_KEY, '1')
}

interface WriteLaneState {
  /** The advertised flag (default false = viewer). */
  active: boolean
  /** True once the first probe settled (boot gates the pull on this). */
  ready: boolean
}

let state: WriteLaneState = { active: false, ready: false }
const listeners = new Set<() => void>()

function set(next: Partial<WriteLaneState>): void {
  let changed = false
  if (next.active !== undefined && next.active !== state.active) {
    state = { ...state, active: next.active }
    changed = true
  }
  if (next.ready === true && !state.ready) {
    state = { ...state, ready: true }
    changed = true
  }
  if (changed) {
    for (const fn of [...listeners]) {
      try {
        fn()
      } catch {
        /* listener errors never break the flag lane */
      }
    }
  }
}

/** For tests only — pin the flag (null = a full cold-boot reset: no live
 *  verdict AND no OF-29 marker, i.e. a fresh profile). Never call from app code. */
export function setWriteLaneForTests(v: boolean | null): void {
  if (v === null) {
    state = { active: false, ready: false }
    localStorage.removeItem(LANE_SEEN_ACTIVE_KEY)
  } else {
    state = { active: v, ready: true }
  }
  for (const fn of [...listeners]) fn()
}

/** Stable snapshot for useSyncExternalStore. */
export function getWriteLaneState(): WriteLaneState {
  return state
}

/** True when platform mode AND the lane is live: this boot's probe advertises
 *  the flip, OR this device has seen it active before (the OF-29 marker — an
 *  offline cold boot on a used device keeps the lane open so writes queue for
 *  the reconnect drain instead of write-refusing). */
export function writeLaneActive(): boolean {
  return isWebappMode() && (state.active || hasLaneSeenActiveMarker())
}

export function subscribeWriteLane(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Parse one advertisement body; false on any shape mismatch (fail closed). */
export function writeLaneFromHealth(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false
  const apps = (body as HealthAdvertisement).apps
  if (apps === null || typeof apps !== 'object') return false
  const tada = (apps as Record<string, unknown>)[APP_SLUG]
  if (tada === null || typeof tada !== 'object') return false
  return (tada as { write_lane?: unknown }).write_lane === true
}

/** One /-/health probe; settles the flag and returns it. Transport failures
 *  keep the previous value (default false) and still mark ready — the viewer
 *  posture is the safe default. A transport failure is BOTH a thrown fetch
 *  AND a non-ok response (OF-41): a Cloudflare 530/502 error page when the
 *  origin is down arrives as a successful fetch of an error page — reading
 *  it as "the platform un-advertised the lane" would un-set a live flag
 *  mid-session. Only a 200 settles a verdict: flag present → lane, flag
 *  absent → viewer (the deliberate operator un-flip). Webapp-mode only;
 *  PWA/Electron builds never probe (no platform origin). */
export async function refreshWriteLaneFlag(): Promise<boolean> {
  if (!isWebappMode()) return false
  try {
    const res = await fetch(HEALTH_PATH, { credentials: 'same-origin', cache: 'no-store' })
    if (!res.ok) {
      set({ ready: true }) // OF-41: error page ≠ an advertisement — keep the previous verdict
      return state.active
    }
    const body = (await res.json().catch(() => null)) as unknown
    const active = writeLaneFromHealth(body)
    if (active) persistLaneSeenActive() // OF-29: the verdict survives the next cold boot
    set({ active, ready: true })
  } catch {
    set({ ready: true }) // unreachable platform — keep the previous verdict
  }
  return state.active
}
