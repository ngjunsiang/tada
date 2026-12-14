/**
 * Electron notification engine (PRD §6.1/§6.5, slice plan §3 Slice C):
 * a 20 s main-process sweep that reuses `@tada/adapters`' `dueReminders` +
 * `finishedPredicate` VERBATIM — 100% shared firing/staleness logic with the
 * legacy web-push lane, so reminders never silently change behavior at
 * cutover (survey gotcha 4).
 *
 * Differences from the legacy lane (by design, same semantics):
 *   - delivery is a local Electron `Notification` (injectable for tests);
 *   - fire marks persist in `app_local/notify/state.json` (same FireMark
 *     shape, same 7-day pruning) so restarts never double-fire;
 *   - retraction closes the live handle; a handle that cannot be closed
 *     (or is missing after a restart, where the OS may keep the toast)
 *     retries with the same doubling backoff inside the same 24h window;
 *   - preferences (`enabled`) live in `app_local/notify/prefs.json`
 *     (default enabled:true); a disabled sweep still retracts open handles.
 */
import type { Store } from '@tada/core'
import type { Naive } from '@tada/core'
import {
  STATE_PRUNE_MS,
  RETRACT_RETRY_BASE_MS,
  RETRACT_RETRY_CAP_MS,
  RETRACT_RETRY_WINDOW_MS,
  dueReminders,
  finishedPredicate,
  type FireMark,
} from '@tada/adapters'
import type { LocalStore } from '@memogarden/appkit'
import { DateTime } from 'luxon'

/** Treat naive wall-clock as UTC for arithmetic (same convention as the legacy sweep). */
function shiftNaive(naive: Naive, ms: number): Naive {
  return new Date(new Date(`${naive}:00Z`).getTime() + ms).toISOString().slice(0, 16)
}

function toNaive(date: Date, zone: string): Naive {
  return DateTime.fromJSDate(date).setZone(zone).toFormat("yyyy-MM-dd'T'HH:mm")
}

export interface NotificationAction {
  type: 'button'
  text: string
}

/** The structural slice of Electron's `Notification` the engine needs. */
export interface NotificationHandleLike {
  on(event: 'click', listener: () => void): unknown
  on(event: 'action', listener: (index: number) => void): unknown
  close(): void
}

export interface CreateNotificationOptions {
  title: string
  body: string
  tag: string
  actions?: NotificationAction[]
}

export type CreateNotification = (
  opts: CreateNotificationOptions,
) => NotificationHandleLike | null | undefined

export interface EngineEvent {
  ts: string
  kind: 'fire' | 'retract' | 'retract-retry' | 'click' | 'done' | 'error'
  key?: string
  ref?: string
  detail?: string
}

export interface SweepOutcome {
  fired: number
  retracted: number
  retried: number
  skipped: boolean
  errors: string[]
}

export interface EngineStatus {
  enabled: boolean
  supported: boolean
  activeCount: number
  stateCount: number
  recentEvents: EngineEvent[]
}

export interface ElectronNotificationEngineOptions {
  store: Store
  localStore: LocalStore
  zone?: string
  /** Injectable clock (tests); defaults to wall clock. */
  clock?: () => Date
  /** Notification constructor; production wires Electron's `Notification`. */
  createNotification?: CreateNotification
  /** Click → navigation (raw ref: `<uid>` or `<uid>@<start>` for series slots). */
  onNavigate?: (ref: string) => void
  /** Done button → the app dispatches `done` for this ref. */
  onDoneAction?: (ref: string) => void
}

interface ActiveHandle {
  notification: NotificationHandleLike
  ref: string
}

const PREFS_FILE = 'notify/prefs.json'
const STATE_FILE = 'notify/state.json'

export class ElectronNotificationEngine {
  private readonly store: Store
  private readonly localStore: LocalStore
  readonly zone: string
  private readonly clock: () => Date
  private readonly createNotification: CreateNotification | undefined
  private readonly onNavigate: ((ref: string) => void) | undefined
  private readonly onDoneAction: ((ref: string) => void) | undefined

