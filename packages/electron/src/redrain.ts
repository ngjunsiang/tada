/**
 * The post-flip redrain amend queue (slice 5.1c C4; spec §7.2 Core-era flip,
 * §8 ruling 3 — "local write + queued redrain"): after the flip, an edit to
 * an already-drained record applies optimistically to the local §6 copy
 * (refreshDrainedCache) and queues a drain `amend` op so the next drain
 * trigger (launch / periodic / manual — all existing) converges Core.
 *
 * The queue persists at `<store root>/app_local/redrain-amends.json` (inside
 * the §6 root, §6.1) so a crash between the local apply and the drain loses
 * nothing: entries ride the next take(). The wire form is appkit's
 * `PendingAmend` — fed to the EXISTING app-key DrainClient lane
 * (`drainNow({amends})`, `allowAmend: true`), which holds back any amend
 * whose mapping has not drained (amend-before-create protection) and
 * topologically orders the batch.
 *
 * Take/consume discipline: `takeAll()` removes entries from memory only;
 * the CONSUMER restores them (restore()) when the drain run THREW — a
 * rejected amend inside a completed run is NOT restored (permanently
 * invalid payloads would loop forever; the rejection rides the DrainSummary
 * the controller already surfaces).
 */
import type { LocalStore, PendingAmend } from '@memogarden/appkit'

export const REDRAIN_FILE = 'redrain-amends.json'

interface StoredAmend {
  internal_uuid: string
  type: string
  payload: Record<string, unknown>
  client_updated_at?: string
  queued_at: string
}

export class RedrainAmendQueue {
  private readonly localStore: LocalStore
  private readonly appId: string
  private pending: StoredAmend[] = []

  constructor(opts: { localStore: LocalStore; appId: string }) {
    this.localStore = opts.localStore
    this.appId = opts.appId
  }

  /** Load the persisted queue (idempotent; called at boot before any drain). */
  async load(): Promise<number> {
    const raw = await this.localStore.readAppLocalJson<unknown>(REDRAIN_FILE)
    if (raw === null || !Array.isArray(raw)) {
      this.pending = []
      return 0
    }
    this.pending = raw
      .filter((e): e is StoredAmend => {
        if (e === null || typeof e !== 'object') return false
        const r = e as Record<string, unknown>
        return (
          typeof r['internal_uuid'] === 'string' &&
          r['internal_uuid'].length > 0 &&
          typeof r['type'] === 'string' &&
          r['payload'] !== null &&
          typeof r['payload'] === 'object'
        )
      })
      .map((e) => e as StoredAmend)
    return this.pending.length
  }

  /** Queue a redrain amend for an already-drained record (dedupe per record:
   *  a second edit of the same record before the next drain REPLACES the
   *  queued payload — the full-mirror amend carries the record's complete
   *  state, so the newest local copy is the only one worth sending). */
  async push(amend: PendingAmend): Promise<void> {
    this.pending = this.pending.filter((e) => e.internal_uuid !== amend.internal_uuid)
    this.pending.push({
      internal_uuid: amend.internal_uuid,
      type: amend.type,
      payload: amend.payload,
      ...(amend.client_updated_at !== undefined ? { client_updated_at: amend.client_updated_at } : {}),
      queued_at: new Date().toISOString(),
    })
    await this.persist()
  }

  /** Drain the queue for a drain run (memory only — call restore() on throw). */
  takeAll(): PendingAmend[] {
    const out = this.pending.map((e) => ({
      internal_uuid: e.internal_uuid,
      type: e.type,
      payload: e.payload,
      ...(e.client_updated_at !== undefined ? { client_updated_at: e.client_updated_at } : {}),
    }))
    this.pending = []
    return out
  }

  /** Put entries back after a failed run, preserving their queue order. */
  async restore(amends: PendingAmend[]): Promise<void> {
    if (amends.length === 0) return
    const queued = amends.map((a) => ({
      internal_uuid: a.internal_uuid,
      type: a.type,
      payload: a.payload,
      ...(a.client_updated_at !== undefined ? { client_updated_at: a.client_updated_at } : {}),
      queued_at: new Date().toISOString(),
    }))
    // New restores go behind anything queued since the take (each entry's
    // payload is a full mirror, so ordering between them is not load-bearing).
    this.pending = [...this.pending, ...queued]
    await this.persist()
  }

  /** Current queue length (diagnostics). */
  get size(): number {
    return this.pending.length
  }

  private async persist(): Promise<void> {
    await this.localStore.writeAppLocalJson(REDRAIN_FILE, this.pending)
  }
}
