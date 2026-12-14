import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import webpush from 'web-push'
import { dayOf, defaultZone, expandOccurrences, nowNaive, type Item, type Naive, type Store } from '@tada/core'

/**
 * Scheduled-item notifications (PRD §6.1): a sweep in `tada serve` fires a Web
 * Push to every registered device when an item's `start` is reached. The server
 * is the single writer, so this owns its state under `<store root>/notify/`:
 *   vapid.json          VAPID keypair (generated on first start)
 *   subscriptions.json  push subscriptions, upserted per device
 *   state.json          fireKey → sentAt, so restarts never double-fire
 *
 * Firing window: `start <= now < start + GRACE` — a sweep landing up to GRACE
 * minutes late still fires; older slots fall out of the window silently, so a
 * long downtime never dumps a pile of stale notifications. Series templates
 * with `notify` fire per virtual occurrence (occurrences only materialize on
 * interaction, so waiting for items would silently never fire).
 */

export const GRACE_MS = 15 * 60_000
export const STATE_PRUNE_MS = 7 * 24 * 3600_000
/** Retract delivery is retried (PRD §6.5): the one-shot retract push is exactly
 *  what strands a toast when a device defers it — power-saver/doze holds
 *  normal-urgency pushes for hours, a background-frozen browser context holds
 *  them indefinitely (2026-10-29, 2026-11-01). Retries double from 5min up to
 *  an hourly ceiling, inside a 24h window; each copy carries TTL 1h so a
 *  queued stale copy dies of age before the next retry lands. Beyond the
 *  window the mark goes quiet — a context unreachable for a full day is one
 *  the liveness TTL evicts anyway, and its toast is a manual swipe. */
export const RETRACT_RETRY_BASE_MS = 5 * 60_000
export const RETRACT_RETRY_CAP_MS = 60 * 60_000
export const RETRACT_RETRY_WINDOW_MS = 24 * 3600_000
const RETRACT_TTL_S = 3600
/** A subscription is kept only while its context keeps checking in (PRD §6.5):
 *  zero liveness for this long and the sweep unsubscribes it. Delivery success
 *  deliberately does not count as life — a context that receives pushes but is
 *  never opened (a second browser on one phone, an orphaned profile) is
 *  exactly the dead weight this evicts. */
const LIVE_TTL_MS = 7 * 24 * 3600_000

const localNaiveNow = (): Naive => nowNaive(defaultZone())

export interface PushSubscriptionLike {
  endpoint: string
  keys: { p256dh: string; auth: string }
  expirationTime?: number | null
  /** Last client check-in (naive wall clock). Absent on pre-liveness rows —
   *  the sweep stamps those on first sight, starting their clock at deploy. */
  lastLive?: string
}

export interface ReminderPayload {
  type: 'reminder'
  title: string
  body: string
  tag: string
  uid: string
  start: Naive
  /** Ready-made ref for the service worker's Done action (PRD §6.5): the
   *  payload's uid alone cannot address series slots — their uid is the
   *  template's, and completing a virtual occurrence goes through done's
   *  "<uid>@<start>" materialize form. The server computes it once here so
   *  the SW never re-parses the tag format. */
  ref: string
}

/** Silent pull-back for delivered reminders whose item finished after firing. */
export interface RetractPayload {
  type: 'retract'
  tags: string[]
}

export type PushPayload = ReminderPayload | RetractPayload

/** Transport options pinned per push (web-push RequestOptions subset). */
export interface SendOptions {
  /** Message lifetime in seconds — an undelivered copy expires at the push service. */
  TTL?: number
  /** RFC 8030 urgency; `high` may wake the device (a fresh retract is worth it). */
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
}

export type PushSender = (
  sub: PushSubscriptionLike,
  payload: PushPayload,
  opts?: SendOptions,
) => Promise<void>

/** One fired slot in state.json. Rows written before 2026-10-17 were plain
 *  sentAt strings — `readState` normalizes them on load. A slot retracted
 *  before the retry window (2026-11-01) carries only `retractedAt`; it is
 *  read as one attempt made. */
export interface FireMark {
  sentAt: string
  /** First retract attempt — anchors the retry window. */
  retractedAt?: string
  /** Last retract attempt — anchors the backoff gap. */
  retractTriedAt?: string
  /** Retract attempts so far (≥1 once retractedAt exists). */
  retractAttempts?: number
}