  private readonly handles = new Map<string, ActiveHandle>()
  private readonly events: EngineEvent[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private sweeping = false
  private cachedEnabled: boolean | null = null

  constructor(opts: ElectronNotificationEngineOptions) {
    this.store = opts.store
    this.localStore = opts.localStore
    this.zone = opts.zone ?? 'Asia/Singapore'
    this.clock = opts.clock ?? (() => new Date())
    this.createNotification = opts.createNotification
    this.onNavigate = opts.onNavigate
    this.onDoneAction = opts.onDoneAction
  }

  // -- persistence --------------------------------------------------------------

  private async readState(): Promise<Record<string, FireMark>> {
    const raw = await this.localStore.readAppLocalJson<Record<string, string | FireMark>>(STATE_FILE)
    const out: Record<string, FireMark> = {}
    for (const [k, v] of Object.entries(raw ?? {})) {
      out[k] = typeof v === 'string' ? { sentAt: v } : v
    }
    return out
  }

  private async writeState(state: Record<string, FireMark>): Promise<void> {
    await this.localStore.writeAppLocalJson(STATE_FILE, state)
  }

  async isEnabled(): Promise<boolean> {
    if (this.cachedEnabled !== null) return this.cachedEnabled
    const prefs = await this.localStore.readAppLocalJson<{ enabled?: boolean }>(PREFS_FILE)
    this.cachedEnabled = prefs?.enabled !== false
    return this.cachedEnabled
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.localStore.writeAppLocalJson(PREFS_FILE, { enabled })
    this.cachedEnabled = enabled
    this.record({ kind: 'error', detail: `notifications ${enabled ? 'enabled' : 'disabled'}` })
  }

  get supported(): boolean {
    return typeof this.createNotification === 'function'
  }

  /** Tags of the live (handle-backed) notifications — `app:tada.notifications.sweepNow` exposes them. */
  getActiveTags(): string[] {
    return [...this.handles.keys()].sort()
  }

  // -- the sweep ------------------------------------------------------------------

  /**
   * One reminder pass: fire due slots (materialized + virtual series
   * occurrences via the shared `dueReminders`), then retract delivered ones
   * whose item finished/moved/deferred (shared `finishedPredicate`).
   * Overlap-guarded: a slow sweep never stacks on itself.
   */
  async sweepNow(nowArg?: Date): Promise<SweepOutcome> {
    const outcome: SweepOutcome = { fired: 0, retracted: 0, retried: 0, skipped: false, errors: [] }
    if (this.sweeping) {
      outcome.skipped = true
      return outcome
    }
    this.sweeping = true
    try {
      const now = nowArg ?? this.clock()
      const nowNaiveStr = toNaive(now, this.zone)
      const state = await this.readState()

      // Prune fire marks older than the retention window (same as legacy).
      const staleMark = shiftNaive(nowNaiveStr, -STATE_PRUNE_MS)
      const next: Record<string, FireMark> = {}
      for (const [k, v] of Object.entries(state)) if (v.sentAt > staleMark) next[k] = v
      let dirty = Object.keys(next).length !== Object.keys(state).length

      if (await this.isEnabled()) {
        for (const { key, payload } of await dueReminders(this.store, nowNaiveStr)) {
          if (next[key]) continue
          const handle = this.fire(key, payload)
          next[key] = { sentAt: nowNaiveStr }
          dirty = true
          if (handle === null) {
            outcome.errors.push(`failed to create notification for ${key}`)
            continue
          }
          outcome.fired++
          this.record({ kind: 'fire', key, ref: payload.ref })
        }
      }

      // Retract pass (§6.5): shared staleness predicate + retry backoff.
      const finished = await finishedPredicate(this.store, nowNaiveStr)
      for (const [key, mark] of Object.entries(next)) {
        if (!finished(key) || !retractDue(mark, nowNaiveStr)) continue
        const handle = this.handles.get(key)
        if (handle) {
          try {
            handle.notification.close()
            this.handles.delete(key)
            next[key] = {
              ...mark,
              retractedAt: mark.retractedAt ?? nowNaiveStr,
              retractTriedAt: nowNaiveStr,
              retractAttempts: (mark.retractAttempts ?? 0) + 1,
            }
            outcome.retracted++
            dirty = true
            this.record({ kind: 'retract', key })
          } catch (err) {
            next[key] = {
              ...mark,
              retractTriedAt: nowNaiveStr,
              retractAttempts: (mark.retractAttempts ?? 0) + 1,
            }
            outcome.retried++
            dirty = true
            this.record({ kind: 'retract-retry', key, detail: (err as Error).message })
          }
        } else {
          // Handle missing (restart): the OS-level toast cannot be closed
          // from this process — record the attempt so the doubling backoff
          // paces retries inside the 24h window; it goes quiet afterwards.
          next[key] = {
            ...mark,
            retractTriedAt: nowNaiveStr,
            retractAttempts: (mark.retractAttempts ?? 0) + 1,
          }
          outcome.retried++
          dirty = true
          this.record({ kind: 'retract-retry', key, detail: 'no live handle' })
        }
      }

      if (dirty) await this.writeState(next)
      return outcome
    } finally {
      this.sweeping = false
    }
  }

  private fire(
    key: string,
    payload: { title: string; body: string; ref: string },
  ): boolean {
    if (!this.createNotification) return false
    const notification = this.createNotification({
      title: payload.title,
      body: payload.body,
      tag: key,
      actions: [{ type: 'button', text: 'Done' }],
    })
    if (!notification) return false
    notification.on('click', () => {
      this.record({ kind: 'click', key, ref: payload.ref })
      try {
        this.onNavigate?.(payload.ref)
      } catch (err) {
        this.record({ kind: 'error', key, ref: payload.ref, detail: (err as Error).message })
      }
    })
    notification.on('action', () => {
      this.record({ kind: 'done', key, ref: payload.ref })
      try {
        this.onDoneAction?.(payload.ref)
      } catch (err) {
        this.record({ kind: 'error', key, ref: payload.ref, detail: (err as Error).message })
      }
    })
    this.handles.set(key, { notification, ref: payload.ref })
    return true
  }

  // -- lifecycle + diagnostics -----------------------------------------------------

  /** Overlap-guarded, unref'd 20 s sweep loop (spec-pinned default). */
  start(intervalMs = 20_000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.sweepNow().catch((err) => {
        this.record({ kind: 'error', detail: (err as Error).message })
      })
    }, intervalMs)
    // Never hold the process open for the sweep.
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async getStatus(): Promise<EngineStatus> {
    const state = await this.readState()
    return {
      enabled: await this.isEnabled(),
      supported: this.supported,
      activeCount: this.handles.size,
      stateCount: Object.keys(state).length,
      recentEvents: this.events.slice(-50),
    }
  }

