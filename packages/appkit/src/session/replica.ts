/**
 * `CoreReplicaClient` — the `session` adapter's replica half
 * (client-platform spec §5.2, `provisional(2026-12-14)`).
 *
 * Hydrates and refreshes a browser-local replica from `/mg` queries —
 * entities for the app's types plus the Event/Note fact journal (the same
 * verbs readly/artilab webapps use) — keyed on GLOBAL uuids from birth:
 * entities `core_…`, facts `soil_…`. The webapp never sees internal uuids
 * or the desktop's remap; the one exception it may legitimately see is the
 * record's OWN client ref (`data.refs.<slug>` / `metadata.refs.<slug>`),
 * retained on the row so later edits can be addressed back to the
 * internal-uuid form when the record HAS a drain mapping (§5.2 outbox).
 *
 * Liveness is refresh-on-focus/visibility in v1 (no entity-change SSE
 * event exists — the `/mg/events` vocabulary is a closed frozenset): the
 * caller injects {@link RefreshTrigger}s (browser wiring in C4); each
 * trigger emission re-pulls. Paging respects the api's ≤100/page cap
 * (schemas/semantic.py `le=100` — a larger `count` 400s the whole pull).
 *
 * APP-AGNOSTIC, zero deps: transport (fetch + CSRF provider) and storage
 * (IndexedDB binding) are injected — appkit ships the logic, not the
 * drivers.
 */

import { AppkitError, PlatformHttpError } from '../errors.js'
import { postEnvelope, type FetchLike } from '../http.js'
import { MAX_QUERY_PAGE_RECORDS } from './limits.js'
import { resolveBaseUrl, sessionHeaders, sessionUrl } from './transport.js'
import type {
  RefreshTrigger,
  ReplicaChange,
  ReplicaChunk,
  ReplicaKind,
  ReplicaProbe,
  ReplicaProbeState,
  ReplicaRecord,
  ReplicaRefreshSummary,
  SessionClientOptionsBase,
} from './types.js'

export interface CoreReplicaClientOptions extends SessionClientOptionsBase {
  /** The app's entity types, e.g. `['Task', 'Recurrence']` (each paginated separately). */
  entityTypes: string[]
  /** Also hydrate the Event/Note fact journal (default true). */
  includeFacts?: boolean
  /**
   * Fact query filters. Default `{ 'metadata.source': appId }` — drained
   * facts carry `metadata.source === app_id` (importer shape, decision 12;
   * the drain lane preserves it).
   */
  factFilters?: Record<string, unknown>
  /** Page size — capped at the api's 100/page limit. Default 100. */
  pageSize?: number
  /** Focus/visibility triggers wired at construction (C4 wires the browser events; appkit stays headless). */
  refreshTriggers?: RefreshTrigger[]
  /** Trigger-emitted refresh failures (never thrown into the trigger's caller). */
  onRefreshError?: (err: unknown) => void
  /**
   * Per-page fetch timeout (the viewer lane's `AbortSignal.timeout(15_000)`
   * precedent, mg.ts). One hung connection must not stall a 100-page walk
   * forever. Default 15_000 ms.
   */
  pageTimeoutMs?: number
  /**
   * Bounded retries per page on TRANSIENT failures only (transport death,
   * 5xx, 429 — never 4xx validation, never an `ok:false` envelope). Default
   * 3 retries (4 attempts total), exponential backoff `base * 2^(n-1)`.
   */
  pageRetryAttempts?: number
  /** Retry backoff base in ms (default 1_000 → ~1s/2s/4s). Tests shrink it. */
  pageRetryBaseMs?: number
  /**
   * Fact-walk chunk persistence: `putReplicaRecords` flush every N pages
   * (default 10 ≈ 1000 facts per IndexedDB transaction) so a killed walk
   * leaves DURABLE progress instead of losing everything to the old
   * atomic-at-end apply. The remainder flushes at walk end.
   */
  factPersistPages?: number
}

