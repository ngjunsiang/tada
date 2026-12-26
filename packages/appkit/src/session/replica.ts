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
 * Liveness triggers are INJECTED ({@link RefreshTrigger}s — browser
 * wiring in C4; each trigger emission re-pulls): focus/visibility in v1,
 * and since P6 the entity-change SSE push
 * ({@link SessionEventStream} — `/mg/events` entity_changed /
 * fact_changed notifications) — the host wires each notification to a
 * trigger emission, so server push drives convergence in seconds while
 * the interval tick stays the liveness fallback. Paging respects the
 * api's ≤100/page cap (schemas/semantic.py `le=100` — a larger `count`
 * 400s the whole pull).
 *
 * P4 delta walks restore "pull cost ∝ change, not history": the delta
 * itself is the probe — {@link CoreReplicaClient.probeDelta} issues ONE
 * count-1 delta query per WALKED QUERY (one per entity type + the fact
 * plane; `since_seq` = the caller's per-plane cursor; the api's §6(a)
 * empty-range fast path answers a quiet query from one MAX lookup, a
 * changed query's answer IS the pull's first page) and
 * {@link CoreReplicaClient.refreshDelta} walks only the range since the
 * caller's per-plane cursors — results upsert, the `vanished` drop list is
 * deleted, and the FULL walk stays the cold-start path (no stamp,
 * epoch-mismatched cursor, or the safety valve). Every read carries
 * `bypass_semantic_api: true` — the audit wrapper's own writes must never
 * seed the cursor's change feed.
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
  ReplicaDeltaCursors,
  ReplicaDeltaFirstPage,
  ReplicaDeltaProbe,
  ReplicaDeltaProbeAnswer,
  ReplicaDeltaSummary,
  ReplicaKind,
  ReplicaProbe,
  ReplicaProbeState,
  ReplicaRecord,
  ReplicaRefreshSummary,
  ReplicaWalkTotals,
  SessionClientOptionsBase,
} from './types.js'

/** The /mg query body the walker composes (`since_seq` rides only on delta
 *  requests — the full walk stays byte-compatible with the legacy api). */
type MgQueryBody = {
  op: 'query'
  type?: string
  target_type?: string
  filters?: Record<string, unknown>
  since_seq?: number
}

/**
 * The full walk's stamp source ({@link CoreReplicaClient.seqCursors}): a
 * delta query whose `since_seq` sits beyond every possible row rides the
 * api's empty-range fast path — `{results: [], vanished: [], next_seq:
 * MAX(seq)}` without touching entity/item. 2^53-1 keeps the JSON number
 * exact end to end and is unreachably far above any real change_log seq
 * (SQLite INTEGER PRIMARY KEY tops out at 2^63-1, but a log that long is
 * not a thing).
 */
