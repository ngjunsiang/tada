/**
 * The `session` adapter's replica/outbox/write-lane types (client-platform
 * spec §5.2, `provisional(2026-12-14)`; rulings 2026-12-14,
 * `notes/webapp-write-lane-design.md` §3).
 *
 * APP-AGNOSTIC and browser-clean: zero npm dependencies, zero `@tada/*`
 * imports, zero `node:` builtins — shared by the tada and billy webapps
 * through `@memogarden/appkit`. Transport (fetch + CSRF provider) and
 * storage (the IndexedDB binding) are INJECTED; appkit ships the logic,
 * not the drivers.
 */

import type { DrainRecord, DrainResultStatus } from '../types.js'
import type { FetchLike } from '../http.js'

// ============================================================================
// Replica
// ============================================================================

/** Which Core plane a replica row came from. */
export type ReplicaKind = 'entity' | 'fact'

/**
 * One replica row — a Core record keyed on its GLOBAL uuid from birth
 * (`core_…` entities, `soil_…` facts; §5.2: the webapp never sees internal
 * uuids or the desktop's remap). While an offline effect is pending its
 * FIRST replay, the optimistic row is keyed on the client-minted internal
 * uuid; the replay's mapped/duplicate result re-keys it to the minted
 * global (see {@link OutboxClient}).
 */
export interface ReplicaRecord {
  /** Global uuid (`core_`/`soil_`), or the client-minted id of an optimistic pending row. */
  uuid: string
  kind: ReplicaKind
  type: string
  /** The Core `data` projection verbatim (drained entities carry `refs.<slug>` + `drain` when present). */
  data: Record<string, unknown>
  metadata: Record<string, unknown> | null
  created_at: string | null
  updated_at: string | null
  /** Facts only: the preserved `canonical_at`. */
  canonical_at?: string | null
  /**
   * Recovered client ref — the internal uuid the record's drain mapping
   * lives under (`data.refs.<slug>` for entities, `metadata.refs.<slug>`
   * for facts), retained so later edits can be addressed back to the
   * internal-uuid form when the record HAS a drain mapping. Absent for
   * importer-drained records without refs and for optimistic rows before
   * their first replay.
   */
  client_ref?: string
  /**
   * F fold-in: the relation edges the api echoed on the row
   * (`[{relation_type, target}]` — relation edges whose source is this row;
   * e.g. a Note's `contained_by` edge naming its Event). Present only when
   * the answer carried the field (post-F api); never synthesized. Rows the
   * api sends it for but with malformed entries keep only the well-formed
   * edges.
   */
  relations?: Array<{ relation_type: string; target: string }>
}

/** One full re-pull's tally. */
export interface ReplicaRefreshSummary {
  /** Entity rows written (all pages, all types). */
  entities: number
  /** Fact rows written. */
  facts: number
  /** Rows skipped for contract breaches (missing/global-prefix-wrong uuid, non-object data). */
  skipped: number
  /** Query round-trips. */
  pages: number
  refreshedAt: string
  /**
   * Deletion reconciliation (a COMPLETED walk IS the truth snapshot —
   * absent = retired/deleted in Core): replica entity rows of a walked type
   * that the fresh answer omitted, DELETED from the replica before the
   * caller reads `all()`. Global-prefixed rows only — optimistic pending
   * rows (client-minted uuids) are never candidates.
   */
  deletedEntities: ReplicaRecord[]
  /** Same reconciliation for the fact journal (`soil_` rows). */
  deletedFacts: ReplicaRecord[]
  /**
   * UX-P8: `refresh({ onChunk })` emissions whose consumer threw, counted
   * and skipped — the chunk was already durable in the replica storage when
   * emitted, so a UI-apply hiccup must never fail (or discard) the walk.
   */
  chunkApplyErrors: number
  /**
   * P4: the walk's live-row totals per walked query (each query's LAST
   * page's `total` — the freshest count the walk saw). Full walks only;
   * the caller stamps them and hands them back as the delta safety valve's
   * baseline.
   */
  totals?: ReplicaWalkTotals
}

/**
 * One delta walk's tally (`refreshDelta`, P4): per walked query only the
 * change_log range `(since_seq, now]` — `results` upserted, `vanished`
 * dropped — applied to the replica INCREMENTALLY. A delta is never a truth
 * snapshot: absence from its answer means nothing, so there is no absence
 * reconciliation here (that is the full walk's alone); the drop list is
 * Core's `vanished` answer. Structurally extends
 * {@link ReplicaRefreshSummary} so callers can treat either walk's summary
 * uniformly.
 */
