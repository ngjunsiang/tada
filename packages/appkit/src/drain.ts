/**
 * Drain client (client-platform spec §7.2–§7.5).
 *
 * One-way transfer: local JSON store → Core, after which drained records
 * become a read-only cache (§7.2). The store doubles as the outbox.
 *
 * Ordering of one `drainNow()` run:
 *   1. pre-flight — pinned `instance_id` verification (fail closed, §8.1);
 *   2. crash-resume — replay unacked `sent` batches first with their exact
 *      `batch_id` + records (idempotent on internal uuids server-side:
 *      `mapped` or `duplicate`, §7.5);
 *   3. remap-loss reconciliation — if acked drains exist but `remap.json`
 *      is missing/empty, re-derive mappings from the ack log and a
 *      Core-side lookup; nothing verifiable ⇒ fail closed (§7.4);
 *   4. pending records — topologically ordered (referenced before
 *      referencing, §7.3), chunked ≤ maxBatchSize (wire cap 1000,
 *      api/handlers/drain.py:73), collision-guarded, relation-remapped;
 *   5. per batch — fsync'd `sent` entry BEFORE the POST; on 200 persist
 *      `remap.json` FIRST, then the fsync'd `acked` entry.
 */

import { randomUUID } from 'node:crypto'

import {
  AppkitError,
  DrainCollisionError,
  PlatformHttpError,
  RemapReconciliationError,
} from './errors.js'
import { fetchJson, joinUrl, type FetchLike, defaultFetch } from './http.js'
import type { LocalStore } from './store.js'
import type {
  ConnectionRegistry,
} from './connection.js'
import type {
  DrainLogEntry,
  DrainRecord,
  DrainResponse,
  DrainResultStatus,
  DrainSummary,
  RemapTable,
  StoredEntityRecord,
} from './types.js'

/** Hard wire cap — `MAX_DRAIN_BATCH_RECORDS`, api/handlers/drain.py:73. */
export const MAX_DRAIN_BATCH_RECORDS = 1000

export interface PendingAmend {
  internal_uuid: string
  type: string
  payload: Record<string, unknown>
  client_updated_at?: string
}

export interface DrainNowOptions {
  /** Explicit amend queue; requires `allowAmend` on the client (§7.3 op:"amend"). */
  amends?: PendingAmend[]
}

export interface DrainClientOptions {
  store: LocalStore
  appId: string
  deviceLabel?: string
  getConnection: () => Promise<string>
  getApiKey: () => Promise<string>
  fetch?: FetchLike
  /** Periodic trigger interval (§7.2); startPeriodic defaults to this. */
  intervalMs?: number
  maxBatchSize?: number
  allowAmend?: boolean
  /**
   * Connection registry + slug: when both are set, every drain pre-flight
   * verifies the pinned instance_id against `GET /-/health` and fails
   * closed on mismatch (§8.1).
   */
  registry?: ConnectionRegistry
  slug?: string
  /** Core client for the §7.4 remap-loss reconciliation lookup. */
  core?: {
    query(opts: {
      target_type?: string
      type?: string | null
      filters?: Record<string, unknown> | null
      count?: number
      start_index?: number
    }): Promise<unknown>
  }
  onDrainComplete?: (summary: DrainSummary) => void
  onDrainError?: (err: unknown) => void
}

// ============================================================================
// Payload preparation
// ============================================================================

/** Strip the single `app_local` namespace from a payload copy (§6.2 — Core ignores it, we never send it). */
export function stripAppLocal(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'app_local') continue
    out[key] = value
  }
  return out
}

function relationTargets(payload: Record<string, unknown>): string[] {
  const relations = payload['relations']
  if (!Array.isArray(relations)) return []
  const targets: string[] = []
  for (const rel of relations) {
    if (rel !== null && typeof rel === 'object') {
      const target = (rel as Record<string, unknown>)['target']
      if (typeof target === 'string' && target) targets.push(target)
    }
  }
  return targets
}

function isCorePrefixed(uuid: string): boolean {
  return uuid.startsWith('core_')
}

/**
 * Collision guard (§7.3 + api/handlers/drain.py:132-143): the app may not
 * collide with the drain-owned `drain` provenance key or the
 * `refs.<app_id>` mapping key.
 */