/** Treat naive wall-clock as UTC for arithmetic (same convention as recurrence). */
const shiftNaive = (naive: Naive, ms: number): Naive =>
  new Date(new Date(`${naive}:00Z`).getTime() + ms).toISOString().slice(0, 16)

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}`
  await fs.writeFile(tmp, data, 'utf8')
  await fs.rename(tmp, file)
}

async function readState(file: string): Promise<Record<string, FireMark>> {
  const raw = await readJson<Record<string, string | FireMark>>(file, {})
  const out: Record<string, FireMark> = {}
  for (const [k, v] of Object.entries(raw)) out[k] = typeof v === 'string' ? { sentAt: v } : v
  return out
}

/** Load (generating on first use) the VAPID keypair for this store. */
export async function ensureVapid(root: string): Promise<{ publicKey: string; privateKey: string }> {
  const dir = path.join(root, 'notify')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'vapid.json')
  const existing = await readJson<{ publicKey: string; privateKey: string } | null>(file, null)
  if (existing?.publicKey && existing?.privateKey) {
    webpush.setVapidDetails('mailto:tada@localhost', existing.publicKey, existing.privateKey)
    return existing
  }
  const keys = webpush.generateVAPIDKeys()
  const vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey }
  await atomicWrite(file, `${JSON.stringify(vapid, null, 2)}\n`)
  webpush.setVapidDetails('mailto:tada@localhost', vapid.publicKey, vapid.privateKey)
  return vapid
}

const subscriptionsFile = (root: string) => path.join(root, 'notify', 'subscriptions.json')

export async function listSubscriptions(root: string): Promise<PushSubscriptionLike[]> {
  return readJson<PushSubscriptionLike[]>(subscriptionsFile(root), [])
}

async function saveSubscriptions(root: string, subs: PushSubscriptionLike[]): Promise<void> {
  await fs.mkdir(path.dirname(subscriptionsFile(root)), { recursive: true })
  await atomicWrite(subscriptionsFile(root), `${JSON.stringify(subs, null, 2)}\n`)
}

export async function subscribe(
  root: string,
  sub: PushSubscriptionLike,
  now: Naive = localNaiveNow(),
): Promise<void> {
  if (typeof sub?.endpoint !== 'string' || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    throw new Error('subscription must have endpoint and keys.p256dh/keys.auth')
  }
  const all = (await listSubscriptions(root)).filter((s) => s.endpoint !== sub.endpoint)
  // registering is itself liveness — re-subscribing starts a fresh clock
  all.push({ ...sub, lastLive: now })
  await saveSubscriptions(root, all)
}

export async function unsubscribe(root: string, endpoint: string): Promise<boolean> {
  const all = await listSubscriptions(root)
  const kept = all.filter((s) => s.endpoint !== endpoint)
  if (kept.length === all.length) return false
  await saveSubscriptions(root, kept)
  return true
}

/** Liveness check-in (PRD §6.5): stamp the caller's endpoint as seen-now so
 *  the sweep's TTL keeps it. Minute-precision stamp makes repeat check-ins
 *  within the same minute a no-op (no file churn). Unknown endpoint answers
 *  `{ known: false }` — the client holds the full subscription and
 *  re-subscribes in that case. */
export async function heartbeat(
  root: string,
  endpoint: string,
  now: Naive = localNaiveNow(),
): Promise<{ known: boolean }> {
  if (typeof endpoint !== 'string' || !endpoint) throw new Error('heartbeat needs an endpoint')
  const all = await listSubscriptions(root)
  const sub = all.find((s) => s.endpoint === endpoint)
  if (!sub) return { known: false }
  if (sub.lastLive !== now) {
    sub.lastLive = now
    await saveSubscriptions(root, all)
  }
  return { known: true }
}

/** Everything due in [now - GRACE, now]: materialized items + virtual series occurrences. */
export async function dueReminders(
  store: Store,
  now: Naive,
): Promise<{ key: string; payload: ReminderPayload }[]> {
  const windowStart = shiftNaive(now, -GRACE_MS)
  const due = (start: Naive) => start <= now && start > windowStart
  const out: { key: string; payload: ReminderPayload }[] = []

  const items = await store.listItems()
  for (const item of items) {
    if (!item.notify || !item.start || item.completedAt || item.status === 'cancelled') continue
    if (!due(item.start)) continue
    out.push({
      key: `${item.uid}|${item.start}`,
      payload: {
        type: 'reminder',
        title: 'tada',
        body: `${item.title} — ${item.start.slice(11)}`,
        tag: `${item.uid}|${item.start}`,
        uid: item.uid,
        start: item.start,
        ref: item.uid,
      },
    })
  }

  for (const template of await store.listTemplates()) {
    if (!template.notify || !template.recurrenceRule) continue
    // Starts already materialized are covered by the item sweep above (or are
    // done/cancelled — either way the template must not double-fire).
    const materialized = new Set(
      items.filter((i) => i.recurrenceOf === template.uid && i.start).map((i) => i.start),
    )
    const today = now.slice(0, 10)
    for (const start of expandOccurrences(template, today, today)) {
      if (materialized.has(start) || !due(start)) continue
      out.push({
        key: `series|${template.uid}|${start}`,
        payload: {
          type: 'reminder',
          title: 'tada',
          body: `${template.title} — ${start.slice(11)}`,
          tag: `series|${template.uid}|${start}`,
          uid: template.uid,
          start,
          ref: `${template.uid}@${start}`,
        },
      })
    }
  }
  return out
}

export interface SweepResult {
  fired: number
  retracted: number
  droppedSubscriptions: number
  /** Subscriptions evicted for zero liveness over LIVE_TTL_MS. */
  expired: number
  errors: string[]
}

/**
 * One reminder pass: fire due slots, then retract delivered ones whose item
 * has since finished, moved off the fired time, or been deferred out of
 * sight. `send` is injectable for tests; production uses
 * web-push over every stored subscription, dropping ones the push service
 * reports gone. Retract delivery retries on later sweeps (backoff inside a
 * 24h window) — a device that deferred the first copy gets another chance
 * each time it wakes. A liveness pass first evicts subscriptions whose
 * context has not checked in for LIVE_TTL_MS.
 */
export async function sweepReminders(
  store: Store,
  opts: { root: string; now: Naive; send?: PushSender },
): Promise<SweepResult> {
  const result: SweepResult = { fired: 0, retracted: 0, droppedSubscriptions: 0, expired: 0, errors: [] }
  const stateFile = path.join(opts.root, 'notify', 'state.json')
  const state = await readState(stateFile)

  // Prune sent-marks older than the retention window so the file stays small.
  const staleMark = shiftNaive(opts.now, -STATE_PRUNE_MS)
  const next: Record<string, FireMark> = {}
  for (const [k, v] of Object.entries(state)) if (v.sentAt > staleMark) next[k] = v
  let dirty = Object.keys(next).length !== Object.keys(state).length

  const subs = await listSubscriptions(opts.root)

  // Liveness pass (PRD §6.5): runs before firing so a just-evicted endpoint
  // does not receive today's push. Rows without lastLive (pre-liveness) are
  // stamped, not evicted — the deploy starts every existing clock fresh.
  const liveCutoff = shiftNaive(opts.now, -LIVE_TTL_MS)
  let subsDirty = false
  for (let i = subs.length - 1; i >= 0; i--) {
    const sub = subs[i]
    if (!sub.lastLive) {
      sub.lastLive = opts.now
      subsDirty = true
    } else if (sub.lastLive <= liveCutoff) {
      subs.splice(i, 1)
      result.expired++
    }
  }
  if (subsDirty || result.expired) await saveSubscriptions(opts.root, subs)

  const send = opts.send ?? defaultSender
  for (const { key, payload } of await dueReminders(store, opts.now)) {
    if (state[key]) continue
    for (const sub of subs) {
      try {
        await send(sub, payload)
        result.fired++
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode
        if (status === 404 || status === 410) {
          await unsubscribe(opts.root, sub.endpoint)
          subs.splice(subs.indexOf(sub), 1)
          result.droppedSubscriptions++
        } else {
          result.errors.push(`${sub.endpoint.slice(0, 48)}: ${(e as Error).message}`)
        }
      }
    }
    next[key] = { sentAt: opts.now }
    dirty = true
  }

  // Retract pass (PRD §6.5): a fired slot gone stale after the fact gets a
  // silent retract push; the service worker closes the matching tray entries
  // by tag. Stale means the item finished, moved off the fired time, or was
  // deferred out of sight — the shared predicate below. Delivery retries on
  // later sweeps — doubling backoff inside a 24h window (see RETRACT_RETRY_*
  // above): a device that deferred the first copy gets another one every time
  // it becomes reachable, and every attempt is stamped. Aggregation per sweep:
  // one payload carries every eligible tag.
  const finished = await finishedPredicate(store, opts.now)

  // Backoff gap after the n-th attempt: 5min, 10min, 20min, 40min, then hourly.
  const retractDelayMs = (attempts: number): number =>
    Math.min(RETRACT_RETRY_CAP_MS, RETRACT_RETRY_BASE_MS * 2 ** (attempts - 1))
  const retractDue = (v: FireMark): boolean => {
    if (!v.retractedAt) return true
    if (opts.now > shiftNaive(v.retractedAt, RETRACT_RETRY_WINDOW_MS)) return false
    return opts.now >= shiftNaive(v.retractTriedAt ?? v.retractedAt, retractDelayMs(v.retractAttempts ?? 1))
  }

  const retractedKeys = Object.entries(next)
    .filter(([key, v]) => finished(key) && retractDue(v))
    .map(([key]) => key)

  if (retractedKeys.length) {
    const payload: RetractPayload = { type: 'retract', tags: retractedKeys }
    const retractOpts: SendOptions = { TTL: RETRACT_TTL_S, urgency: 'high' }
    for (const sub of subs) {
      try {
        await send(sub, payload, retractOpts)
        result.retracted += retractedKeys.length
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode
        if (status === 404 || status === 410) {
          await unsubscribe(opts.root, sub.endpoint)
          subs.splice(subs.indexOf(sub), 1)
          result.droppedSubscriptions++
        } else {
          result.errors.push(`retract ${sub.endpoint.slice(0, 48)}: ${(e as Error).message}`)
        }
      }
    }
    for (const key of retractedKeys) {
      const mark = next[key]
      next[key] = {
        ...mark,
        retractedAt: mark.retractedAt ?? opts.now,
        retractTriedAt: opts.now,
        retractAttempts: (mark.retractAttempts ?? 0) + 1,
      }
    }
    dirty = true
  }

  if (dirty) await atomicWrite(stateFile, `${JSON.stringify(next, null, 2)}\n`)
  return result
}

/** The sweep's staleness predicate, shared with the foreground tray
 *  reconciliation (§10.50): a slot is finished when its item finished (done,
 *  cancelled, or deleted — the TickTick sync removes vanished open tasks'
 *  files outright), moved off the fired time (rescheduled elsewhere, or
 *  pulled back afloat — the toast names a time the item no longer keeps), or
 *  was deferred out of sight (start unchanged but hidden until a future
 *  appearAfter). Series slots resolve against their materialized occurrence
 *  (a deleted template retracts outright; a materialized occurrence is
 *  frozen — it never moves). A virtual occurrence is bound to the template's
 *  anchor + rule instead: live only while the series still generates the
 *  fired start, stale the moment the sync moves the anchor past it (§10.51). */
export async function finishedPredicate(store: Store, now: Naive): Promise<(key: string) => boolean> {
  const items = await store.listItems()
  const byUid = new Map(items.map((i) => [i.uid, i]))
  const occBySlot = new Map<string, Item>()
  for (const i of items) if (i.recurrenceOf && i.start) occBySlot.set(`${i.recurrenceOf}|${i.start}`, i)
  const templates = new Map((await store.listTemplates()).map((t) => [t.uid, t]))

  return (key: string): boolean => {
    if (key.startsWith('series|')) {
      const [, templateUid, start] = key.split('|')
      const template = templates.get(templateUid)
      if (!template) return true
      const occ = occBySlot.get(`${templateUid}|${start}`)
      if (occ) return Boolean(occ.completedAt || occ.status === 'cancelled')
      // Virtual (§10.51): the same expansion the reminder firing uses decides
      // whether the fired time still exists — an anchor/rrule edit that stops
      // generating it leaves the toast naming a time the series no longer
      // keeps, and nothing else in the store ever resolves it.
      if (!template.recurrenceRule) return true
      return !expandOccurrences(template, dayOf(start), dayOf(start)).includes(start)
    }
    const item = byUid.get(key.slice(0, key.indexOf('|')))
    if (!item || item.completedAt || item.status === 'cancelled') return true
    const slotStart = key.slice(key.indexOf('|') + 1)
    if (item.start !== slotStart) return true
    // deferred out of sight: appearAfter is a date, now a datetime — a same-day
    // defer surfaces the item today and keeps its toast
    return Boolean(item.appearAfter && item.appearAfter > now)
  }
}

/** Foreground tray reconciliation (§10.50): which of the caller's tray tags
 *  no longer name a live reminder. A tag is stale when the server holds no
 *  fired mark for it (never fired here, or pruned after 7 days — a toast the
 *  server cannot vouch for is not one it can keep true) or the slot is
 *  finished (the same predicate the sweep's retract pass uses). Read-only:
 *  no marks are written and the push retry machinery is untouched — this is
 *  the fallback for a device the pushes never reached, closing its tray the
 *  moment its page runs. */
export async function staleTrayTags(
  root: string,
  store: Store,
  now: Naive,
  tags: unknown,
): Promise<string[]> {
  const list = Array.isArray(tags)
    ? tags.filter((t): t is string => typeof t === 'string' && t !== '').slice(0, 100)
    : []
  const state = await readState(path.join(root, 'notify', 'state.json'))
  const finished = await finishedPredicate(store, now)
  return list.filter((tag) => !state[tag] || finished(tag))
}

const defaultSender: PushSender = async (sub, payload, opts) => {
  await webpush.sendNotification(sub as never, JSON.stringify(payload), opts)
}