/** The metadata key the last refresh stamp lives under. */
export const LAST_REFRESH_META_KEY = 'last-refresh-at'

export class CoreReplicaClient {
  readonly appId: string
  private readonly storage: CoreReplicaClientOptions['storage']
  private readonly fetchImpl: FetchLike
  private readonly getCsrfToken?: CoreReplicaClientOptions['getCsrfToken']
  private readonly baseUrl: CoreReplicaClientOptions['baseUrl']
  readonly entityTypes: string[]
  private readonly includeFacts: boolean
  private readonly factFilters: Record<string, unknown>
  /** Effective page cap: min(configured, api limit 100). */
  readonly pageSize: number
  private readonly onRefreshError?: (err: unknown) => void
  private readonly pageTimeoutMs: number
  private readonly pageRetryAttempts: number
  private readonly pageRetryBaseMs: number
  private readonly factPersistPages: number

  private readonly listeners = new Set<(change: ReplicaChange) => void>()
  private readonly unsubscribes: Array<() => void> = []
  private inFlight: Promise<ReplicaRefreshSummary> | null = null

  constructor(opts: CoreReplicaClientOptions) {
    if (!Array.isArray(opts.entityTypes) || opts.entityTypes.length === 0) {
      throw new AppkitError(
        'CoreReplicaClient requires at least one entity type to hydrate',
        'invalid_replica_config',
      )
    }
    this.appId = opts.appId
    this.storage = opts.storage
    this.fetchImpl = opts.fetch
    this.getCsrfToken = opts.getCsrfToken
    this.baseUrl = opts.baseUrl ?? ''
    this.entityTypes = [...opts.entityTypes]
    this.includeFacts = opts.includeFacts ?? true
    this.factFilters = opts.factFilters ?? { 'metadata.source': opts.appId }
    this.pageSize = Math.min(opts.pageSize ?? MAX_QUERY_PAGE_RECORDS, MAX_QUERY_PAGE_RECORDS)
    this.onRefreshError = opts.onRefreshError
    this.pageTimeoutMs = opts.pageTimeoutMs ?? 15_000
    this.pageRetryAttempts = opts.pageRetryAttempts ?? 3
    this.pageRetryBaseMs = opts.pageRetryBaseMs ?? 1_000
    this.factPersistPages = Math.max(1, opts.factPersistPages ?? 10)
    for (const trigger of opts.refreshTriggers ?? []) this.bindRefreshTrigger(trigger)
  }

  // -- liveness (§5.2 refresh-on-focus/visibility v1) -------------------------

  /** Subscribe a trigger; each emission fires a best-effort `refresh()`. Returns the unsubscribe fn. */
  bindRefreshTrigger(trigger: RefreshTrigger): () => void {
    const unsub = trigger.subscribe(() => {
      this.refresh().catch((err) => {
        try {
          this.onRefreshError?.(err)
        } catch {
          /* listener errors never mask the refresh error */
        }
      })
    })
    this.unsubscribes.push(unsub)
    return unsub
  }

  /** Unbind every trigger subscribed via the constructor / {@link bindRefreshTrigger}. */
  unbindAllTriggers(): void {
    for (const unsub of this.unsubscribes.splice(0)) unsub()
  }

  // -- hydrate / refresh (the same full re-pull) -------------------------------