export function assertNoPayloadCollision(
  internalUuid: string,
  payload: Record<string, unknown>,
  appId: string,
): void {
  if ('drain' in payload) {
    throw new DrainCollisionError(internalUuid, 'drain')
  }
  const refs = payload['refs']
  if (refs !== null && typeof refs === 'object' && !Array.isArray(refs)) {
    if (appId in (refs as Record<string, unknown>)) {
      throw new DrainCollisionError(internalUuid, `refs.${appId}`)
    }
  }
}

/**
 * Build one wire record from a stored record: strip `app_local`, enforce
 * the collision guard, and rewrite `payload.relations` targets via the
 * remap (§7.3). Targets that are neither in the remap nor in the local
 * store are OMITTED (orphan internal refs would defer the whole record on
 * Core forever); raw payload string fields stay untouched.
 */
export function toDrainRecord(
  stored: {
    internal_uuid: string
    type: string
    payload: Record<string, unknown>
    client_created_at?: string
    client_updated_at?: string
  },
  opts: { appId: string; remap: RemapTable; knownInternal: Set<string>; op: 'create' | 'amend' },
): DrainRecord {
  const payload = stripAppLocal(stored.payload)
  assertNoPayloadCollision(stored.internal_uuid, payload, opts.appId)

  const relations = payload['relations']
  if (Array.isArray(relations)) {
    const rewritten: Array<Record<string, unknown>> = []
    for (const rel of relations) {
      if (rel === null || typeof rel !== 'object') continue
      const entry = { ...(rel as Record<string, unknown>) }
      const target = entry['target']
      if (typeof target !== 'string' || !target) continue
      if (isCorePrefixed(target)) {
        rewritten.push(entry) // already global
      } else if (opts.remap[target]) {
        entry['target'] = opts.remap[target]
        rewritten.push(entry)
      } else if (opts.knownInternal.has(target)) {
        rewritten.push(entry) // pending in the same batch; dependency order resolves it
      }
      // else: orphan target — omit this relation entirely.
    }
    if (rewritten.length > 0) {
      payload['relations'] = rewritten
    } else {
      delete payload['relations']
    }
  }

  const record: DrainRecord = {
    internal_uuid: stored.internal_uuid,
    type: stored.type,
    op: opts.op,
    payload,
  }
  if (stored.client_created_at !== undefined) record.client_created_at = stored.client_created_at
  if (stored.client_updated_at !== undefined) record.client_updated_at = stored.client_updated_at
  return record
}

// ============================================================================
// Topological dependency ordering (§7.3)
// ============================================================================

function drainSortKey(rec: DrainRecord): [string, string] {
  return [rec.client_created_at ?? '', rec.internal_uuid]
}

function compareDrainRecords(a: DrainRecord, b: DrainRecord): number {
  const ka = drainSortKey(a)
  const kb = drainSortKey(b)
  if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1
  if (ka[1] !== kb[1]) return ka[1] < kb[1] ? -1 : 1
  return 0
}

/**
 * Kahn's algorithm with a deterministic tie-break by
 * `(client_created_at, internal_uuid)`. Referenced targets come before
 * referencing records. Cycles break deterministically (smallest key
 * first) so Core answers `deferred` for the cycle members instead of the
 * SDK crashing or livelocking.
 */
export function orderRecordsTopologically(records: DrainRecord[]): DrainRecord[] {
  const byUuid = new Map<string, DrainRecord>()
  for (const rec of records) byUuid.set(rec.internal_uuid, rec)

  // edges: target → dependents (target must come first)
  const dependents = new Map<string, Set<string>>()
  const indegree = new Map<string, number>()
  for (const rec of records) {
    if (!indegree.has(rec.internal_uuid)) indegree.set(rec.internal_uuid, 0)
  }
  for (const rec of records) {
    for (const target of relationTargets(rec.payload)) {
      if (target === rec.internal_uuid) continue // self-relation: no ordering edge
      if (!byUuid.has(target) || isCorePrefixed(target)) continue
      const seen = dependents.get(target) ?? new Set<string>()
      if (!seen.has(rec.internal_uuid)) {
        seen.add(rec.internal_uuid)
        dependents.set(target, seen)
        indegree.set(rec.internal_uuid, (indegree.get(rec.internal_uuid) ?? 0) + 1)
      }
    }
  }

  const ready: DrainRecord[] = records.filter((r) => (indegree.get(r.internal_uuid) ?? 0) === 0)
  const out: DrainRecord[] = []
  const emitted = new Set<string>()

  while (ready.length > 0) {
    ready.sort(compareDrainRecords)
    const next = ready.shift()!
    out.push(next)
    emitted.add(next.internal_uuid)
    for (const dep of dependents.get(next.internal_uuid) ?? []) {
      const d = indegree.get(dep) ?? 0
      if (d <= 1) {
        indegree.set(dep, 0)
        const depRec = byUuid.get(dep)
        if (depRec && !emitted.has(dep)) ready.push(depRec)
      } else {
        indegree.set(dep, d - 1)
      }
    }
  }

  if (out.length < records.length) {
    // Cycle: deterministic break — emit the remainder in sort-key order.
    const remaining = records
      .filter((r) => !emitted.has(r.internal_uuid))
      .sort(compareDrainRecords)
    out.push(...remaining)
  }
  return out
}