export interface ReplicaDeltaSummary extends ReplicaRefreshSummary {
  /**
   * 'delta' — the cursor range was walked and applied. 'full' — the safety
   * valve tripped (this delta's rows exceeded half the stamped live total)
   * or an in-flight FULL walk was joined: a complete full walk ran instead.
   * `nextSeq` then carries the PRE-FALLBACK-WALK seq harvest (taken before
   * the fallback walk's first page — a cursor measured after the walk could
   * stamp away a mid-walk write that the pagination race skipped); the
   * caller stamps its cursors from it. An empty `nextSeq` (harvest failed,
   * or a joined walk the caller did not start) means stamp nothing — the
   * next tick full-walks again, conservative.
   */
  mode: 'delta' | 'full'
  /** Rows upserted (`entities + facts`). */
  applied: number
  /**
   * Vanished (drop-list) uuids across the walked queries — the delta
   * answers' explicit drop lists in full, whether or not the replica held
   * the rows (prefix-guarded deletions below are the held subset).
   */
  vanished: number
  /**
   * Per-plane change_log cursors for the NEXT delta — the MINIMUM
   * `next_seq` echoed across each plane's pages (a write landing mid-walk
   * moves the plane's MAX between pages; the minimum re-examines the whole
   * walked tail next round and can never skip). A plane the walk did not
   * cover, or whose pages never echoed `next_seq` (legacy api), is absent.
   */
  nextSeq: ReplicaDeltaCursors
}

/**
 * One progressive-hydration emission (UX-P8, "show status as the walk is
 * happening"): the records of ONE durable storage flush, surfaced outward
 * through `refresh({ onChunk })` while the walk is still running. Every
 * emitted record is ALREADY DURABLE in the replica storage at emission
 * time — a chunk consumer that dies only loses the rendering, never the
 * rows. Chunks arrive newest-first for facts (the api orders the journal
 * `realized_at DESC`) and per entity type for entities (`created_at DESC`).
 */
export type ReplicaChunk =
  | { kind: 'entity'; type: string; records: ReplicaRecord[] }
  | { kind: 'fact'; records: ReplicaRecord[] }

/** One query's cheap freshness probe answer (`{total, newestUuid}` — the
 *  readly pattern): catches additions AND supersede-and-replace, which
 *  leaves total unchanged. */
export interface ReplicaProbeState {
  total: number
  newestUuid: string | null
}

/**
 * Per-plane change_log cursors for a delta walk: the caller's last-applied
 * seq per plane. The two planes' change_logs are independent counters, so a
 * delta is always cursor-per-plane — and WITHIN the entity plane the types
 * share the one `core.change_log` counter (the api's `next_seq` echo is
 * `MAX(seq)` over the whole plane regardless of the query's type filter),
 * so the STORED cursor stays per-plane too; what is per-TYPE is the probe
 * (see {@link ReplicaDeltaProbe} — the type-scoped delta query answers only
 * that type's changed rows, so probing one type alone is blind to the
 * rest). A plane without a cursor is NOT walked — the delta contract is
 * "walk the range since your stamp", never "delta from nothing" (that is
 * what the full walk is for).
 */
export interface ReplicaDeltaCursors {
  entity?: number
  fact?: number
}

/**
 * One delta page's parsed shape — the fused currency between
 * `probeDelta`'s count-1 answers and `refreshDelta`'s `firstPages`: the
 * probe's answer IS the pull's page 0, passed back verbatim (continuation
 * pages revert to the page size).
 */
export interface ReplicaDeltaFirstPage {
  /** The page's rows (empty on the fast path). */
  results: Record<string, unknown>[]
  /** The drop list riding the page (whole list, not paginated). */
  vanished: unknown[]
  /** The changed-row total (0 on the fast path). */
  total: number
  /** The plane's change_log cursor at query time; null when the api echoed no `next_seq`. */
  nextSeq: number | null
}

/**
 * One plane's delta-as-probe answer (`probeDelta`, P4): the api's §6(a)
 * empty-range fast path answers a QUIET plane with `{results: [],
 * vanished: [], next_seq: MAX}` from one MAX lookup (no entity/item touch);
 * a CHANGED plane's answer is the delta pull's first page — feed it back
 * through `refreshDelta`'s `firstPages` and the pull continues from it.
 * `quiet` is the VERIFIED-empty fingerprint: no rows, no drops, AND a
 * cursor echo — a legacy api (no delta fields) can never read as quiet,
 * which is exactly the caller's signal to fall back to the P3 probe + its
 * stamp.
 */
export interface ReplicaDeltaProbeAnswer extends ReplicaDeltaFirstPage {
  /** The query's rows (empty on the fast path; page 1 of the delta otherwise). */
  rows: Record<string, unknown>[]
  /** quiet = rows empty AND vanished empty AND nextSeq non-null. */
  quiet: boolean
}

