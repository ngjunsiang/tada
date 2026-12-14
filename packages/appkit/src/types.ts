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

export type DrainOp = 'create' | 'amend'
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

/** One per-record result from the drain report (§7.3). */
export interface DrainResultStatus {
  internal_uuid: string
  status: DrainRecordStatus
  global_uuid?: string
  reason?: string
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
