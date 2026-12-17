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
   * valve tripped (this delta's rows exceeded half the probe total) or an
   * in-flight FULL walk was joined: a complete full walk ran instead,
   * `nextSeq` is empty, and the caller must stamp its cursors from the
   * probe's `maxSeq` — the full walk's pull-scoped seq snapshot (measured
   * at the pull's probe; anything landing after it re-delivers through the
   * next delta and converges by upsert).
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
 * Per-plane change_log MAX(seq) (probe-v2): the `entity` plane's
 * core.change_log cursor and the `fact` plane's soil.change_log cursor.
 * Null on a plane the server could not answer with a seq (legacy api — no
 * `next_seq` echo) or the client does not walk (includeFacts false).
 */
export interface ReplicaPlaneSeq {
  entity: number | null
  fact: number | null
}

/**
 * Per-plane change_log cursors for a delta walk: the caller's last-applied
 * seq per plane. The two planes' change_logs are independent counters, so a
 * delta is always cursor-per-plane. A plane without a cursor is NOT walked
 * — the delta contract is "walk the range since your stamp", never "delta
 * from nothing" (that is what the full walk is for).
 */
export interface ReplicaDeltaCursors {
  entity?: number
  fact?: number
}

/** The `probe()` answer: one {@link ReplicaProbeState} per entity type plus
 *  the fact query. Key order is deterministic (entityTypes order), so
 *  `JSON.stringify` comparisons are stable. */
export interface ReplicaProbe {
  entities: Record<string, ReplicaProbeState>
  /** Present only when the client was constructed with includeFacts. */
  facts?: ReplicaProbeState
  /**
   * Probe-v2: per-plane change_log MAX(seq), harvested through ONE extra
   * one-row delta query per plane whose `since_seq` sits beyond every
   * possible row — the api's empty-range fast path answers it with
   * `{results: [], vanished: [], next_seq: MAX(seq)}` without touching
   * entity/item (one MAX lookup). With `maxSeq` in the stamp, EVERY write
   * (in-place entity amends included — the UPDATE trigger fires on data
   * change) moves the stamp and opens a delta pull within one tick; and the
   * stored delta cursor's epoch is checked against it (cursor beyond the
   * current MAX = the server's log went backwards → cold start).
   */
  maxSeq: ReplicaPlaneSeq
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

export type OutboxEffectKind = 'entity-create' | 'entity-edit' | 'fact-pair'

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
 * idempotently; `rejected` entries are kept, flagged, and never replayed.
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
  state: 'pending' | 'sent' | 'applied' | 'rejected'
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