/** The `probeDelta()` answer: ONE count-1 delta probe per walked query —
 *  one per ENTITY TYPE plus the fact plane when walked. Per-type is the
 *  whole point: the api scopes `next_seq` to the plane but `results`/
 *  `vanished` to the query's type filter, so a first-type-only probe reads
 *  a non-first-type amend as quiet and stamps the plane cursor past it
 *  (the 2026-12-24 defect, ngjunsiang/tada#2 — the resurrection class).
 *  The entity plane reads quiet only when EVERY type's answer is quiet; a
 *  quiet tick's plane stamp is the MINIMUM echo across the types (a write
 *  landing mid-scan moves the plane MAX between probes). */
export interface ReplicaDeltaProbe {
  /** One probe answer per entity type, keyed by type (entityTypes order). */
  entities: Record<string, ReplicaDeltaProbeAnswer>
  /** Present only when the client was constructed with includeFacts. */
  fact?: ReplicaDeltaProbeAnswer
}

/**
 * The last full walk's live-row totals per walked query — the P4 safety
 * valve's baseline (a delta answer beyond half the query's live total is a
 * lost cursor era, not a pull). Harvested by every full walk; deltas do
 * not learn live totals, so the stamp ages until the next full walk (aging
 * small trips the valve eagerly — the safe direction).
 */
export interface ReplicaWalkTotals {
  entities: Record<string, number>
  /** Present when the walk covered the fact journal. */
  facts?: number
}

/** The `probe()` answer: one {@link ReplicaProbeState} per entity type plus
 *  the fact query. Key order is deterministic (entityTypes order), so
 *  `JSON.stringify` comparisons are stable. */
export interface ReplicaProbe {
  entities: Record<string, ReplicaProbeState>
  /** Present only when the client was constructed with includeFacts. */
  facts?: ReplicaProbeState
}

/** A subscribe notification. `keys` empty = coarse invalidation (re-read byType); otherwise the touched row keys. */
export interface ReplicaChange {
  reason: 'refresh' | 'optimistic' | 'feedback'
  keys: string[]
}

/**
 * Minimal focus/visibility observable (§5.2 refresh-on-focus v1 — no
 * entity-change SSE event exists; the browser wiring over
 * `document.visibilitychange`/`window focus` lands in C4). Headless tests
 * fire their own triggers.
 */
export interface RefreshTrigger {
  /** Subscribe a handler; returns the unsubscribe fn. */
  subscribe(handler: () => void): () => void
}

// ============================================================================
// Storage (injected backend)
// ============================================================================

/**
 * Backend-agnostic replica + outbox storage (§5.3 "IndexedDB cache +
 * outbox"). Appkit ships the LOGIC; the browser IndexedDB binding is the
 * caller's (C4) — tests inject the in-memory implementation or an
 * IDB-shaped fake. Everything is async so IDB-style backends fit without
 * adaptation; all writes are upserts keyed by the row's own id.
 */
export interface SessionStorageAdapter {
  // -- replica rows (keyed by uuid) ------------------------------------------
  putReplicaRecord(record: ReplicaRecord): Promise<void>
  putReplicaRecords(records: ReplicaRecord[]): Promise<void>
  getReplicaRecord(uuid: string): Promise<ReplicaRecord | null>
  deleteReplicaRecord(uuid: string): Promise<void>
  /**
   * Batch delete (the deletion-reconciliation primitive): one storage
   * transaction for the whole absent set — a first post-fix walk can retire
   * thousands of leaked rows at once, and per-row transactions would stall
   * the walk on IndexedDB round-trips.
   */
  deleteReplicaRecords(uuids: string[]): Promise<void>
  /** All replica rows (any order; callers sort/filter). */
  listReplicaRecords(): Promise<ReplicaRecord[]>

  // -- outbox journal (keyed by effect_id) -----------------------------------
  putOutboxEntry(entry: OutboxJournalEntry): Promise<void>
  getOutboxEntry(effectId: string): Promise<OutboxJournalEntry | null>
  /** All journal entries; MUST be ordered by `seq` ascending (send order). */
  listOutboxEntries(): Promise<OutboxJournalEntry[]>

  // -- small meta k/v (sync stamps, the seq counter) --------------------------
  getMeta(key: string): Promise<unknown>
  setMeta(key: string, value: unknown): Promise<void>
}

// ============================================================================
// Outbox (translated effects + journal)
// ============================================================================

