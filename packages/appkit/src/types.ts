/**
 * Shared wire and on-disk types for the appkit SDK
 * (client-platform spec §6–§10 wire contracts, mirrored from
 * memogarden-api's landed handlers — no runtime dependency on the API).
 */

// ============================================================================
// Store (§6)
// ============================================================================

/** `store.json` header (§6.1). */
export interface StoreHeader {
  schema_version: number
  app_slug: string
  /** Bound instance identity, or null until first connection (§6.1). */
  instance_id: string | null
  uuid_seed: string
  created_at: string
}

/** One stored entity record — `entities/<type>/<uuid>.json` (§6.1). */
export interface StoredEntityRecord {
  internal_uuid: string
  type: string
  /**
   * Schema-identical payload (R2). App-local fields live under the single
   * top-level `app_local` object, which Core ignores at drain (§6.2).
   */
  payload: Record<string, unknown>
  client_created_at: string
  client_updated_at: string
  revision: number
}

/** Journal entry — one line of `journal.ndjson` (§6.1). */
export interface JournalEntry {
  op: 'put' | 'delete' | 'cache_refresh'
  entity_type: string
  uuid: string
  /** sha256 of the canonical JSON of `record` (put / cache_refresh). */
  payload_hash: string
  record?: StoredEntityRecord
  ts: string
}

/** `remap.json` — local internal uuid → Core global uuid (§7.4). */
export type RemapTable = Record<string, string>

// ============================================================================
// Drain (§7)
// ============================================================================

/** `retarget` rides the tada#7 notes carrier (contract §4c): the fact-lane
 *  `Relation` record that moves a note's `contained_by` edge. `remove`
 *  rides the tada#11 clearing switch (api#119): the fact-lane `Relation`
 *  record that deletes one. */
export type DrainOp = 'create' | 'amend' | 'retire' | 'retarget' | 'remove'
export type DrainRecordStatus = 'mapped' | 'duplicate' | 'deferred' | 'rejected'

/** One record on the drain wire (`POST /mg/drain`, §7.3). */
export interface DrainRecord {
  internal_uuid: string
  type: string
  op: DrainOp
  payload: Record<string, unknown>
  client_created_at?: string
  client_updated_at?: string
}

/**
 * Record types the platform routes down the FACT lane of `POST /mg/drain`
 * (slice 5.1b, design decisions 1–2: `DRAINABLE_FACT_TYPES`). Mirrored
 * from the landed api handler — facts are immutable (`op:"create"` only)
 * and their drain-owned namespaces live under `payload.metadata`
 * (`metadata.refs.<app_id>`, `metadata.drain`), not at the payload top
 * level like entities.
 */
export const DRAINABLE_FACT_TYPES: ReadonlySet<string> = new Set(['Event', 'Note'])

/** True when `type` drains as an immutable soil fact (Event/Note lane). */
export function isFactRecordType(type: string): boolean {
  return DRAINABLE_FACT_TYPES.has(type)
}

/** The fact lane's edge-maintenance record type (tada#7, contract §4c +
 *  tada#11 clearing switch): `Relation` records with `op:"retarget"` or
 *  `op:"remove"` route down the fact lane server-side
 *  (api/handlers/drain.py RELATION_RECORD_TYPE). */
export const RELATION_RECORD_TYPE = 'Relation'

/** True when `type` is the fact lane's edge-maintenance record. */
export function isRelationRecordType(type: string): boolean {
  return type === RELATION_RECORD_TYPE
}

/**
 * One fact record produced by a {@link DrainFactSource} (slice 5.1b,
 * decisions 2 + 11): the CLOSED payload shape the api enforces —
 * `{data, metadata?, canonical_at?, relations?}`; unknown payload keys are
 * rejected server-side. `internal_uuid` is the app's deterministic id; the
 * importer identity (adopt key) rides `payload.data.source_id` (Event) /
 * `payload.metadata.task_source_id` (Note) + `payload.metadata.day`.
 */
export interface FactDrainRecord {
  internal_uuid: string
  type: 'Event' | 'Note'
  op: 'create'
  payload: {
    data: Record<string, unknown>
    metadata?: Record<string, unknown>
    canonical_at?: string
    /**
     * `target_type` rides the tada#7 notes carrier (contract §4a): `'item'`
     * is the default (today's behavior, byte-identical — fact-pair edges);
     * `'entity'` names a parent ENTITY (a live note's `contained_by` → its
     * Task, the W1 item→entity grammar).
     */
    relations?: Array<{ relation_type: string; target: string; target_type?: 'item' | 'entity' }>
    /** tada#7 (contract §4b): the previous head's ref when this mint supersedes it. */
    supersedes?: string
  }
}

/**
 * One Relation retarget record produced by a {@link DrainFactSource}
 * (tada#7 contract §4c — the desktop conversion lane mints it per live
 * note head, tada#8): rides the FACT lane server-side — the closed
 * four-field payload, `source` / `to_target` resolved as fact refs and
 * `from_target` as an entity ref by the api's Relation handler.
 */
export interface RelationRetargetRecord {
  internal_uuid: string
  type: 'Relation'
  op: 'retarget'
  payload: {
    relation_type: string
    source: string
    from_target: string
    to_target: string
  }
}

