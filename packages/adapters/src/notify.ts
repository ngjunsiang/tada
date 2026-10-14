import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import webpush from 'web-push'
import { expandOccurrences, type Naive, type Store } from '@tada/core'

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

const GRACE_MS = 15 * 60_000
const STATE_PRUNE_MS = 7 * 24 * 3600_000

export interface PushSubscriptionLike {
  endpoint: string
  keys: { p256dh: string; auth: string }
  expirationTime?: number | null
}

export interface ReminderPayload {
  title: string
  body: string
  tag: string
  uid: string
  start: Naive
}

export type PushSender = (sub: PushSubscriptionLike, payload: ReminderPayload) => Promise<void>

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

export async function subscribe(root: string, sub: PushSubscriptionLike): Promise<void> {
  if (typeof sub?.endpoint !== 'string' || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    throw new Error('subscription must have endpoint and keys.p256dh/keys.auth')
  }
  const all = (await listSubscriptions(root)).filter((s) => s.endpoint !== sub.endpoint)
  all.push(sub)
  await fs.mkdir(path.dirname(subscriptionsFile(root)), { recursive: true })
  await atomicWrite(subscriptionsFile(root), `${JSON.stringify(all, null, 2)}\n`)
}

export async function unsubscribe(root: string, endpoint: string): Promise<boolean> {
  const all = await listSubscriptions(root)
  const kept = all.filter((s) => s.endpoint !== endpoint)
  if (kept.length === all.length) return false
  await atomicWrite(subscriptionsFile(root), `${JSON.stringify(kept, null, 2)}\n`)
  return true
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
        title: 'tada',
        body: `${item.title} — ${item.start.slice(11)}`,
        tag: `${item.uid}|${item.start}`,
        uid: item.uid,
        start: item.start,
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
          title: 'tada',
          body: `${template.title} — ${start.slice(11)}`,
          tag: `series|${template.uid}|${start}`,
          uid: template.uid,
          start,
        },
      })
    }
  }
  return out
}

export interface SweepResult {
  fired: number
  droppedSubscriptions: number
  errors: string[]
}

/**
 * One reminder pass. `send` is injectable for tests; production uses web-push
 * over every stored subscription, dropping ones the push service reports gone.
 */
export async function sweepReminders(
  store: Store,
  opts: { root: string; now: Naive; send?: PushSender },
): Promise<SweepResult> {
  const result: SweepResult = { fired: 0, droppedSubscriptions: 0, errors: [] }
  const stateFile = path.join(opts.root, 'notify', 'state.json')
  const state = await readJson<Record<string, string>>(stateFile, {})

  // Prune sent-marks older than the retention window so the file stays small.
  const staleMark = shiftNaive(opts.now, -STATE_PRUNE_MS)
  const next: Record<string, string> = {}
  for (const [k, at] of Object.entries(state)) if (at > staleMark) next[k] = at
  let dirty = Object.keys(next).length !== Object.keys(state).length

  const subs = await listSubscriptions(opts.root)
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
    next[key] = opts.now
    dirty = true
  }

  if (dirty) await atomicWrite(stateFile, `${JSON.stringify(next, null, 2)}\n`)
  return result
}

const defaultSender: PushSender = async (sub, payload) => {
  await webpush.sendNotification(sub as never, JSON.stringify(payload))
}
