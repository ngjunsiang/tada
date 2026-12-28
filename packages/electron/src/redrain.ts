/**
 * The post-flip redrain queue (slice 5.1c C4; spec §7.2 Core-era flip,
 * §8 ruling 3 — "local write + queued redrain"): after the flip, an edit to
 * an already-drained record applies optimistically to the local §6 copy
 * (refreshDrainedCache) and queues a drain `amend` op so the next drain
 * trigger (launch / periodic / manual — all existing) converges Core.
 *
 * Since the conversion lane (2026-12-28, the retire translation), the same
 * queue also carries `retire` entries: a drained Task that NEWLY carries a
 * terminal verdict (done's completedAt, cancel's `status: 'cancelled'`)
 * ends by CONVERSION, not amendment — a Task never carries a terminal
 * status (task.yaml RESOLUTION) — so its queued op is a retire (empty
 * payload; the server supersedes; idempotent on replay via `duplicate`).
 * The queue is also how a conversion on a NOT-YET-DRAINED item survives:
 * the retire is parked here and takeAll() only releases it once the
 * create has a remap entry — retire-before-create would be a Core-side
 * reject, and dropping the hold-back would permanently lose the
 * conversion (the Task would stay live in Core).
 *
 * The queue persists at `<store root>/app_local/redrain-amends.json` (inside
 * the §6 root, §6.1) so a crash between the local apply and the drain loses
 * nothing: entries ride the next take(). The wire forms are appkit's
 * `PendingAmend` / `PendingRetire` — fed to the EXISTING app-key DrainClient
 * lane (`drainNow({amends, retires})`), which holds back any entry whose
 * mapping has not drained (entry-before-create protection) and topologically
 * orders the batch (facts before retires — the conversion ordering contract).
 *
 * Take/consume discipline (at-least-once; the 2026-12-28 review P1): a
 * taken entry stays on disk until its consuming run's OUTCOME is known —
 * the queue remembers taken entries in an in-memory in-flight hold while
 * the persisted file keeps them verbatim, and only a settled outcome
 * rewrites the file: `complete(batch)` after a run that drained the batch
 * (file-remove-on-success), `restore(batch)` after a thrown run or after
 * a run the caller only JOINED (another trigger's run never carried this
 * batch, so joining must not settle it). A kill anywhere before the
 * settlement re-loads the entries at boot and re-drains them — idempotent
 * server-side (full mirrors amend convergently; retires answer
 * `duplicate`) — so a lost retire (the resurrection defect) cannot happen.
 * A rejected entry inside a COMPLETED run is NOT restored (permanently
 * invalid payloads would loop forever; the rejection rides the
 * DrainSummary the controller already surfaces). Legacy persisted entries
 * (written before the conversion lane) carry no `kind` and load as
 * amends.
 */
import type { LocalStore, PendingAmend, PendingRetire } from '@memogarden/appkit'

export const REDRAIN_FILE = 'redrain-amends.json'

/** One entry pushed by the store: a full-mirror amend or a conversion retire. */
export type RedrainEntry = PendingAmend | PendingRetire

/** What one drain run consumes (taken from the queue). */
export interface RedrainBatch {
  amends: PendingAmend[]
  retires: PendingRetire[]
}

/**
 * The controller's lane onto the queue: take for a run, settle by the
 * run's outcome — complete after a run that drained the batch, restore
 * after a thrown run or a run the caller merely joined.
 */
export interface RedrainTakePort {
  takeAll(): Promise<RedrainBatch>
  complete(batch: RedrainBatch): Promise<void>
  restore(batch: RedrainBatch): Promise<void>
}

/** The store's lane onto the queue (push at mutation time). */
export interface RedrainPushPort {
  push(entry: RedrainEntry): Promise<void>
}

interface StoredEntry {
  kind: 'amend' | 'retire'
  internal_uuid: string
  type: string
  /** Amends carry the full mirror; retires persist `{}` for shape stability. */
  payload: Record<string, unknown>
  client_updated_at?: string
  queued_at: string
}