  /**
   * Full re-pull: entities for each configured type, then the fact journal.
   * Rows are merged into storage keyed on their global uuids (replace by
   * uuid — Core is truth). A COMPLETED walk is the truth snapshot: global-
   * prefixed replica rows of a walked kind that the fresh answer omits are
   * DELETED from the replica (deletion reconciliation — absent = retired/
   * superseded/deleted in Core; the upsert-only v1 merge re-projected stale
   * rows forever, which is exactly how a forgotten series kept rendering).
   * Optimistic pending rows (client-minted uuids, never in a walk answer)
   * are never deletion candidates. A walk killed mid-flight deletes nothing
   * and stamps nothing — only the next completed walk converges. Concurrent
   * calls share the in-flight re-pull.
   *
   * UX-P8 progressive hydration: pass `{ onChunk }` to receive each durable
   * chunk ({@link ReplicaChunk}) AS THE WALK RUNS — entity chunks after each
   * type's storage put, fact chunks after each `factPersistPages` buffer
   * flush (and the final remainder flush). Every emitted record is already
   * durable in storage at emission time. A throwing consumer never fails the
   * walk: the error is counted into `summary.chunkApplyErrors` and the walk
   * continues. A joiner on an in-flight walk rides that walk bare (its
   * `onChunk` is dropped — the walk's chunks went to the first caller; the
   * joiner's end-of-walk read converges regardless).
   */
  refresh(opts: { onChunk?: (chunk: ReplicaChunk) => Promise<void> | void } = {}): Promise<ReplicaRefreshSummary> {
    if (this.inFlight) return this.inFlight
    const run = this._refresh(opts.onChunk).catch((err) => {
      this.inFlight = null
      throw err
    })
    this.inFlight = run.then(
      (summary) => {
        this.inFlight = null
        return summary
      },
      (err) => {
        throw err
      },
    )
    return this.inFlight
  }

  /** First hydration — the same full re-pull as {@link refresh}. */
  hydrate(): Promise<ReplicaRefreshSummary> {
    return this.refresh()
  }

  private async _refresh(onChunk?: (chunk: ReplicaChunk) => Promise<void> | void): Promise<ReplicaRefreshSummary> {
    const base = await resolveBaseUrl(this.baseUrl)
    const summary: ReplicaRefreshSummary = {
      entities: 0,
      facts: 0,
      skipped: 0,
      pages: 0,
      refreshedAt: new Date().toISOString(),
      deletedEntities: [],
      deletedFacts: [],
      chunkApplyErrors: 0,
    }

    for (const type of this.entityTypes) {
      const rows = await this.queryPages(base, { op: 'query', type }, summary)
      const records: ReplicaRecord[] = []
      for (const row of rows) {
        const record = this.rowToRecord(row, 'entity', summary)
        if (record) records.push(record)
      }
      await this.storage.putReplicaRecords(records)
      summary.entities += records.length
      // UX-P8: surface the type's put as a chunk — emitted AFTER the put
      // resolved, so every record is durable at emission time (non-empty
      // only: an all-skipped type has nothing for a consumer to apply).
      if (records.length > 0) {
        await this.emitChunk(onChunk, { kind: 'entity', type, records }, summary)
      }
      const walkedUuids = new Set<string>()
      for (const row of rows) {
        if (typeof row['uuid'] === 'string' && row['uuid']) walkedUuids.add(row['uuid'])
      }
      await this.deleteAbsentReplicaRows('entity', type, walkedUuids, summary)
    }

    if (this.includeFacts) {
      // Chunk-level persistence (P2): map + flush every `factPersistPages`
      // pages so a walk killed mid-fact-journal (the common death — 2 s/page
      // × 114 pages) leaves durable progress. The remainder flushes at walk
      // end; only a COMPLETED walk stamps + notifies (below). UX-P8: each
      // flush is also an onChunk emission (durable-at-emission).
      const buffer: ReplicaRecord[] = []
      const walkedFactUuids = new Set<string>()
      let pagesInChunk = 0
      const flushBuffer = async (): Promise<void> => {
        if (buffer.length === 0) return
        const chunkRecords = buffer.slice()
        await this.storage.putReplicaRecords(chunkRecords)
        summary.facts += chunkRecords.length
        buffer.length = 0
        await this.emitChunk(onChunk, { kind: 'fact', records: chunkRecords }, summary)
      }
      await this.queryPages(
        base,
        { op: 'query', target_type: 'fact', filters: this.factFilters },
        summary,
        {
          onPage: async (pageRows) => {
            for (const row of pageRows) {
              if (typeof row['uuid'] === 'string' && row['uuid']) walkedFactUuids.add(row['uuid'])
              const record = this.rowToRecord(row, 'fact', summary)
              if (record) buffer.push(record)
            }
            pagesInChunk++
            if (pagesInChunk >= this.factPersistPages) {
              pagesInChunk = 0
              await flushBuffer()
            }
          },
        },
      )
      await flushBuffer()
      await this.deleteAbsentReplicaRows('fact', null, walkedFactUuids, summary)
    }

    await this.storage.setMeta(LAST_REFRESH_META_KEY, summary.refreshedAt)
    // Coarse notification: subscribers re-read byType (a full re-pull can
    // touch thousands of rows; the exact-key form is for targeted writes).
    this.notify({ reason: 'refresh', keys: [] })
    return summary
  }