  private record(event: Omit<EngineEvent, 'ts'>): void {
    this.events.push({ ts: new Date().toISOString(), ...event })
    if (this.events.length > 50) this.events.splice(0, this.events.length - 50)
  }
}

/**
 * Backoff gate (legacy parity): an undelivered retraction retries inside a
 * 24h window anchored at its first attempt (or the fire time); a delivered
 * one that later went stale retries per the same doubling schedule anchored
 * at its first retraction.
 */
function retractDue(mark: FireMark, now: Naive): boolean {
  const delayMs = Math.min(
    RETRACT_RETRY_CAP_MS,
    RETRACT_RETRY_BASE_MS * 2 ** ((mark.retractAttempts ?? 1) - 1),
  )
  if (!mark.retractedAt) {
    // Undelivered: the FIRST attempt is immediate (a just-fired slot can go
    // stale within the same sweep — legacy parity); RETRIES are paced by the
    // doubling backoff inside a 24h window anchored at the last attempt.
    const anchor = mark.retractTriedAt ?? mark.sentAt
    if (now > shiftNaive(anchor, RETRACT_RETRY_WINDOW_MS)) return false
    if (!mark.retractTriedAt) return true
    return now >= shiftNaive(mark.retractTriedAt, delayMs)
  }
  if (now > shiftNaive(mark.retractedAt, RETRACT_RETRY_WINDOW_MS)) return false
  return now >= shiftNaive(mark.retractTriedAt ?? mark.retractedAt, delayMs)
}
