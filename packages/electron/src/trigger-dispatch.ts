/**
 * TriggerDispatcher — the notify → Trigger coupling for the desktop
 * (unified notification layer, Slice B half 2).
 *
 * When the store applies an item/template mutation that touches notify
 * liveness or the item's terminal state, the dispatcher effects the
 * matching trigger verb call (POST /api/v1/triggers upsert, or the
 * cancel verb) through the ENROLLED key (creator = the enrollment name
 * — the "tada" enrollment; the payload never names a creator, key lanes
 * cannot choose one). Verb calls ride ALONGSIDE the drain/replay path:
 * effects enqueue durably (app_local/trigger-dispatch/pending.json) and
 * flush attempts happen on every mutation AND on every drain outcome —
 * an undrained record's trigger stays queued until the drain mints the
 * Core entity its target_uuid needs (offline-queued like other writes;
 * the trigger cannot exist before its target).
 *
 * Convention of record (shared with the importer and the webapp — every
 * surface's upsert must produce the SAME payload values so the natural
 * key {creator, source_key} converges on ONE row instead of the
 * surfaces re-arming each other hourly):
 *   source_key  `<uid>:start` (items) / `series-<uid>:slot` (series)
 *   condition   at_time target_field start_at (items) / recurrence_slot
 *               anchor start_at + rrule_ref recurrence_of (series),
 *               while notify=true, on_miss drop
 *   action      notify.create with {target.*} templates; open_path
 *               app-relative `tada/i/<ref>` (+ `@{slot}` for series)
 *
 * Existence + notify liveness are all the desktop maintains (the
 * evaluator re-derives fire times from live target state). The one
 * desktop-owned transition mirrors the importer: a converged upsert
 * reporting `cancelled` (Control's liveness auto-cancel of a muted
 * trigger) re-POSTs with a refs.tada.rearm generation bump — a
 * converged re-create cannot resurrect a cancelled row (Slice A
 * decision 5). Generations + last-known trigger uuids ride
 * app_local/trigger-dispatch/state.json.
 */

import type { Item } from '@tada/core'
import type { LocalStore } from '@memogarden/appkit'
import {
  itemSourceKey,
  itemTriggerPayload,
  seriesSourceKey,
  seriesTriggerPayload,
  TRIGGER_CREATOR,
} from '@memogarden/appkit'

/** Minimal fetch shape (appkit's http.FetchLike is not re-exported from
 *  the package index — kept local rather than widening appkit's surface). */
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

// Re-exports: the payload convention lives in appkit (one TS home; the
// python importer mirrors the values and both sides' tests pin them).
export { itemSourceKey, itemTriggerPayload, seriesSourceKey, seriesTriggerPayload, TRIGGER_CREATOR }

const PENDING_FILE = 'trigger-dispatch/pending.json'
const STATE_FILE = 'trigger-dispatch/state.json'

interface PendingEffect {
  kind: 'upsert' | 'cancel'
  uid: string
  isTemplate: boolean
  enqueued_at: string
}

interface TriggerStateEntry {
  uuid?: string
  rearm?: number
}

type TriggerState = Record<string, TriggerStateEntry>

export class TriggerDispatcher {
  private readonly localStore: LocalStore
  private readonly getConnection: () => Promise<string>
  private readonly getApiKey: () => Promise<string>
  private readonly fetchImpl: FetchLike
  private readonly log: (message: string) => void
  private chain: Promise<void> = Promise.resolve()

  constructor(opts: {
    localStore: LocalStore
    getConnection: () => Promise<string>
    getApiKey: () => Promise<string>
    log?: (message: string) => void
    fetch?: FetchLike
  }) {
    this.localStore = opts.localStore
    this.getConnection = opts.getConnection
    this.getApiKey = opts.getApiKey
    this.fetchImpl = opts.fetch ?? ((url, init) => globalThis.fetch(url, init))
    this.log = opts.log ?? (() => {})
  }

  // -- store hooks (the coupling points) -------------------------------------

  /** After a successful item/template application. Cancel on terminal
   *  state (completedAt / cancelled — the importer's cancel convention),
   *  upsert when notify is live, nothing on mute (silence rides the
   *  while clause — Control owns the liveness cancel). */
  async onPut(item: Item, isTemplate: boolean): Promise<void> {
    const terminal = Boolean(item.completedAt) || item.status === 'cancelled'
    if (terminal) {
      await this.enqueue({ kind: 'cancel', uid: item.uid, isTemplate })
    } else if (item.notify) {
      await this.enqueue({ kind: 'upsert', uid: item.uid, isTemplate })
    }
  }

  /** After a successful local delete (drained removals go through Core —
   *  the delete hook still fires for their local cache rows). */
  async onDelete(uid: string, isTemplate: boolean): Promise<void> {
    await this.enqueue({ kind: 'cancel', uid, isTemplate })
  }

  // -- queue -----------------------------------------------------------------

  private async enqueue(effect: Omit<PendingEffect, 'enqueued_at'>): Promise<void> {
    const pending = await this.readPending()
    const kept = pending.filter((p) => !(p.kind === effect.kind && p.uid === effect.uid))
    kept.push({ ...effect, enqueued_at: new Date().toISOString() })
    await this.localStore.writeAppLocalJson(PENDING_FILE, kept)
    this.flush() // backgrounded — the effect is already durable
  }

  private async readPending(): Promise<PendingEffect[]> {
    const raw = await this.localStore.readAppLocalJson<PendingEffect[]>(PENDING_FILE)
    return Array.isArray(raw) ? raw : []
  }

  private async readState(): Promise<TriggerState> {
    const raw = await this.localStore.readAppLocalJson<TriggerState>(STATE_FILE)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  }