// ============================================================================
// The client
// ============================================================================

export class DrainClient {
  private readonly store: LocalStore
  readonly appId: string
  private readonly deviceLabel?: string
  private readonly getConnection: () => Promise<string>
  private readonly getApiKey: () => Promise<string>
  private readonly fetchImpl: FetchLike
  private readonly intervalMs: number
  /** Effective batch cap: min(configured, wire max 1000). */
  readonly maxBatchSize: number
  private readonly allowAmend: boolean
  private readonly registry?: ConnectionRegistry
  private readonly slug?: string
  private readonly core?: DrainClientOptions['core']
  private readonly onDrainComplete?: (summary: DrainSummary) => void
  private readonly onDrainError?: (err: unknown) => void

  private periodicTimer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<DrainSummary> | null = null

  constructor(opts: DrainClientOptions) {
    this.store = opts.store
    this.appId = opts.appId
    this.deviceLabel = opts.deviceLabel
    this.getConnection = opts.getConnection
    this.getApiKey = opts.getApiKey
    this.fetchImpl = opts.fetch ?? defaultFetch
    this.intervalMs = opts.intervalMs ?? 15 * 60 * 1000
    this.maxBatchSize = Math.min(opts.maxBatchSize ?? MAX_DRAIN_BATCH_RECORDS, MAX_DRAIN_BATCH_RECORDS)
    this.allowAmend = opts.allowAmend ?? false
    this.registry = opts.registry
    this.slug = opts.slug
    this.core = opts.core
    this.onDrainComplete = opts.onDrainComplete
    this.onDrainError = opts.onDrainError
  }

  // -- triggers (§7.2) --------------------------------------------------------