  /** One UX-P8 chunk emission. A throwing consumer is counted into
   *  `summary.chunkApplyErrors` and the walk CONTINUES: the chunk is already
   *  durable in the replica storage at emission time, so a UI-apply hiccup
   *  must not kill (or discard) a 4-minute walk — the next chunk (or the
   *  caller's end-of-walk apply) re-projects over it. */
  private async emitChunk(
    onChunk: ((chunk: ReplicaChunk) => Promise<void> | void) | undefined,
    chunk: ReplicaChunk,
    summary: ReplicaRefreshSummary,
  ): Promise<void> {
    if (!onChunk) return
    try {
      await onChunk(chunk)
    } catch {
      summary.chunkApplyErrors++
    }
  }

  /**
   * Deletion reconciliation (P1) — the completed walk's answer IS the truth
   * snapshot: replica rows of the walked kind that the answer omits are
   * retired/deleted in Core, so they leave the replica (and with it every
   * future `all()` projection). Global-prefix rows only — optimistic pending
   * rows (client-minted uuids) are never candidates; they survive until
   * their replay settles them. One batch delete per walk.
   */
  private async deleteAbsentReplicaRows(
    kind: ReplicaKind,
    type: string | null,
    walkedUuids: Set<string>,
    summary: ReplicaRefreshSummary,
  ): Promise<void> {
    const prefix = kind === 'entity' ? 'core_' : 'soil_'
    const existing = await this.storage.listReplicaRecords()
    const absent = existing.filter(
      (r) =>
        r.kind === kind &&
        r.uuid.startsWith(prefix) &&
        (type === null || r.type === type) &&
        !walkedUuids.has(r.uuid),
    )
    if (absent.length === 0) return
    await this.storage.deleteReplicaRecords(absent.map((r) => r.uuid))
    if (kind === 'entity') summary.deletedEntities.push(...absent)
    else summary.deletedFacts.push(...absent)
  }

  /**
   * Cheap freshness probe (P3, the readly pattern): ONE one-row query per
   * walked query — `{total, newestUuid}` catches additions and supersede-
   * and-replace (total unchanged, uuid new). Throws on failure; the caller
   * keeps its previous state (conservative) and retries next tick. A pure
   * in-place entity amend (uuid stable, total unchanged) is invisible here —
   * the sync-cursor delta (P4) is the fix; until then every flush path
   * forces a convergence walk by moving the probe's own stamp.
   */
  async probe(): Promise<ReplicaProbe> {
    const base = await resolveBaseUrl(this.baseUrl)
    const entities: Record<string, ReplicaProbeState> = {}
    for (const type of this.entityTypes) {
      entities[type] = await this.probeQuery(base, { op: 'query', type })
    }
    const probe: ReplicaProbe = { entities }
    if (this.includeFacts) {
      probe.facts = await this.probeQuery(base, {
        op: 'query',
        target_type: 'fact',
        filters: this.factFilters,
      })
    }
    return probe
  }