/**
 * `fact-op` rides the tada#7 notes carrier (contract §4a–§4c): ONE
 * fact-lane record per effect — a standalone live-note mint (Note/create,
 * `<uid>::note[::v<N>]`) or a note-edge retarget (Relation/retarget,
 * `<uid>::<day>::note::retarget`).
 */
export type OutboxEffectKind = 'entity-create' | 'entity-edit' | 'fact-pair' | 'entity-retire' | 'fact-op'

/**
 * One translated effect (§5.2): the offline write already expressed in the
 * §7.3 drain wire vocabulary. Client-minted internal uuids are the
 * idempotency identity — the server dedupes on them (`duplicate` carrying
 * the global uuid), so replays are safe by construction.
 */
export interface OutboxEffect {
  kind: OutboxEffectKind
  /** The internal uuid(s) Core dedupes on. */
  idempotencyKeys: string[]
  /** The drain records; in a fact-pair the Event precedes its Note. */
  records: DrainRecord[]
  /**
   * Replica row key(s) the effect optimistically wrote (appkit-internal
   * hint for result feedback — never sent on the wire).
   */
  replicaKeys?: string[]
}

/**
 * One outbox journal entry — the session-lane analog of a drain_log
 * sent/acked pair (§7.5 discipline): the entry is PERSISTED before its
 * records go on the wire (`sent` marked pre-POST) and settled only after
 * the ack is in hand. A crash anywhere replays `pending`/`sent` entries
 * idempotently; `rejected` entries are kept, flagged, and never replayed;
 * `discarded` entries are retired rejected letters (dead-letter ruling,
 * 2026-12-17 — see {@link OutboxClient.discardRejected}): kept in storage
 * for observability, excluded from rejected enumeration, never replayed.
 */
export interface OutboxJournalEntry {
  /**
   * Journal row key. Deterministic for creates/fact-pairs
   * (`<kind>:<keys.join('|')>` — re-enqueueing the identical effect is a
   * no-op overwrite); unique per edit (each edit is a distinct LWW event).
   */
  effect_id: string
  /** Monotonic enqueue order — send order within a flush and replay order. */
  seq: number
  kind: OutboxEffectKind
  /**
   * Journal state machine: `pending` → `sent` → `applied` | `rejected`;
   * `pending` → `rejected` (the local rollback, `discardPending`);
   * `rejected` → `discarded` (the dead-letter retire, `discardRejected`).
   * Every terminal state (`applied`/`rejected`/`discarded`) is settled
   * history — never replayed, never re-enqueued.
   */
  state: 'pending' | 'sent' | 'applied' | 'rejected' | 'discarded'
  /** The translated records, verbatim as sent — crash replay re-sends exactly these. */
  records: DrainRecord[]
  enqueued_at: string
  sent_at?: string
  /** Settled (applied/rejected) at. */
  settled_at?: string
  /** The batch results covering this entry's records (settlement or latest replay). */
  results?: DrainResultStatus[]
  /** Last transport error while queued (observability; entries stay replayable). */
  last_error?: string
}

/** One `flush()` run's tally. `rejected` entries are surfaced, kept flagged. */
export interface OutboxFlushSummary {
  /** Entries fully settled `applied` (every record mapped/duplicate). */
  applied: number
  /** Entries settled `rejected` (kept in the journal, flagged). */
  rejected: number
  /** Entries that were already `sent` at flush start (crash-recovery replays). */
  replayed: number
  batchesSent: number
  /** Deferred records (their entries stay queued for the next flush). */
  deferred: number
  rejects: Array<{ effect_id: string; internal_uuid: string; reason: string }>
}

// ============================================================================
// Shared session transport (injected)
// ============================================================================

/**
 * CSRF double-submit provider — returns the `X-MG-CSRF` header value, or
 * undefined to omit the header. The browser wiring (cookie parse +
 * `/auth/session` refresh on `403 csrf_failed`) lands in C4; tests inject
 * a stub.
 */
export type CsrfProvider = () => string | undefined | Promise<string | undefined>

/** Shared options of the session-lane clients. */
export interface SessionClientOptionsBase {
  /** The origin slug (= `app_id`): the drain body's app_id and the refs key. */
  appId: string
  storage: SessionStorageAdapter
  /**
   * Injected session transport. Cookies ride the caller's jar (same-origin
   * `credentials` is the fetch default); appkit only sets
   * `content-type` + `X-MG-CSRF` headers.
   */
  fetch: FetchLike
  getCsrfToken?: CsrfProvider
  /**
   * Base URL prefix for the platform paths. Default `''` — relative paths
   * against the SAME ORIGIN (the webapp lane; §11.4). A function is
   * resolved per request.
   */
  baseUrl?: string | (() => Promise<string> | string)
}