function isStoredEntry(e: unknown): e is StoredEntry {
  if (e === null || typeof e !== 'object') return false
  const r = e as Record<string, unknown>
  const kind = r['kind'] === 'retire' ? 'retire' : 'amend'
  if (typeof r['internal_uuid'] !== 'string' || r['internal_uuid'].length === 0) return false
  if (typeof r['type'] !== 'string' || r['type'].length === 0) return false
  if (kind === 'amend' && (r['payload'] === null || typeof r['payload'] !== 'object')) return false
  return true
}

function asStoredEntry(e: unknown): StoredEntry {
  const r = e as Record<string, unknown>
  const kind = r['kind'] === 'retire' ? 'retire' : 'amend'
  return {
    kind,
    internal_uuid: r['internal_uuid'] as string,
    type: r['type'] as string,
    payload: (kind === 'retire' ? {} : (r['payload'] as Record<string, unknown>)) ?? {},
    ...(r['client_updated_at'] !== undefined ? { client_updated_at: r['client_updated_at'] as string } : {}),
    queued_at: typeof r['queued_at'] === 'string' ? (r['queued_at'] as string) : new Date().toISOString(),
  }
}

export class RedrainAmendQueue {
  private readonly localStore: LocalStore
  private readonly appId: string
  /** Durable queue entries not currently owned by a drain run. */
  private pending: StoredEntry[] = []
  /** Entries handed out by takeAll() whose run has not settled yet — the
   *  durability set: they stay in the persisted file until complete()/
   *  restore() removes them (the review P1's at-least-once window). */
  private inFlight: StoredEntry[] = []

  constructor(opts: { localStore: LocalStore; appId: string }) {
    this.localStore = opts.localStore
    this.appId = opts.appId
  }

  /** Load the persisted queue (idempotent; called at boot before any drain).
   *  Entries a killed run left in flight fold back into the pending queue
   *  here — at-least-once re-drain (server verdicts are idempotent). */
  async load(): Promise<number> {
    const raw = await this.localStore.readAppLocalJson<unknown>(REDRAIN_FILE)
    if (raw === null || !Array.isArray(raw)) {
      this.pending = []
      return 0
    }
    this.pending = raw.filter(isStoredEntry).map(asStoredEntry)
    return this.pending.length
  }

  /** Queue a redrain entry (dedupe per record: the newest entry for a record
   *  REPLACES the queued one — a full-mirror amend carries the record's
   *  complete state, and a retire is the record's terminal verdict; a
   *  done/cancel after a queued edit supersedes it because the conversion's
   *  fact pair carries resolution-time content, while a post-conversion
   *  amend cannot occur — core freezes done/cancelled items). The dedupe
   *  also covers entries a run holds in flight: the run keeps draining its
   *  own taken copy, while the newer verdict becomes the durable one. */
  async push(entry: RedrainEntry): Promise<void> {
    const retire = !('payload' in entry)
    const fresh: StoredEntry = {
      kind: retire ? 'retire' : 'amend',
      internal_uuid: entry.internal_uuid,
      type: entry.type,
      payload: retire ? {} : ((entry as PendingAmend).payload ?? {}),
      ...(entry.client_updated_at !== undefined ? { client_updated_at: entry.client_updated_at } : {}),
      queued_at: new Date().toISOString(),
    }
    this.pending = [...this.pending.filter((e) => e.internal_uuid !== fresh.internal_uuid), fresh]
    this.inFlight = this.inFlight.filter((e) => e.internal_uuid !== fresh.internal_uuid)
    await this.persist()
  }

