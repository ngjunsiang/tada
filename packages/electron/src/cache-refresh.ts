/**
 * The post-flip cache-refresh re-pull (slice 5.1c C4; spec §7.2 Core-era
 * flip — "the post-flip cache-refresh re-pull is AUTHORIZED at the flip:
 * Core reads refresh local cached copies on launch/periodic cadance"; §8
 * ruling 3 cache semantics — optimistic local apply, Core truth, cache
 * refreshes from Core reads).
 *
 * Bulk re-pull of the REMAPPED records: `POST /mg op:"query"` per type
 * (Task, Recurrence), paged ≤100 (the api's QueryRequest cap), each row's
 * `data.refs.<app_id>` matched against the local remap. A matching row is
 * merged into the LOCAL §6 copy and applied through
 * `LocalStore.refreshDrainedCache`:
 *   - the local `app_local.raw` (the lossless legacy item carrier) is
 *     PRESERVED — the drain wire strips `app_local`, so Core's data can
 *     never restore it; the merge keeps the local carrier and overlays
 *     Core's canonical fields;
 *   - Core's drain-owned namespaces (`refs`, `drain`) are dropped — the §6
 *     payload must never carry them (the §7.3 collision guard would reject
 *     any later redrain);
 *   - records whose ref is NOT in the local remap are SKIPPED (counted) —
 *     v1 the desktop cache converges on records it already knows; adopting
 *     foreign records (another device's creates) is a documented follow-up.
 * Failures degrade to keep-local + log — a refresh failure never blocks
 * boot and never throws into the trigger's caller.
 */
import type { LocalStore, StoredEntityRecord } from '@memogarden/appkit'

export interface CacheRefreshOptions {
  localStore: LocalStore
  appId: string
  /** The entity types to re-pull (tada: Task, Recurrence). */
  entityTypes: string[]
  /** The `POST /mg op:"query"` lane (same shape as DrainClientOptions.core.query). */
  core: {
    query(opts: {
      target_type?: string
      type?: string | null
      filters?: Record<string, unknown> | null
      count?: number
      start_index?: number
    }): Promise<unknown>
  }
  /** Page size — capped at the api's 100/page limit. */
  pageSize?: number
  /** Progress/failure log sink (never thrown). */
  log?: (message: string) => void
}

export interface CacheRefreshSummary {
  /** Records merged into the local cache. */
  updated: number
  /** Core rows whose ref is not in the local remap (foreign records). */
  skippedForeign: number
  /** Remapped refs with no local entity file (cannot refresh what is not cached). */
  skippedMissing: number
  /** Rows dropped for contract breaches (no ref, non-object data). */
  skippedMalformed: number
  /** Type-level query failures (keep-local; surfaced, never thrown). */
  failures: string[]
}

const PAGE_CAP = 100

export class CacheRefresher {
  private readonly localStore: LocalStore
  readonly appId: string
  private readonly entityTypes: string[]
  private readonly core: CacheRefreshOptions['core']
  readonly pageSize: number
  private readonly log: (message: string) => void
  private inFlight: Promise<CacheRefreshSummary> | null = null

  constructor(opts: CacheRefreshOptions) {
    this.localStore = opts.localStore
    this.appId = opts.appId
    this.entityTypes = [...opts.entityTypes]
    this.core = opts.core
    this.pageSize = Math.min(opts.pageSize ?? PAGE_CAP, PAGE_CAP)
    this.log = opts.log ?? (() => {})
  }

  /** One bulk re-pull; concurrent calls share the in-flight run. */
  refresh(): Promise<CacheRefreshSummary> {
    if (this.inFlight) return this.inFlight
    const run = this._refresh().finally(() => {
      this.inFlight = null
    })
    this.inFlight = run
    return run
  }

  private async _refresh(): Promise<CacheRefreshSummary> {
    const summary: CacheRefreshSummary = {
      updated: 0,
      skippedForeign: 0,
      skippedMissing: 0,
      skippedMalformed: 0,
      failures: [],
    }
    const remap = await this.localStore.getRemap()
    for (const type of this.entityTypes) {
      let rows: Array<Record<string, unknown>>
      try {
        rows = await this.queryType(type)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        summary.failures.push(`${type}: ${message}`)
        this.log(`cache-refresh: ${type} query failed (keep-local) — ${message}`)
        continue
      }
      for (const row of rows) {
        const data = row['data']
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
          summary.skippedMalformed++
          continue
        }
        const refs = (data as Record<string, unknown>)['refs']
        const internal =
          refs !== null && typeof refs === 'object' && !Array.isArray(refs)
            ? (refs as Record<string, unknown>)[this.appId]
            : undefined
        if (typeof internal !== 'string' || internal.length === 0) {
          summary.skippedMalformed++
          continue
        }
        if (!remap[internal]) {
          summary.skippedForeign++
          continue
        }
        try {
          const existing = await this.localStore.getEntity(type, internal)
          if (!existing) {
            // A remap entry without a local entity file: nothing cached to
            // refresh (and a written payload would lack app_local.raw — the
            // desktop mapping fails closed on such records).
            summary.skippedMissing++
            continue
          }
          await this.applyRow(type, internal, existing, data as Record<string, unknown>)
          summary.updated++
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          summary.failures.push(`${type}/${internal}: ${message}`)
          this.log(`cache-refresh: ${type}/${internal} apply failed (keep-local) — ${message}`)
        }
      }
    }
    return summary
  }

  private async queryType(type: string): Promise<Array<Record<string, unknown>>> {
    const rows: Array<Record<string, unknown>> = []
    let startIndex = 0
    for (;;) {
      const result = (await this.core.query({
        target_type: 'entity',
        type,
        count: this.pageSize,
        start_index: startIndex,
      })) as { results?: unknown[]; entities?: unknown[] }
      const list = Array.isArray(result?.results)
        ? result.results
        : Array.isArray(result?.entities)
          ? result.entities
          : []
      for (const item of list) {
        if (item !== null && typeof item === 'object') rows.push(item as Record<string, unknown>)
      }
      // Never advance past a short page — and never above the api cap.
      if (list.length < this.pageSize) break
      startIndex += list.length
    }
    return rows
  }

  /** Merge one Core row into the local §6 copy (app_local preserved,
   *  drain-owned namespaces dropped) and apply via refreshDrainedCache. */
  private async applyRow(
    type: string,
    internal: string,
    existing: StoredEntityRecord,
    coreData: Record<string, unknown>,
  ): Promise<void> {
    const sanitized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(coreData)) {
      if (key === 'refs' || key === 'drain' || key === 'app_local') continue
      sanitized[key] = value
    }
    const record: StoredEntityRecord = {
      internal_uuid: internal,
      type,
      payload: { ...existing.payload, ...sanitized },
      client_created_at: existing.client_created_at,
      client_updated_at: existing.client_updated_at,
      revision: existing.revision,
    }
    await this.localStore.refreshDrainedCache(record)
  }
}