/**
 * One Relation REMOVE record (tada#11 clearing switch — api#119): rides the
 * FACT lane server-side like the retarget, deleting the
 * `source → from_target` `contained_by` edge (existence-based idempotency —
 * a replay answers `duplicate` with no write). Closed three-field payload;
 * `source` resolves as a fact ref and `from_target` as an entity ref.
 */
export interface RelationRemoveRecord {
  internal_uuid: string
  type: 'Relation'
  op: 'remove'
  payload: {
    relation_type: string
    source: string
    from_target: string
  }
}

/** Everything a fact source may produce: immutable fact creates plus the
 *  edge-maintenance records (retarget + remove — both route down the
 *  drain's fact lane). */
export type FactLaneRecord = FactDrainRecord | RelationRetargetRecord | RelationRemoveRecord

/** One per-record result from the drain report (§7.3). */
export interface DrainResultStatus {
  internal_uuid: string
  status: DrainRecordStatus
  global_uuid?: string
  reason?: string
  /** Fact-lane observability only (slice 5.1b decision 6) — consumers MUST ignore unknown fields. */
  via?: 'ref' | 'adopt' | 'mint'
}

/** Drain wire request body (§7.3). */
export interface DrainRequest {
  app_id: string
  device_label?: string
  batch_id: string
  records: DrainRecord[]
}

/** Drain wire response body (§7.3) — a report, not a transaction. */
export interface DrainResponse {
  batch_id: string
  results: DrainResultStatus[]
}

/** `drain_log.ndjson` entry (§7.5). */
export interface DrainLogEntry {
  batch_id: string
  state: 'sent' | 'acked'
  /** Full records — present on `sent` entries so unacked batches replay exactly. */
  records?: DrainRecord[]
  /** Per-record results — present on `acked` entries. */
  results?: DrainResultStatus[]
  ts: string
}

/** Result summary of one `drainNow()` run. `duplicate` is success, not an error. */
export interface DrainSummary {
  drained: number
  duplicates: number
  deferred: number
  rejected: Array<{ internal_uuid: string; reason: string }>
  batchesSent: number
  replayedBatches: number
  /**
   * Additive fact-lane counts (slice 5.1b): how many of the above
   * mapped/duplicate results were Event/Note facts. Optional so summaries
   * produced by older SDKs stay shape-compatible; `_drainNow` always
   * initializes both to 0.
   */
  factsDrained?: number
  factsDuplicates?: number
  /**
   * Additive conversion-lane verdict (2026-12-28): retires from the
   * caller's queue that this run HELD BACK (no remap entry yet —
   * retire-before-create would be a Core-side reject). The hold-back is
   * the documented retry contract, but the entry leaves the sent batch,
   * so a caller that treats its queue as consumed would silently lose the
   * conversion (a lost retire is never re-queued — the stored terminal
   * payload reads as applied). The verdict makes every hold-back
   * observable; `_drainNow` always initializes it to 0.
   */
  retiresHeldBack?: number
}

// ============================================================================
// Connection (§8)
// ============================================================================

export type IdentityMode = 'none' | 'accounts.memogarden.net'

/** One instance entry in the shared registry (§8.1). */
export interface InstanceEntry {
  instance_url: string
  /** Pinned instance identity — the TOFU anchor (§8.1, §9.4). */
  instance_id?: string | null
  identity_mode?: IdentityMode
  tls?: { mode: 'tofu' | 'none' | 'system'; pin_sha256?: string }
  discovered_via?: 'mdns' | 'typed' | 'manual'
  last_seen?: string
}

/** `instances.json` shape (§8.1) — override wins over default (§8.1). */
export interface InstanceRegistryFile {
  default?: InstanceEntry
  overrides: Record<string, Partial<InstanceEntry> & { instance_url: string }>
}

/** `GET /-/health` advertisement (§8.2) — clients MUST learn identity_mode from here. */
export interface HealthInfo {
  status: string
  instance_id: string
  identity_mode: IdentityMode
  api_version: string
  instance_name: string
}

// ============================================================================
// Enrollment (§10.3, RFC-018 wire shapes)
// ============================================================================

/** `POST /auth/enrollments` intake response (201; claim token shown once). */
export interface EnrollmentIntake {
  id: string
  status: string
  provider_name: string
  display_name: string
  created_at: string
  expires_at: string
  claim_token: string
}

/** `GET /auth/enrollments/<id>` status manifest — never exposes token hashes or keys. */
export interface EnrollmentManifest {
  id: string
  status: string
  provider_name: string
  display_name: string
  created_at: string
  expires_at: string
  decided_at?: string
}

/** `POST /auth/enrollments/<id>/claim` outcome. `api_key` rides the raw response only. */
export interface ClaimOutcome {
  agent_id?: string
  key_id: string
  provider_name: string
  capabilities: string[]
  scope_grants: string[]
}

/** Native enrollment request (client_app class, spec §10.3). */
export interface NativeEnrollmentRequest {
  appSlug: string
  displayName: string
  deviceFingerprint?: string
  capabilities: Array<'mg_api' | 'sse' | 'app_drain'>
  scopeGrants?: string[]
}