  /** One one-row probe query through the SAME timeout-guarded transport —
   *  but NO retries: the probe is the cheap liveness check; a transient
   *  failure throws and the caller's next tick re-probes (conservative keep-
   *  previous-state), while a WALK rides out the same hiccup with backoff
   *  because a discarded 4-minute walk is the thing P2 exists to prevent. */
  private async probeQuery(
    base: string,
    baseBody: { op: 'query'; type?: string; target_type?: string; filters?: Record<string, unknown> },
  ): Promise<ReplicaProbeState> {
    const page = await this.postQueryPage(base, baseBody, 1, 0, { retries: 0 })
    const rows = Array.isArray(page['results']) ? (page['results'] as unknown[]) : []
    const first = rows[0]
    const newestUuid =
      first !== null && typeof first === 'object' && typeof (first as Record<string, unknown>)['uuid'] === 'string'
        ? ((first as Record<string, unknown>)['uuid'] as string)
        : null
    return {
      total: typeof page['total'] === 'number' ? page['total'] : rows.length,
      newestUuid,
    }
  }

  /** Paginate one query until `total` is consumed — never above the page cap.
   *  `onPage` (optional) receives each page's rows as they land: the fact walk
   *  uses it for chunk-level persistence (durable progress under a killed
   *  walk). Per-page transport: `AbortSignal.timeout` + bounded transient
   *  retries (a 33 s heartbeat-contention 500 or one hung connection must
   *  never discard a 4-minute walk again). */
  private async queryPages(
    base: string,
    baseBody: { op: 'query'; type?: string; target_type?: string; filters?: Record<string, unknown> },
    summary: ReplicaRefreshSummary,
    opts: { onPage?: (rows: Record<string, unknown>[]) => Promise<void> | void } = {},
  ): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = []
    let startIndex = 0
    for (;;) {
      const page = await this.postQueryPage(base, baseBody, this.pageSize, startIndex)
      const pageRows = Array.isArray(page['results']) ? (page['results'] as unknown[]) : []
      const collected: Record<string, unknown>[] = []
      for (const row of pageRows) {
        if (row !== null && typeof row === 'object') collected.push(row as Record<string, unknown>)
        else summary.skipped++
      }
      rows.push(...collected)
      summary.pages++
      if (opts.onPage) await opts.onPage(collected)
      const total = typeof page['total'] === 'number' ? page['total'] : rows.length
      startIndex += pageRows.length
      if (pageRows.length === 0 || startIndex >= total) break
    }
    return rows
  }

  /** One resilient /mg query page: timeout signal + bounded retries on
   *  transient failures (transport death status 0, 5xx, 429 — never 4xx
   *  validation, never an `ok:false` envelope, never a 401 verdict). */
  private async postQueryPage(
    base: string,
    baseBody: { op: 'query'; type?: string; target_type?: string; filters?: Record<string, unknown> },
    count: number,
    startIndex: number,
    opts: { retries?: number } = {},
  ): Promise<Record<string, unknown>> {
    const url = sessionUrl(base, '/mg')
    const maxRetries = opts.retries ?? this.pageRetryAttempts
    let attempt = 0
    for (;;) {
      try {
        const envelope = await postEnvelope(
          this.fetchImpl,
          url,
          { ...baseBody, count, start_index: startIndex },
          await sessionHeaders(this.getCsrfToken),
          { signal: AbortSignal.timeout(this.pageTimeoutMs) },
        )
        const result = envelope['result']
        if (result === null || typeof result !== 'object' || Array.isArray(result)) {
          throw new PlatformHttpError(
            `/mg query result is not a {results, total, start_index, count} page (got ${typeof result})`,
            { status: 200, url },
          )
        }
        return result as Record<string, unknown>
      } catch (err) {
        if (attempt >= maxRetries || !isTransientPageFailure(err)) throw err
        attempt++
        await new Promise((resolve) => setTimeout(resolve, this.pageRetryBaseMs * 2 ** (attempt - 1)))
      }
    }
  }

  /** Normalize one Core row; contract breaches are skipped and counted, never invented. */
  private rowToRecord(
    row: Record<string, unknown>,
    kind: ReplicaKind,
    summary: ReplicaRefreshSummary,
  ): ReplicaRecord | null {
    const uuid = row['uuid']
    const data = row['data']
    if (typeof uuid !== 'string' || uuid.length === 0 || data === null || typeof data !== 'object' || Array.isArray(data)) {
      summary.skipped++
      return null
    }
    const requiredPrefix = kind === 'entity' ? 'core_' : 'soil_'
    if (!uuid.startsWith(requiredPrefix)) {
      // A non-global (or wrong-plane) uuid would leak internal ids into the
      // webapp's key space (§5.2: keyed on global uuids FROM BIRTH) — skip
      // the row and surface the breach via summary.skipped.
      summary.skipped++
      return null
    }
    const metadata = row['metadata']
    const metadataObj = refMapOf(metadata)
    const dataObj = data as Record<string, unknown>
    const refs = kind === 'entity' ? refMapOf(dataObj['refs']) : refMapOf(metadataObj?.['refs'])
    const clientRef = refs?.[this.appId]
    const record: ReplicaRecord = {
      uuid,
      kind,
      type: typeof row['type'] === 'string' ? row['type'] : kind,
      data: dataObj,
      metadata: metadataObj,
      created_at: typeof row['created_at'] === 'string' ? row['created_at'] : null,
      updated_at: typeof row['updated_at'] === 'string' ? row['updated_at'] : null,
    }
    if (kind === 'fact') {
      record.canonical_at = typeof row['canonical_at'] === 'string' ? row['canonical_at'] : null
    }
    if (typeof clientRef === 'string' && clientRef) record.client_ref = clientRef
    return record
  }

  // -- read model -------------------------------------------------------------

  async get(uuid: string): Promise<ReplicaRecord | null> {
    return this.storage.getReplicaRecord(uuid)
  }

  /** All rows of one type (sorted by uuid for deterministic reads). */
  async byType(type: string): Promise<ReplicaRecord[]> {
    const all = await this.storage.listReplicaRecords()
    return all.filter((r) => r.type === type).sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0))
  }

  /** Every replica row (entities + facts + optimistic pending rows). */
  async all(): Promise<ReplicaRecord[]> {
    return this.storage.listReplicaRecords()
  }

  /**
   * The row carrying a given client ref (the drain-mapping internal uuid),
   * if any — the re-bind after an optimistic create maps to its global.
   * Storage-level scan in v1 (the IDB binding may add a ref index later).
   */
  async getByClientRef(clientRef: string): Promise<ReplicaRecord | null> {
    const all = await this.storage.listReplicaRecords()
    return all.find((r) => r.client_ref === clientRef) ?? null
  }

  async lastRefreshAt(): Promise<string | null> {
    const value = await this.storage.getMeta(LAST_REFRESH_META_KEY)
    return typeof value === 'string' ? value : null
  }

  // -- subscribe + notify -------------------------------------------------------

  /** Subscribe to replica changes; returns the unsubscribe fn. */
  subscribe(handler: (change: ReplicaChange) => void): () => void {
    this.listeners.add(handler)
    return () => this.listeners.delete(handler)
  }

  /**
   * Fire subscribers. The outbox's result feedback reaches listeners
   * through here — wire `outbox`'s `onReplicaChange` to this method in
   * composition (C4 / tests).
   */
  notify(change: ReplicaChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(change)
      } catch {
        /* listener errors never break the write path */
      }
    }
  }
}

function refMapOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/**
 * Transient page failures worth a retry: transport death (fetchJson wraps
 * every throw — timeout abort included — into a status-0 PlatformHttpError),
 * a 429, or a 5xx (tonight's 33 s heartbeat-contention 500). Everything else
 * is verdict-shaped: 4xx validation, a 401 session death, an `ok:false`
 * envelope (status 200) — retrying would only replay the same rejection.
 */
function isTransientPageFailure(err: unknown): boolean {
  if (!(err instanceof PlatformHttpError)) return false
  const status = (err as { status?: unknown }).status
  return status === 0 || status === 429 || (typeof status === 'number' && status >= 500)
}