  /**
   * Manual + on-launch trigger. Concurrent calls share the in-flight run
   * (the store doubles as the outbox; nothing is lost by joining).
   */
  drainNow(opts: DrainNowOptions = {}): Promise<DrainSummary> {
    if (this.inFlight) return this.inFlight
    const run = this._drainNow(opts).catch((err) => {
      try {
        this.onDrainError?.(err)
      } catch {
        /* listener errors never mask the drain error */
      }
      throw err
    })
    this.inFlight = run.finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  /** Periodic trigger (§7.2): overlap-guarded, unref'd, never faster than the interval. */
  startPeriodic(intervalMs?: number): void {
    if (this.periodicTimer) return
    const ms = intervalMs ?? this.intervalMs
    this.periodicTimer = setInterval(() => {
      this.drainNow().catch(() => {
        /* reported via onDrainError */
      })
    }, ms)
    // Never hold the process open for the periodic sweep.
    this.periodicTimer.unref?.()
  }

  stopPeriodic(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer)
      this.periodicTimer = null
    }
  }

  // -- the run ---------------------------------------------------------------

  private async _drainNow(opts: DrainNowOptions): Promise<DrainSummary> {
    const instanceUrl = normalizeBase(await this.getConnection())
    const apiKey = await this.getApiKey()

    // 1. Pre-flight: pinned instance verification (§8.1) — fail closed
    //    BEFORE any drain traffic.
    if (this.registry && this.slug) {
      await this.registry.verifyPinnedInstance(this.slug, this.fetchImpl)
    }

    const summary: DrainSummary = {
      drained: 0,
      duplicates: 0,
      deferred: 0,
      rejected: [],
      batchesSent: 0,
      replayedBatches: 0,
    }

    // 2. Crash-resume (§7.5): replay every `sent` batch without a matching
    //    `acked` entry, re-using its exact batch_id and records.
    summary.replayedBatches = await this.replayUnackedBatches(instanceUrl, apiKey, summary)

    // 3. Remap-loss reconciliation (§7.4): acked drains + missing remap ⇒
    //    re-derive or fail closed (double-mint protection).
    await this.reconcileRemapLoss(instanceUrl, apiKey)

    // 4. Pending selection + amend queue.
    const remap = await this.store.getRemap()
    const stored = await this.store.listAllEntities()
    const knownInternal = new Set<string>(stored.map((r) => r.internal_uuid))

    const creates: DrainRecord[] = []
    for (const rec of stored) {
      if (remap[rec.internal_uuid]) continue // drained → read-only cache (§7.2)
      creates.push(toDrainRecord(rec, { appId: this.appId, remap, knownInternal, op: 'create' }))
    }

    const amends: DrainRecord[] = []
    if (opts.amends && opts.amends.length > 0) {
      if (!this.allowAmend) {
        throw new AppkitError(
          'drainNow amends were passed but allowAmend is false on this client',
          'amend_not_allowed',
        )
      }
      for (const amend of opts.amends) {
        if (!remap[amend.internal_uuid]) {
          // Amend-before-create is a Core-side reject (§7.3) — hold it
          // back; it rides the next run once its create drained.
          continue
        }
        amends.push(
          toDrainRecord(
            {
              internal_uuid: amend.internal_uuid,
              type: amend.type,
              payload: amend.payload,
              client_updated_at: amend.client_updated_at,
            },
            { appId: this.appId, remap, knownInternal, op: 'amend' },
          ),
        )
      }
    }

    // 5. Order, chunk, send.
    const ordered = orderRecordsTopologically([...creates, ...amends])
    for (const chunk of chunkArray(ordered, this.maxBatchSize)) {
      const batchId = randomUUID()
      await this.sendBatch(instanceUrl, apiKey, batchId, chunk, { summary })
    }

    try {
      this.onDrainComplete?.(summary)
    } catch {
      /* listener errors never fail the drain */
    }
    return summary
  }

  /** Replay unacked `sent` batches; returns how many were replayed. */
  private async replayUnackedBatches(
    instanceUrl: string,
    apiKey: string,
    summary: DrainSummary,
  ): Promise<number> {
    const log = await this.store.readDrainLog()
    const acked = new Set<string>()
    const sentOrder: string[] = []
    const sentById = new Map<string, DrainLogEntry>()
    for (const entry of log) {
      if (entry.state === 'acked') acked.add(entry.batch_id)
      else if (entry.state === 'sent' && !sentById.has(entry.batch_id)) {
        sentOrder.push(entry.batch_id)
        sentById.set(entry.batch_id, entry)
      }
    }
    let replayed = 0
    for (const batchId of sentOrder) {
      if (acked.has(batchId)) continue
      const entry = sentById.get(batchId)!
      if (!Array.isArray(entry.records) || entry.records.length === 0) continue
      await this.sendBatch(instanceUrl, apiKey, batchId, entry.records, {
        summary,
        // The original `sent` entry already stands for this batch_id — the
        // replay adds only the `acked` entry.
        logSent: false,
      })
      replayed++
    }
    return replayed
  }

  /**
   * §7.4: acked drains on record but `remap.json` missing/empty ⇒
   * re-derive from the ack log + Core-side lookup; nothing verifiable ⇒
   * fail closed rather than risk double-minting.
   */
  private async reconcileRemapLoss(instanceUrl: string, apiKey: string): Promise<void> {
    const log = await this.store.readDrainLog()
    const hasAcks = log.some((e) => e.state === 'acked')
    if (!hasAcks) return
    const remap = await this.store.getRemap()
    if (Object.keys(remap).length > 0) return

    const fromLog: RemapTable = {}
    for (const entry of log) {
      if (entry.state !== 'acked' || !Array.isArray(entry.results)) continue
      for (const result of entry.results) {
        if (result && result.internal_uuid && result.global_uuid) {
          fromLog[result.internal_uuid] = result.global_uuid
        }
      }
    }

    let mappings: RemapTable = { ...fromLog }
    if (this.core) {
      try {
        const fromCore = await this.lookupCoreMappings(instanceUrl, apiKey)
        mappings = { ...mappings, ...fromCore }
      } catch (cause) {
        if (Object.keys(fromLog).length === 0) {
          throw new RemapReconciliationError(
            `remap.json is lost, drain_log.ndjson carries acked batches but no ` +
              `derivable global uuids, and the Core-side lookup failed: ${
                cause instanceof Error ? cause.message : String(cause)
              }`,
          )
        }
        // Log-derived mappings are complete by construction (every acked
        // mapped/duplicate result carries its global uuid) — proceed.
      }
    }
    if (Object.keys(mappings).length === 0) {
      throw new RemapReconciliationError(
        'remap.json is lost and drain_log.ndjson acked batches carry no derivable mappings',
      )
    }
    await this.store.recordRemap(mappings)
  }

  /** Core-side reconciliation: paginate `POST /mg op:"query"` and read `refs.<app_id>`. */
  private async lookupCoreMappings(
    instanceUrl: string,
    apiKey: string,
  ): Promise<RemapTable> {
    if (!this.core) throw new AppkitError('no core client wired', 'core_not_wired')
    const out: RemapTable = {}
    const pageSize = 100
    let start = 0
    for (;;) {
      const result = (await this.core.query({
        target_type: 'entity',
        count: pageSize,
        start_index: start,
      })) as { results?: unknown[]; entities?: unknown[] }
      const list = Array.isArray(result?.results)
        ? result.results
        : Array.isArray(result?.entities)
          ? result.entities
          : []
      for (const item of list) {
        if (item === null || typeof item !== 'object') continue
        const ent = item as Record<string, unknown>
        const data =
          ent.data !== null && typeof ent.data === 'object'
            ? (ent.data as Record<string, unknown>)
            : ent
        const refs =
          data.refs !== null && typeof data.refs === 'object'
            ? (data.refs as Record<string, unknown>)
            : undefined
        const internal = refs?.[this.appId]
        const uuid = typeof ent.uuid === 'string' ? ent.uuid : undefined
        if (typeof internal === 'string' && internal && uuid) {
          out[internal] = uuid
        }
      }
      if (list.length < pageSize) break
      start += pageSize
    }
    return out
  }

  /**
   * Send one batch: fsync'd `sent` entry BEFORE the POST (§7.5); on 200
   * persist remap FIRST, then the fsync'd `acked` entry. Never treats
   * `duplicate` as an error. `summary` receives the tally (fresh sends
   * and crash-resume replays alike); replay batches keep their original
   * `batch_id`.
   */
  private async sendBatch(
    instanceUrl: string,
    apiKey: string,
    batchId: string,
    records: DrainRecord[],
    opts: { summary?: DrainSummary; logSent?: boolean } = {},
  ): Promise<DrainResultStatus[]> {
    const summary = opts.summary
    if (opts.logSent !== false) {
      await this.store.appendDrainLog({
        batch_id: batchId,
        state: 'sent',
        records,
        ts: new Date().toISOString(),
      })
    }

    const body = {
      app_id: this.appId,
      ...(this.deviceLabel ? { device_label: this.deviceLabel } : {}),
      batch_id: batchId,
      records,
    }
    const response: unknown = await fetchJson(
      this.fetchImpl,
      joinUrl(instanceUrl, '/mg/drain'),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
      },
    )

    const parsed = response as DrainResponse
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.results)
    ) {
      throw new PlatformHttpError(
        `drain response for batch ${batchId} is not a {batch_id, results} report (§7.3)`,
        { status: 200, url: joinUrl(instanceUrl, '/mg/drain') },
      )
    }
    const results = parsed.results

    // §7.4: persist the mapping BEFORE acknowledging the batch.
    const mappings: RemapTable = {}
    for (const result of results) {
      if (
        (result.status === 'mapped' || result.status === 'duplicate') &&
        result.global_uuid
      ) {
        mappings[result.internal_uuid] = result.global_uuid
      }
    }
    if (Object.keys(mappings).length > 0) {
      await this.store.recordRemap(mappings)
    }
    await this.store.appendDrainLog({
      batch_id: batchId,
      state: 'acked',
      results,
      ts: new Date().toISOString(),
    })

    if (summary) {
      summary.batchesSent++
      tallyResults(results, summary)
    }
    return results
  }
}

// ============================================================================
// Helpers
// ============================================================================

function normalizeBase(url: string): string {
  if (typeof url !== 'string' || !url.trim()) {
    throw new AppkitError('instance URL is empty', 'invalid_instance_url')
  }
  return url.replace(/\/+$/, '')
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function tallyResults(results: DrainResultStatus[], summary: DrainSummary): void {
  for (const result of results) {
    switch (result.status) {
      case 'mapped':
        summary.drained++
        break
      case 'duplicate':
        summary.duplicates++
        break
      case 'deferred':
        summary.deferred++
        break
      case 'rejected':
        summary.rejected.push({
          internal_uuid: result.internal_uuid,
          reason: result.reason ?? 'unknown reason',
        })
        break
    }
  }
}
