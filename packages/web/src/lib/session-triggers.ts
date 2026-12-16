/**
 * The session-lane notify → Trigger coupling (unified notification
 * layer, Slice B half 2 — the webapp leg; lands with the write lane,
 * live at the flip).
 *
 * The SAME convention as the importer and the desktop (the builders
 * live in @memogarden/appkit — one TS home, one set of values): creator
 * `tada` bound by the SESSION lane's Referer slug (/apps/tada/ — the
 * cookie+CSRF lane; the payload never names a creator), source_key
 * `<uid>:start` / `series-<uid>:slot`, identical payload values so
 * every surface's upsert converges on ONE natural-key row.
 *
 * Effects enqueue into the session storage's trigger queue (IndexedDB,
 * durable across reloads) and replay AFTER the outbox flush + replica
 * refresh — a queued effect whose target entity is not yet in Core
 * stays pending until the flush that lands its create (the trigger
 * cannot exist before its target). Verb calls ride the same-origin
 * platform surface exactly like the drain lane: cookie + X-MG-CSRF.
 * Like the other two surfaces, the webapp only maintains existence +
 * notify liveness: a converged upsert reporting `cancelled` (Control's
 * liveness auto-cancel of a muted trigger) re-POSTs with a
 * refs.tada.rearm generation bump (a converged re-create cannot
 * resurrect a cancelled row — Slice A decision 5).
 */
import {
  itemSourceKey,
  itemTriggerPayload,
  seriesSourceKey,
  seriesTriggerPayload,
  TRIGGER_CREATOR,
} from '@memogarden/appkit/triggers'
import type { Item } from '@tada/core'

import { candidateUids, itemOf, sessionLane } from './session-lane.js'
import { cachedCsrfToken } from './session.js'
import { localStore } from './sync-store.js'

interface PendingTriggerEffect {
  kind: 'upsert' | 'cancel'
  uid: string
  isTemplate: boolean
  enqueuedAt: string
}

interface TriggerStateEntry {
  uuid?: string
  rearm?: number
}

const QUEUE_KEY = 'triggers.queue'
const STATE_KEY = 'triggers.state'

function storageOf(): { getMeta(key: string): Promise<unknown>; setMeta(key: string, value: unknown): Promise<void> } {
  return sessionLane().storage
}

// ---------------------------------------------------------------------------
// derivation (runs after the local apply, beside translateMutation)
// ---------------------------------------------------------------------------

/** The trigger effects one applied op implies, read off the FINAL rows:
 *  terminal state (completedAt / cancelled) → cancel; notify live →
 *  upsert; mute → nothing (silence rides the while clause — Control
 *  owns the liveness cancel); gone row → cancel (a delete). */
export async function translateTriggerEffects(
  op: string,
  finalArgs: Record<string, unknown>,
  result: { type: string; item?: Item | undefined; alreadyDone?: boolean | undefined },
): Promise<PendingTriggerEffect[]> {
  const effects: PendingTriggerEffect[] = []
  const touched =
    op === 'done'
      ? result.item
        ? [result.item.uid]
        : []
      : candidateUids(op, finalArgs)
  for (const uid of touched) {
    const effect = await effectForUid(uid)
    if (effect) effects.push(effect)
  }
  return effects
}

async function effectForUid(uid: string): Promise<PendingTriggerEffect | null> {
  const item = await itemOf(uid)
  const isTemplate = (await localTemplateRow(uid)) !== null
  if (!item) {
    // no row anywhere — only meaningful if it existed (a delete); a
    // cancel is the safe effect (converges quietly when never armed)
    return { kind: 'cancel', uid, isTemplate, enqueuedAt: new Date().toISOString() }
  }
  if (Boolean(item.completedAt) || item.status === 'cancelled') {
    return { kind: 'cancel', uid, isTemplate, enqueuedAt: new Date().toISOString() }
  }
  if (item.notify) {
    return { kind: 'upsert', uid, isTemplate, enqueuedAt: new Date().toISOString() }
  }
  return null // muted-but-live: the while clause owns the silence
}

async function localTemplateRow(uid: string): Promise<Item | null> {
  return localStore.memory.getTemplate(uid)
}

/** Enqueue the effects (dedupe: the newest effect per kind+uid wins). */
export async function enqueueTriggerEffects(effects: PendingTriggerEffect[]): Promise<void> {
  if (effects.length === 0) return
  const storage = storageOf()
  const queue = (await storage.getMeta(QUEUE_KEY)) as PendingTriggerEffect[] | undefined
  const kept = (Array.isArray(queue) ? queue : []).filter(
    (p) => !effects.some((e) => e.kind === p.kind && e.uid === p.uid),
  )
  await storage.setMeta(QUEUE_KEY, [...kept, ...effects])
}

// ---------------------------------------------------------------------------
// replay (after the outbox flush + replica refresh)
// ---------------------------------------------------------------------------

/** Replay the queued trigger effects through the session lane's
 *  same-origin verb surface (cookie + CSRF). Called by
 *  flushSessionLane after the outbox flush + sessionPull; never
 *  throws — effects that cannot resolve yet stay queued. */