  private async writeState(state: TriggerState): Promise<void> {
    await this.localStore.writeAppLocalJson(STATE_FILE, state)
  }

  // -- flush (idempotent, serialized; verb calls along the drain path) -------

  /** Flush pending effects. Called on every enqueue AND on every drain
   *  outcome (the controller wires it) — an effect whose target entity
   *  does not exist in Core yet stays queued for the next trigger. */
  flush(): Promise<void> {
    const run = this.chain.catch(() => {}).then(() => this._flush())
    this.chain = run.catch(() => {})
    return run
  }

  private async _flush(): Promise<void> {
    const pending = await this.readPending()
    if (pending.length === 0) return
    const remaining: PendingEffect[] = []
    for (const effect of pending) {
      try {
        const done =
          effect.kind === 'upsert'
            ? await this.applyUpsert(effect)
            : await this.applyCancel(effect)
        if (!done) remaining.push(effect)
      } catch (err) {
        remaining.push(effect) // transport/offline — retry on the next trigger
        this.log(`trigger ${effect.kind} ${effect.uid} deferred: ${messageOf(err)}`)
      }
    }
    await this.localStore.writeAppLocalJson(PENDING_FILE, remaining)
  }

  /** True = settled (drop from the queue); false = keep pending. */
  private async applyUpsert(effect: PendingEffect): Promise<boolean> {
    const target = await this.localStore.getGlobalUuid(effect.uid)
    if (!target) return false // undrained record — the trigger waits for its target
    const sourceKey = effect.isTemplate ? seriesSourceKey(effect.uid) : itemSourceKey(effect.uid)
    const base = effect.isTemplate
      ? seriesTriggerPayload(target)
      : itemTriggerPayload(target)
    const state = await this.readState()
    const entry = state[sourceKey] ?? {}
    const rearm = entry.rearm ?? 0
    const body: Record<string, unknown> = { ...base, source_key: sourceKey }
    if (rearm > 0) {
      // A generation bump once existed: keep sending it so post-re-arm
      // syncs converge on the same intent instead of flip-flopping refs.
      body.refs = { tada: { rearm: String(rearm) } }
    }
    let response = await this.postJson('/api/v1/triggers', body)
    if (response['idempotent'] === true && response['status'] === 'cancelled') {
      // Control's liveness auto-cancel — force the re-arm (a changed
      // payload merges + re-arms; Slice A decision 5).
      const bumped = rearm + 1
      response = await this.postJson('/api/v1/triggers', {
        ...base,
        refs: { tada: { rearm: String(bumped) } },
      })
      state[sourceKey] = { ...(entry ?? {}), rearm: bumped }
    } else {
      state[sourceKey] = { ...(entry ?? {}), rearm }
    }
    if (typeof response['uuid'] === 'string') {
      state[sourceKey] = { ...state[sourceKey], uuid: response['uuid'] }
    }
    await this.writeState(state)
    return true
  }

  /** True = settled; false = keep pending (transport only — terminal
   *  states converge). */
  private async applyCancel(effect: PendingEffect): Promise<boolean> {
    const sourceKey = effect.isTemplate ? seriesSourceKey(effect.uid) : itemSourceKey(effect.uid)
    const state = await this.readState()
    let uuid = state[sourceKey]?.uuid
    if (!uuid) {
      const found = await this.findTrigger(sourceKey)
      uuid = (found as { uuid?: unknown } | null)?.['uuid'] as string | undefined
      if (!uuid) {
        delete state[sourceKey]
        await this.writeState(state)
        return true // never armed (or already gone) — converged
      }
    }
    try {
      await this.postJson(`/api/v1/triggers/${uuid}/cancel`, {})
    } catch (err) {
      if (!isConvergedCancel(err)) throw err
    }
    delete state[sourceKey]
    await this.writeState(state)
    return true
  }

  /** The /mg query fallback for a ledger-lost cancel (the importer's
   *  convention: creator tada + the natural key). */
  private async findTrigger(sourceKey: string): Promise<unknown | null> {
    const body = {
      op: 'query',
      target_type: 'entity',
      filters: { _type: 'Trigger', creator: TRIGGER_CREATOR, source_key: sourceKey },
      count: 5,
      start_index: 0,
    }
    const result = await this.postJson('/mg', body)
    const rows = (result as { results?: unknown[] })['results']
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null
  }

  // -- wire ------------------------------------------------------------------

  private async postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
    const base = (await this.getConnection()).replace(/\/+$/, '')
    const apiKey = await this.getApiKey()
    if (!base || !apiKey) throw new Error('trigger dispatch: connection or key missing')
    const res = await this.fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, accept: 'application/json' },
      body: JSON.stringify(body),
    })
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
      // The /mg semantic envelope: {ok, result} — ok:false is a refusal
      // even over HTTP 200 (the dispatcher surfaces error classes with
      // non-route statuses); the result carries the rows.
      if (envelope['ok'] === false) {
        throw new TriggerHttpError(500, messageOf(envelope['error']))
      }
      return (envelope['result'] ?? {}) as Record<string, unknown>
    }
    return envelope
  }
}

export class TriggerHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(`HTTP ${status}: ${message}`)
    this.status = status
  }
}

/** Terminal-state convergences (the verbs' 409 already_cancelled and
 *  404 gone): never a retry-worthy failure. */
export function isConvergedCancel(err: unknown): boolean {
  return err instanceof TriggerHttpError && (err.status === 409 || err.status === 404)
}

function messageOf(err: unknown): string {
  if (err && typeof err === 'object') {
    const candidate = (err as { message?: unknown; error?: { message?: unknown } })
    if (typeof candidate['message'] === 'string') return candidate['message']
    if (typeof candidate['error']?.['message'] === 'string') {
      return candidate['error']['message'] as string
    }
  }
  return String(err)
}