const DELTA_PROBE_SENTINEL = Number.MAX_SAFE_INTEGER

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
  /** The single shared walk slot: whichever walk (full or delta) is running. */
  private inFlight: Promise<ReplicaRefreshSummary> | null = null
  /** Non-null while the shared slot runs a DELTA walk (joiners share it). */
  private inFlightDelta: Promise<ReplicaDeltaSummary> | null = null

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
    const run = this._refresh(opts.onChunk)
    this.inFlight = run // a delta summary IS a refresh summary structurally
    this.inFlightDelta = null // a full walk owns the slot
    return run.then(
      (summary) => {
        this.inFlight = null
        this.inFlightDelta = null
        return summary
      },
      (err) => {
        this.inFlight = null
        this.inFlightDelta = null
        throw err
      },
    )
  }

  /** First hydration — the same full re-pull as {@link refresh}. */
  hydrate(): Promise<ReplicaRefreshSummary> {
    return this.refresh()
  }

  /**
   * Delta refresh (P4, the sync-cursor pull): walk ONLY the change_log
   * range since the caller's per-plane cursors and apply the answer
   * incrementally — `results` upsert through the same storage put + chunk
   * emissions as the full walk, `vanished` DELETEd from the replica
   * (prefix-guarded like the full walk's deletion reconciliation:
   * global-prefix rows only, optimistic pending rows never candidates).
   * Reuses the chunk/timeout/retry machinery verbatim; per walked query the
   * requests are `{…baseBody, since_seq, count}` pages.
   *
   * `opts.firstPages` fuses the probe with the pull (delta-as-probe): the
   * per-type count-1 answers {@link probeDelta} already fetched are
   * consumed as each walked query's first page (`firstPages.entities[type]`
   * for each entity type, `firstPages.fact` for the fact plane — quiet
   * queries consume an empty page and walk nothing further; changed queries
   * continue from row 1 at the page size) — no repeated first fetch.
   *
   * Safety valve: when a walked query's FIRST page announces an answer
   * (results total + vanished) larger than HALF the query's live-row total
   * (`opts.totals` — stamped by the last full walk; the delta-as-probe world
   * has no per-tick probe totals), the cursor era is presumed lost and a
   * FULL walk runs instead — returned as `mode: 'full'` with `nextSeq` =
   * the pre-fallback-walk seq harvest ({@link seqCursors}, taken BEFORE the
   * fallback walk's first page for the mid-walk-write safety argument);
   * the caller stamps its cursors from it. Unknown totals → no valve.
   *
   * Concurrency shares the full walk's single slot: a delta joining a delta
   * rides it; a delta joining a full walk gets the full summary wrapped
   * into the delta contract (`mode: 'full'`, no harvest — the caller has no
   * pre-walk cursor for a walk it did not start); a full `refresh()` joining
   * either gets its summary as-is.
   */
  async refreshDelta(
    sinceSeq: ReplicaDeltaCursors,
    opts: {
      onChunk?: (chunk: ReplicaChunk) => Promise<void> | void
      totals?: ReplicaWalkTotals
      firstPages?: { entities?: Record<string, DeltaFirstPage>; fact?: DeltaFirstPage }
    } = {},
  ): Promise<ReplicaDeltaSummary> {
    if (this.inFlight) {
      if (this.inFlightDelta) return this.inFlightDelta
      return this.inFlight.then((summary) => this.deltaSummaryOfFullWalk(summary, {}))
    }
    const run = this._refreshDelta(sinceSeq, opts)
    // Both slots hold the SAME promise (a delta summary is structurally a
    // refresh summary), so a rejected walk has every observer attached — no
    // dangling derived chain, no unhandledRejection.
    this.inFlightDelta = run
    this.inFlight = run
    try {
      return await run
    } finally {
      this.inFlight = null
      this.inFlightDelta = null
    }
  }

  private deltaSummaryOfFullWalk(summary: ReplicaRefreshSummary, seq: ReplicaDeltaCursors): ReplicaDeltaSummary {
    return { ...summary, mode: 'full', applied: summary.entities + summary.facts, vanished: 0, nextSeq: seq }
  }

  private async _refreshDelta(
    sinceSeq: ReplicaDeltaCursors,
    opts: {
      onChunk?: (chunk: ReplicaChunk) => Promise<void> | void
      totals?: ReplicaWalkTotals
      firstPages?: { entities?: Record<string, DeltaFirstPage>; fact?: DeltaFirstPage }
    },
  ): Promise<ReplicaDeltaSummary> {
    const base = await resolveBaseUrl(this.baseUrl)
    const summary: ReplicaDeltaSummary = {
      mode: 'delta',
      entities: 0,
      facts: 0,
      skipped: 0,
      pages: 0,
      refreshedAt: new Date().toISOString(),
      deletedEntities: [],
      deletedFacts: [],
      chunkApplyErrors: 0,
      applied: 0,
      vanished: 0,
      nextSeq: {},
    }

    for (const type of this.entityTypes) {
      if (sinceSeq.entity === undefined) break // plane without a cursor is not walked
      let walk: DeltaPageWalk
      try {
        walk = await this.queryDeltaPages(
          base,
          { op: 'query', type },
          sinceSeq.entity,
          'entity',
          summary,
          {
            firstPage: opts.firstPages?.entities?.[type],
            onFirstPage: (page) =>
              this.assertValve(page, probeTotalOfEntity(opts.totals, type)),
          },
        )
      } catch (err) {
        if (err instanceof DeltaValveTripped) return this.runFullWalkFallback(opts.onChunk)
        throw err
      }
      const records: ReplicaRecord[] = []
      for (const row of walk.rows) {
        const record = this.rowToRecord(row, 'entity', summary)
        if (record) records.push(record)
      }
      await this.storage.putReplicaRecords(records)
      summary.entities += records.length
      summary.applied += records.length
      if (records.length > 0) {
        await this.emitChunk(opts.onChunk, { kind: 'entity', type, records }, summary)
      }
      await this.deleteVanishedReplicaRows('entity', type, walk.vanished, summary)
    }

    if (this.includeFacts && sinceSeq.fact !== undefined) {
      // The full walk's chunk-level persistence (P2), verbatim: buffered
      // fact rows flush every `factPersistPages` pages, each flush is a
      // durable put + a chunk emission.
      const buffer: ReplicaRecord[] = []
      let pagesInChunk = 0
      const flushBuffer = async (): Promise<void> => {
        if (buffer.length === 0) return
        const chunkRecords = buffer.slice()
        await this.storage.putReplicaRecords(chunkRecords)
        summary.facts += chunkRecords.length
        summary.applied += chunkRecords.length
        buffer.length = 0
        await this.emitChunk(opts.onChunk, { kind: 'fact', records: chunkRecords }, summary)
      }
      let walk: DeltaPageWalk
      try {
        walk = await this.queryDeltaPages(
          base,
          { op: 'query', target_type: 'fact', filters: this.factFilters },
          sinceSeq.fact,
          'fact',
          summary,
          {
            firstPage: opts.firstPages?.fact,
            onFirstPage: (page) => this.assertValve(page, opts.totals?.facts ?? null),
            onPage: async (pageRows) => {
              for (const row of pageRows) {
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
      } catch (err) {
        if (err instanceof DeltaValveTripped) return this.runFullWalkFallback(opts.onChunk)
        throw err
      }
      await flushBuffer()
      await this.deleteVanishedReplicaRows('fact', null, walk.vanished, summary)
    }

    // A completed delta stamps the refresh time like a completed walk: the
    // replica converged with Core as of `refreshedAt` (a killed delta has
    // already thrown before this line and stamps nothing).
    await this.storage.setMeta(LAST_REFRESH_META_KEY, summary.refreshedAt)
    this.notify({ reason: 'refresh', keys: [] })
    return summary
  }

  /** The valve's fallback: harvest the seq cursors FIRST (they must predate
   *  the fallback walk's first page — see {@link seqCursors}), then converge
   *  through a complete full walk (the cold-start path). Returned in the
   *  delta contract's 'full' shape with `nextSeq` = the harvest for the
   *  caller's stamp; a failed harvest leaves it empty (the caller stamps
   *  nothing and the next tick full-walks again — conservative). */
  private async runFullWalkFallback(
    onChunk: ((chunk: ReplicaChunk) => Promise<void> | void) | undefined,
  ): Promise<ReplicaDeltaSummary> {
    let seq: ReplicaDeltaCursors = {}
    try {
      seq = await this.seqCursors()
    } catch {
      /* the harvest must not block the convergence walk */
    }
    const full = await this._refresh(onChunk)
    return this.deltaSummaryOfFullWalk(full, seq)
  }

  /**
   * The delta twin of {@link deleteAbsentReplicaRows}: Core NAMED these
   * uuids gone (the delta answer's `vanished` drop list, filter-scoped to
   * the walked query). The same guards as absence reconciliation —
   * global-prefix rows only (optimistic pending rows are never candidates),
   * scoped to the walked kind/type — but the uuids come from the answer
   * rather than absence, so a uuid the replica never held is simply not in
   * the batch.
   */
  private async deleteVanishedReplicaRows(
    kind: ReplicaKind,
    type: string | null,
    vanished: string[],
    summary: ReplicaDeltaSummary,
  ): Promise<void> {
    summary.vanished += vanished.length
    if (vanished.length === 0) return
    const prefix = kind === 'entity' ? 'core_' : 'soil_'
    const dropped = new Set(vanished)
    const existing = await this.storage.listReplicaRecords()
    const matches = existing.filter(
      (r) =>
        r.kind === kind &&
        r.uuid.startsWith(prefix) &&
        (type === null || r.type === type) &&
        dropped.has(r.uuid),
    )
    if (matches.length === 0) return
    await this.storage.deleteReplicaRecords(matches.map((r) => r.uuid))
    if (kind === 'entity') summary.deletedEntities.push(...matches)
    else summary.deletedFacts.push(...matches)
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
      totals: { entities: {} },
    }

    for (const type of this.entityTypes) {
      const { rows, lastTotal } = await this.queryPages(base, { op: 'query', type }, summary)
      summary.totals!.entities[type] = lastTotal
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
      const factWalk = await this.queryPages(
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
      summary.totals!.facts = factWalk.lastTotal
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
   * keeps its previous state (conservative) and retries next tick.
   *
   * P4 note: this is the LEGACY-API FALLBACK liveness gate only. A delta-
   * capable api is probed by {@link probeDelta} instead — the delta itself
   * is the probe (a legacy answer never echoes `next_seq`, so it can never
   * read as quiet; without this gate a rolled-back api would full-walk on
   * every tick).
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

  /**
   * Delta-as-probe (P4): ONE one-row delta query per WALKED QUERY —
   * `{…queryBody, since_seq: <the caller's plane cursor>, count: 1}` — one
   * per ENTITY TYPE plus the fact plane. Per-type is load-bearing (billy's
   * design delta #1, ngjunsiang/tada#2): the api echoes `next_seq` at the
   * PLANE's MAX(seq) but scopes `results`/`vanished` to the query's type
   * filter, so a probe answering for the whole entity plane from the first
   * type's query alone reads a non-first-type in-place amend as quiet and
   * stamps the plane cursor past it (the resurrection class — the device
   * stays stale until a forced full walk). The entity plane reads quiet
   * only when EVERY type's answer is quiet; a quiet tick's plane stamp is
   * the MINIMUM echo across the types (a write landing mid-scan moves the
   * plane MAX between probes — the walk's MIN-across-pages rule).
   *
   * The api's §6(a) empty-range fast path answers a quiet query with
   * `{results: [], vanished: [], next_seq: MAX}` (one MAX lookup, no
   * entity/item touch), and a changed query's answer IS the delta pull's
   * first page for that type (feed it back through `refreshDelta`'s
   * `firstPages.entities[type]` — the pull continues from it, count
   * reverting to the page size). Every write (in-place entity amends
   * included) moves the plane's change_log, so the probe catches everything
   * the P3 totals/newestUuid pair caught plus the amends, at
   * `entityTypes.length + 1` queries per tick.
   *
   * Same no-retry posture as {@link probe}: a transient failure throws and
   * the caller's next tick re-probes (conservative keep-previous-state).
   * An answer with `nextSeq: null` (no echo) means the api did NOT honor
   * the delta contract (legacy shape) — the caller falls back to
   * {@link probe} + its stamp.
   */
  async probeDelta(cursors: ReplicaDeltaCursors): Promise<ReplicaDeltaProbe> {
    const base = await resolveBaseUrl(this.baseUrl)
    const entities: Record<string, ReplicaDeltaProbeAnswer> = {}
    for (const type of this.entityTypes) {
      entities[type] = await this.probeDeltaPlane(base, { op: 'query', type }, cursors.entity)
    }
    const probe: ReplicaDeltaProbe = { entities }
    if (this.includeFacts) {
      probe.fact = await this.probeDeltaPlane(
        base,
        { op: 'query', target_type: 'fact', filters: this.factFilters },
        cursors.fact,
      )
    }
    return probe
  }

  /** One plane's delta-as-probe query. No cursor for the plane → a
   *  legacy-shaped null answer (the caller cannot delta it). */
  private async probeDeltaPlane(
    base: string,
    planeBody: MgQueryBody,
    sinceSeq: number | undefined,
  ): Promise<ReplicaDeltaProbeAnswer> {
    if (sinceSeq === undefined) {
      return { results: [], rows: [], vanished: [], total: 0, nextSeq: null, quiet: false }
    }
    const page = await this.postQueryPage(base, { ...planeBody, since_seq: sinceSeq }, 1, 0, { retries: 0 })
    return deltaProbeAnswerOf(page)
  }

  /**
   * Per-plane change_log cursors harvested through the SENTINEL delta query
   * ({@link DELTA_PROBE_SENTINEL} — its range is empty by construction, so
   * the fast path answers `next_seq: MAX(seq)` from one MAX lookup). This is
   * the full walk's stamp source, and it MUST run BEFORE the walk: a cursor
   * measured before the walk's first page re-delivers every mid-walk write
   * through the next delta (a post-walk MAX would stamp them away — the
   * pagination race could skip a row that changed mid-walk, and a
   * post-walk cursor excludes its seq).
   *
   * One sentinel per entity type, MIN per plane (billy's design delta #1,
   * ngjunsiang/tada#2): today's fast path echoes the plane MAX regardless
   * of the type filter, but the harvest must not DEPEND on that — the
   * minimum across the per-type sentinels keeps the stamp conservative even
   * if a future api ever scopes the echo. A plane whose answers echo no
   * `next_seq` (legacy api) is absent.
   */
  async seqCursors(): Promise<ReplicaDeltaCursors> {
    const base = await resolveBaseUrl(this.baseUrl)
    const cursors: ReplicaDeltaCursors = {}
    let entityMin: number | null = null
    for (const type of this.entityTypes) {
      const seq = await this.probePlaneSeq(base, { op: 'query', type })
      if (seq !== null && (entityMin === null || seq < entityMin)) entityMin = seq
    }
    if (entityMin !== null) cursors.entity = entityMin
    if (this.includeFacts) {
      const fact = await this.probePlaneSeq(base, {
        op: 'query',
        target_type: 'fact',
        filters: this.factFilters,
      })
      if (fact !== null) cursors.fact = fact
    }
    return cursors
  }

  /** One sentinel delta query ({@link seqCursors}). Same no-retry posture
   *  as the rest of the probe family. */
  private async probePlaneSeq(base: string, baseBody: MgQueryBody): Promise<number | null> {
    const page = await this.postQueryPage(base, { ...baseBody, since_seq: DELTA_PROBE_SENTINEL }, 1, 0, {
      retries: 0,
    })
    const nextSeq = page['next_seq']
    return typeof nextSeq === 'number' && Number.isFinite(nextSeq) ? nextSeq : null
  }

  /** One one-row probe query through the SAME timeout-guarded transport —
   *  but NO retries: the probe is the cheap liveness check; a transient
   *  failure throws and the caller's next tick re-probes (conservative keep-
   *  previous-state), while a WALK rides out the same hiccup with backoff
   *  because a discarded 4-minute walk is the thing P2 exists to prevent. */
  private async probeQuery(
    base: string,
    baseBody: MgQueryBody,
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
   *  walk). Returns the collected rows plus the LAST page's `total` — the
   *  freshest live-row count the walk saw (the P4 valve's stamped baseline).
   *  Per-page transport: `AbortSignal.timeout` + bounded transient
   *  retries (a 33 s heartbeat-contention 500 or one hung connection must
   *  never discard a 4-minute walk again). */
  private async queryPages(
    base: string,
    baseBody: MgQueryBody,
    summary: ReplicaRefreshSummary,
    opts: { onPage?: (rows: Record<string, unknown>[]) => Promise<void> | void } = {},
  ): Promise<DeltaQueryWalk> {
    const rows: Record<string, unknown>[] = []
    let lastTotal = 0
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
      lastTotal = typeof page['total'] === 'number' ? page['total'] : rows.length
      if (opts.onPage) await opts.onPage(collected)
      startIndex += pageRows.length
      if (pageRows.length === 0 || startIndex >= lastTotal) break
    }
    return { rows, lastTotal }
  }

  /** The delta twin of {@link queryPages}: the same paging loop (page cap,
   *  `AbortSignal.timeout`, bounded transient retries) with `since_seq`
   *  composed into every request, the response's `vanished` drop list
   *  accumulated (it rides every page whole — the union across pages is the
   *  query's drop list), and `next_seq` harvested per page into
   *  `summary.nextSeq[plane]` keeping the MINIMUM (a write landing mid-walk
   *  moves the plane's MAX between pages; the minimum re-examines the whole
   *  walked tail next round and can never skip).
   *
   *  `opts.firstPage` (delta-as-probe fusion) is consumed as page 0 instead
   *  of re-fetching it — the count-1 answer {@link probeDelta} already
   *  brought back; continuation pages revert to the page size.
   *  `onFirstPage` runs before any further paging so the safety valve can
   *  trip before the query applies anything. */
  private async queryDeltaPages(
    base: string,
    baseBody: MgQueryBody,
    sinceSeq: number,
    plane: 'entity' | 'fact',
    summary: ReplicaDeltaSummary,
    opts: {
      firstPage?: DeltaFirstPage
      onFirstPage?: (page: DeltaFirstPage) => void
      onPage?: (rows: Record<string, unknown>[]) => Promise<void> | void
    } = {},
  ): Promise<DeltaPageWalk> {
    const rows: Record<string, unknown>[] = []
    const vanished = new Set<string>()
    let startIndex = 0
    let first = true
    for (;;) {
      let page: DeltaFirstPage
      if (first && opts.firstPage) {
        page = opts.firstPage
      } else {
        const raw = await this.postQueryPage(base, { ...baseBody, since_seq: sinceSeq }, this.pageSize, startIndex)
        page = deltaFirstPageOf(raw, rows.length)
      }
      if (first) {
        first = false
        opts.onFirstPage?.(page)
      }
      const pageRows = page.results
      const collected: Record<string, unknown>[] = []
      for (const row of pageRows) {
        if (row !== null && typeof row === 'object') collected.push(row as Record<string, unknown>)
        else summary.skipped++
      }
      rows.push(...collected)
      summary.pages++
      for (const entry of page.vanished) {
        if (typeof entry === 'string' && entry.length > 0) vanished.add(entry)
      }
      if (page.nextSeq !== null) {
        const current = summary.nextSeq[plane]
        if (current === undefined || page.nextSeq < current) summary.nextSeq[plane] = page.nextSeq
      }
      if (opts.onPage) await opts.onPage(collected)
      const total = page.total
      startIndex += pageRows.length
      if (pageRows.length === 0 || startIndex >= total) break
    }
    return { rows, vanished: [...vanished] }
  }

  /**
   * The P4 safety valve, evaluated on the delta's FIRST page: its `total`
   * is the whole query's changed-row count and `vanished` rides the page
   * whole, so one page decides. When the answer covers more than HALF the
   * query's live-row total (the last full walk's stamp — the delta-as-probe
   * world has no per-tick probe totals), the cursor era is presumed lost (a
   * foreign-app import, a restored instance): delta-applying it would be a
   * slow full walk WITHOUT the convergence guarantees (no absence
   * reconciliation), so the walk is routed into a real full walk instead.
   * Unknown live total → no valve.
   */
  private assertValve(page: DeltaFirstPage, liveTotal: number | null): void {
    if (liveTotal === null) return
    if (page.total + page.vanished.length > liveTotal / 2) throw new DeltaValveTripped()
  }

  /** One resilient /mg query page: timeout signal + bounded retries on
   *  transient failures (transport death status 0, 5xx, 429 — never 4xx
   *  validation, never an `ok:false` envelope, never a 401 verdict).
   *
   *  Every replica read rides `bypass_semantic_api: true` (the field sits on
   *  SemanticRequest, honored unconditionally by with_audit — verified
   *  api/schemas/semantic.py:48 + handlers/decorators.py:145): the audit
   *  wrapper writes an Action + ActionResult AFTER the response's next_seq
   *  read, so an unaudited=false pull would seed the very change_log rows
   *  its own cursor then skips past — the stamp would differ every tick,
   *  the fast path would never fire on the fact plane, and the pulls would
   *  write ~2k Action facts/hr of pure read noise. The replica is a read
   *  lane; the viewer's mgQueryAll keeps its own behavior. */
  private async postQueryPage(
    base: string,
    baseBody: MgQueryBody,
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
          { ...baseBody, bypass_semantic_api: true, count, start_index: startIndex },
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
    // F fold-in: copy the api's relation edges verbatim (well-formed entries
    // only — a breached edge is normalization noise, not a row-level
    // contract breach). Present only when the answer carried the field.
    const relations = row['relations']
    if (Array.isArray(relations)) {
      const edges: Array<{ relation_type: string; target: string }> = []
      for (const edge of relations) {
        if (edge === null || typeof edge !== 'object') continue
        const relationType = (edge as Record<string, unknown>)['relation_type']
        const target = (edge as Record<string, unknown>)['target']
        if (typeof relationType === 'string' && typeof target === 'string') {
          edges.push({ relation_type: relationType, target })
        }
      }
      record.relations = edges
    }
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

/** One walked delta query's harvest: the changed rows (all pages) and the
 *  query's `vanished` drop list (the union across pages — the list rides
 *  every page whole). */
interface DeltaPageWalk {
  rows: Record<string, unknown>[]
  vanished: string[]
}

/** One full-walk query's harvest: the collected rows and the LAST page's
 *  live-row `total` (the P4 valve's stamped baseline). */
interface DeltaQueryWalk {
  rows: Record<string, unknown>[]
  lastTotal: number
}

/** One delta page's parsed answer — either a raw `/mg` response normalized
 *  by {@link deltaFirstPageOf} or the fused count-1 page {@link probeDelta}
 *  already fetched (delta-as-probe). */
type DeltaFirstPage = ReplicaDeltaFirstPage

function deltaFirstPageOf(page: Record<string, unknown>, collectedSoFar: number): DeltaFirstPage {
  const results = Array.isArray(page['results']) ? (page['results'] as unknown[]) : []
  return {
    results: results.filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object'),
    vanished: Array.isArray(page['vanished']) ? page['vanished'] : [],
    total: typeof page['total'] === 'number' ? page['total'] : collectedSoFar,
    nextSeq:
      typeof page['next_seq'] === 'number' && Number.isFinite(page['next_seq'])
        ? (page['next_seq'] as number)
        : null,
  }
}

function deltaProbeAnswerOf(page: Record<string, unknown>): ReplicaDeltaProbeAnswer {
  const answer = deltaFirstPageOf(page, 0)
  return {
    ...answer,
    rows: answer.results,
    // Verified-empty fast-path answer: no rows, no drops, AND a cursor echo
    // (a legacy api answers a plain one-row query with no delta fields —
    // never readable as quiet).
    quiet: answer.results.length === 0 && answer.vanished.length === 0 && answer.nextSeq !== null,
  }
}

/** Internal control-flow signal: the safety valve tripped mid-delta and the
 *  walk falls back to a full one. Never escapes {@link refreshDelta}. */
class DeltaValveTripped extends Error {
  constructor() {
    super('delta answer exceeded half the stamped live total — falling back to a full walk')
    this.name = 'DeltaValveTripped'
  }
}

/** The live total the valve compares a walked query's answer against — the
 *  same query's total as stamped by the last full walk. */
function probeTotalOfEntity(totals: ReplicaWalkTotals | undefined, type: string): number | null {
  const total = totals?.entities[type]
  return typeof total === 'number' ? total : null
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