export async function flushTriggerQueue(): Promise<void> {
  const storage = storageOf()
  const queue = (await storage.getMeta(QUEUE_KEY)) as PendingTriggerEffect[] | undefined
  const pending = Array.isArray(queue) ? queue : []
  if (pending.length === 0) return
  const remaining: PendingTriggerEffect[] = []
  for (const effect of pending) {
    try {
      const settled =
        effect.kind === 'upsert'
          ? await applyUpsert(effect)
          : await applyCancel(effect)
      if (!settled) remaining.push(effect)
    } catch {
      remaining.push(effect) // transport/offline — retry on the next flush
    }
  }
  await storage.setMeta(QUEUE_KEY, remaining)
}

async function resolveTargetGlobalUuid(uid: string, isTemplate: boolean): Promise<string | null> {
  const { replica } = sessionLane()
  const type = isTemplate ? 'Recurrence' : 'Task'
  const byRef = await replica.getByClientRef(uid)
  if (byRef) return byRef.uuid
  const match = (await replica.byType(type)).find((r) => r.data['source_id'] === uid)
  return match ? match.uuid : null
}

/** True = settled; false = keep pending (target not in Core yet). */
async function applyUpsert(effect: PendingTriggerEffect): Promise<boolean> {
  const target = await resolveTargetGlobalUuid(effect.uid, effect.isTemplate)
  if (!target) return false
  const sourceKey = effect.isTemplate ? seriesSourceKey(effect.uid) : itemSourceKey(effect.uid)
  const base = effect.isTemplate ? seriesTriggerPayload(target) : itemTriggerPayload(target)
  const state = await readState()
  const entry = state[sourceKey] ?? {}
  const rearm = entry.rearm ?? 0
  const body: Record<string, unknown> = { ...base, source_key: sourceKey }
  if (rearm > 0) body.refs = { tada: { rearm: String(rearm) } }
  let response = await postJson('/api/v1/triggers', body)
  if (response['idempotent'] === true && response['status'] === 'cancelled') {
    const bumped = rearm + 1
    response = await postJson('/api/v1/triggers', {
      ...base,
      refs: { tada: { rearm: String(bumped) } },
    })
    state[sourceKey] = { ...(entry ?? {}), rearm: bumped }
  } else {
    state[sourceKey] = { ...(entry ?? {}), rearm }
  }
  if (typeof response['uuid'] === 'string') {
    state[sourceKey] = { ...state[sourceKey], uuid: response['uuid'] as string }
  }
  await writeState(state)
  return true
}

/** True = settled; false only on transport (kept pending). */
async function applyCancel(effect: PendingTriggerEffect): Promise<boolean> {
  const sourceKey = effect.isTemplate ? seriesSourceKey(effect.uid) : itemSourceKey(effect.uid)
  const state = await readState()
  let uuid = state[sourceKey]?.uuid
  if (!uuid) {
    const found = await findTrigger(sourceKey)
    uuid = (found as { uuid?: unknown } | null)?.['uuid'] as string | undefined
    if (!uuid) {
      delete state[sourceKey]
      await writeState(state)
      return true // never armed — converged
    }
  }
  try {
    await postJson(`/api/v1/triggers/${uuid}/cancel`, {})
  } catch (err) {
    if (!isConvergedCancel(err)) throw err
  }
  delete state[sourceKey]
  await writeState(state)
  return true
}

async function findTrigger(sourceKey: string): Promise<unknown | null> {
  const result = await postJson('/mg', {
    op: 'query',
    target_type: 'entity',
    filters: { _type: 'Trigger', creator: TRIGGER_CREATOR, source_key: sourceKey },
    count: 5,
    start_index: 0,
  })
  const rows = (result as { results?: unknown[] })['results']
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null
}

async function readState(): Promise<Record<string, TriggerStateEntry>> {
  const raw = (await storageOf().getMeta(STATE_KEY)) as Record<string, TriggerStateEntry> | undefined
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

async function writeState(state: Record<string, TriggerStateEntry>): Promise<void> {
  await storageOf().setMeta(STATE_KEY, state)
}

// -- wire -------------------------------------------------------------------

class TriggerHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(`HTTP ${status}: ${message}`)
    this.status = status
  }
}

function isConvergedCancel(err: unknown): boolean {
  return err instanceof TriggerHttpError && (err.status === 409 || err.status === 404)
}

async function postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }
  const csrf = cachedCsrfToken()
  if (csrf) headers['X-MG-CSRF'] = csrf
  const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await res.text()
  let payload: unknown = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!res.ok) {
    throw new TriggerHttpError(res.status, messageOf(payload) || text.slice(0, 200))
  }
  const envelope = (payload ?? {}) as Record<string, unknown>
  if (path === '/mg') {
    if (envelope['ok'] === false) throw new TriggerHttpError(500, messageOf(envelope['error']))
    return (envelope['result'] ?? {}) as Record<string, unknown>
  }
  return envelope
}

function messageOf(err: unknown): string {
  if (err && typeof err === 'object') {
    const candidate = err as { message?: unknown; error?: { message?: unknown } }
    if (typeof candidate['message'] === 'string') return candidate['message']
    if (typeof candidate['error']?.['message'] === 'string') {
      return candidate['error']['message'] as string
    }
  }
  return String(err)
}

/** Test hook: drop the queued trigger state (fresh composition). */
export async function resetTriggerQueue(): Promise<void> {
  await storageOf().setMeta(QUEUE_KEY, [])
  await storageOf().setMeta(STATE_KEY, {})
}
