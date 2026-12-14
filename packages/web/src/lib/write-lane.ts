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
 */

import { isWebappMode } from './base.js'

/** The advertisement shape this client consumes (the platform may add keys). */
interface HealthAdvertisement {
  apps?: Record<string, { write_lane?: boolean } | undefined>
}

export const HEALTH_PATH = '/-/health'
const APP_SLUG = 'tada'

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

/** For tests only — pin the flag (null = back to the live probe). Never call from app code. */
export function setWriteLaneForTests(v: boolean | null): void {
  if (v === null) {
    state = { active: false, ready: false }
  } else {
    state = { active: v, ready: true }
  }
  for (const fn of [...listeners]) fn()
}

/** Stable snapshot for useSyncExternalStore. */
export function getWriteLaneState(): WriteLaneState {
  return state
}

/** True when platform mode AND the instance advertises the flipped write lane. */
export function writeLaneActive(): boolean {
  return isWebappMode() && state.active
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

/** One /-/health probe; settles the flag and returns it. Network/shape
 *  failures keep the previous value (default false) and still mark ready —
 *  the viewer posture is the safe default. Webapp-mode only; PWA/Electron
 *  builds never probe (no platform origin). */
export async function refreshWriteLaneFlag(): Promise<boolean> {
  if (!isWebappMode()) return false
  try {
    const res = await fetch(HEALTH_PATH, { credentials: 'same-origin', cache: 'no-store' })
    const body = res.ok ? ((await res.json().catch(() => null)) as unknown) : null
    set({ active: writeLaneFromHealth(body), ready: true })
  } catch {
    set({ ready: true }) // unreachable platform — keep the previous verdict
  }
  return state.active
}