  /**
   * Drain the queue for a drain run. Memory-side: takeable entries move to
   * the in-flight hold; DISK-side: nothing is written — the taken entries
   * stay in the persisted file until the run settles (complete() on
   * success, restore() on throw/join), so a kill inside the whole
   * take→settle window re-loads and re-drains them (at-least-once; the
   * review P1's persist-on-take erased them instead).
   *
   * Retires whose record has no remap entry yet STAY queued: their create
   * must drain first (drainNow holds back a retire-before-create), and
   * unlike amends a dropped hold-back would permanently lose the
   * conversion — the hold never leaves the durable set. Amends keep the
   * exact PendingAmend semantics — taken wholesale; drainNow's own
   * hold-back remains defensive.
   */
  async takeAll(): Promise<RedrainBatch> {
    const remap = await this.localStore.getRemap()
    const amends: PendingAmend[] = []
    const retires: PendingRetire[] = []
    const kept: StoredEntry[] = []
    const taken: StoredEntry[] = []
    for (const e of this.pending) {
      if (e.kind === 'retire' && !remap[e.internal_uuid]) {
        kept.push(e)
        continue
      }
      taken.push(e)
      if (e.kind === 'retire') {
        retires.push({
          internal_uuid: e.internal_uuid,
          type: e.type,
          ...(e.client_updated_at !== undefined ? { client_updated_at: e.client_updated_at } : {}),
        })
      } else {
        amends.push({
          internal_uuid: e.internal_uuid,
          type: e.type,
          payload: e.payload,
          ...(e.client_updated_at !== undefined ? { client_updated_at: e.client_updated_at } : {}),
        })
      }
    }
    this.pending = kept
    this.inFlight = [...this.inFlight, ...taken]
    return { amends, retires }
  }

  /**
   * Settle a batch whose run drained successfully: the entries leave the
   * durability set and the persisted file is rewritten without them
   * (file-remove-on-success). Anything queued or held back since the take
   * survives.
   */
  async complete(batch: RedrainBatch): Promise<void> {
    if (batch.amends.length === 0 && batch.retires.length === 0) return
    const settled = new Set(batchUuids(batch))
    this.inFlight = this.inFlight.filter((e) => !settled.has(e.internal_uuid))
    await this.persist()
  }

  /** Put entries back after a failed (or never-carried — joined) run,
   *  preserving their queue order. */
  async restore(batch: RedrainBatch): Promise<void> {
    if (batch.amends.length === 0 && batch.retires.length === 0) return
    const settled = new Set(batchUuids(batch))
    this.inFlight = this.inFlight.filter((e) => !settled.has(e.internal_uuid))
    const queued_at = new Date().toISOString()
    const queued: StoredEntry[] = [
      ...batch.amends.map((a) => ({
        kind: 'amend' as const,
        internal_uuid: a.internal_uuid,
        type: a.type,
        payload: a.payload,
        ...(a.client_updated_at !== undefined ? { client_updated_at: a.client_updated_at } : {}),
        queued_at,
      })),
      ...batch.retires.map((r) => ({
        kind: 'retire' as const,
        internal_uuid: r.internal_uuid,
        type: r.type,
        payload: {},
        ...(r.client_updated_at !== undefined ? { client_updated_at: r.client_updated_at } : {}),
        queued_at,
      })),
    ]
    // New restores go behind anything queued since the take (each amend's
    // payload is a full mirror and each retire is an idempotent terminal
    // verdict, so ordering between them is not load-bearing) — but a
    // record pushed since the take keeps ITS entry: the queued verdict is
    // newer, and restoring the older full mirror behind it would drain
    // stale state after fresh.
    this.pending = [
      ...this.pending,
      ...queued.filter((q) => !this.pending.some((p) => p.internal_uuid === q.internal_uuid)),
    ]
    await this.persist()
  }

  /** Queue length NOT owned by a run (diagnostics — taken entries return
   *  via restore() or leave via complete(); the file always holds the
   *  full durability set either way). */
  get size(): number {
    return this.pending.length
  }

  /** The file mirrors the WHOLE durability set: pending + in-flight. A
   *  kill at any instant reloads exactly the entries whose run has not
   *  settled. */
  private async persist(): Promise<void> {
    await this.localStore.writeAppLocalJson(REDRAIN_FILE, [...this.pending, ...this.inFlight])
  }
}

/** Every internal uuid a batch carries (kind-agnostic — push may have
 *  flipped a record's amend into a retire mid-run; the uuid is the identity). */
function batchUuids(batch: RedrainBatch): string[] {
  return [...batch.amends.map((a) => a.internal_uuid), ...batch.retires.map((r) => r.internal_uuid)]
}
