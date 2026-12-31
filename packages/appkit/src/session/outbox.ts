/**
 * `OutboxClient` — the `session` adapter's write half (client-platform spec
 * §5.2, `provisional(2026-12-14)`; §7.2 Core-era flip: "outbox replay";
 * §7.3 session-drain lane).
 *
 * Offline writes queue as TRANSLATED EFFECTS — already expressed in the
 * §7.3 drain vocabulary — each carrying its client-minted internal uuid as
 * the idempotency identity:
 * - entity create: `{internal_uuid: <client-minted>, type, op:"create",
 *   payload{…}}` — the server stamps `refs.<slug>` from the internal uuid;
 *   the client must NOT send `refs`/`drain` (the same collision guards as
 *   DrainClient, shared via ../drain-guards.js, run at build AND enqueue);
 * - entity edit: `op:"amend"`. ADDRESSING CHOICE: when the replica row
 *   carries a recovered client ref (`data.refs.<slug>` — the record HAS a
 *   drain mapping) the outbox addresses the amend by that ORIGINAL INTERNAL
 *   uuid, keeping the handler on its refs-replay path with the identical
 *   idempotency semantics as the desktop lane; only records WITHOUT a ref
 *   (importer-drained, or edits composed before hydration) are addressed by
 *   their `core_`-prefixed GLOBAL uuid per the C2 amend-by-global-uuid
 *   contract (existence-checked, type-checked, set-merged);
 * - entity retire: `op:"retire"` (the 2026-12-17 lane-completion slice) —
 *   the same addressing ladder, an EMPTY payload, and handle_forget's
 *   server mechanics (Tombstone + supersede; duplicate on replay). The
 *   optimistic view deletes the replica row; feedback re-converges nothing
 *   (the next refresh's deletion reconciliation owns the row's absence).
 * - fact pair: an Event record then its Note record (decisions 11–15) —
 *   closed payload `{data, metadata?, canonical_at?, relations?}`,
 *   deterministic internal uuids `<uid>::<day>` / `<uid>::<day>::note`, the
 *   Note's `contained_by` relation targeting the Event's internal uuid.
 * - fact op (tada#7 notes carrier, contract §4a–§4c + tada#11 clear): ONE
 *   fact-lane record — a standalone LIVE-note mint (`Note`/create at
 *   `<uid>::note[::v<N>]`, P1; the `contained_by` edge targets the parent
 *   ENTITY with `target_type: 'entity'`, and `supersedes` names the
 *   previous head), a note-edge retarget (`Relation`/retarget at
 *   `<uid>::<day>::note::retarget`, moving the head's edge onto the
 *   conversion's Event fact), or the CLEAR's edge removal
 *   (`Relation`/remove at `<uid>::note::v<N>::remove`, deleting the
 *   head→entity edge — the amended P2, no empty successor).
 *
 * Replay rides the SESSION lane: `POST /mg/drain` with the cookie jar's
 * session (transport injected — appkit sets only `content-type` +
 * `X-MG-CSRF`) — idempotent by construction (same internal uuids → server
 * `duplicate` carrying the global uuid → the entry marks `applied`).
 *
 * Journal discipline (§7.5 analog): entries are PERSISTED at enqueue
 * (`pending`), marked `sent` BEFORE the POST, settled only after the ack —
 * a crash anywhere replays `pending`/`sent` entries idempotently; zero
 * double-mints, zero losses. `rejected` entries are kept, flagged, and
 * never replayed (they are terminal — transient failures stay replayable);
 * `discardRejected()` additionally retires them `discarded` once the UI
 * has informed (the dead-letter ruling, 2026-12-17).
 *
 * Results (mapped/duplicate global uuids) feed back to the REPLICA KEY
 * SPACE: an applied create/fact re-keys its optimistic row from the
 * client-minted internal uuid to the minted global; an applied edit
 * set-merges its fields into the replica row (field-level LWW posture,
 * §5.2 — no deletes).
 *
 * Retry posture: replay happens on `flush()` triggers only — no timers
 * inside appkit.
 */

import { AppkitError, PlatformHttpError } from '../errors.js'
import { fetchJson, type FetchLike } from '../http.js'
import {
  assertNoFactPayloadCollision,
  assertNoPayloadCollision,
} from '../drain-guards.js'
import {
  MAX_DRAIN_BATCH_RECORDS,
  chunkArray,
  orderRecordsTopologically,
} from '../drain-order.js'
import type {
  DrainRecord,
  DrainResponse,
  DrainResultStatus,
} from '../types.js'
import { isFactRecordType } from '../types.js'
import { resolveBaseUrl, sessionHeaders, sessionUrl } from './transport.js'
import type {
  OutboxEffect,
  OutboxFlushSummary,
  OutboxJournalEntry,
  ReplicaRecord,
  SessionClientOptionsBase,
} from './types.js'

// ============================================================================
// Effect builders — the EXACT wire shapes, guarded
// ============================================================================

export interface CreateEffectInput {
  /** Client-minted internal uuid (uuid4-format; §6.2 — never a `core_`/`soil_` global). */
  internalUuid: string
  /** Entity type — fact types (Event/Note) are rejected here; use {@link buildFactPairEffect}. */
  type: string
  /** Schema-identical fields (R2); app-local fields must ride `app_local` (§6.2, stripped by neither — send none). */
  data: Record<string, unknown>
  /** Relation entries; targets may be other pending internal uuids (server resolves) or `core_` globals. */
  relations?: Array<{ relation_type: string; target: string }>
  clientCreatedAt?: string
  clientUpdatedAt?: string
}

export interface EditEffectInput {
  type: string
  /** Field-level set-merge payload (§7.3 amend semantics; absent keys survive, `[]` relations clear). */
  set: Record<string, unknown>
  /**
   * Recovered internal uuid (`data.refs.<slug>`) — the preferred address
   * when the record HAS a drain mapping (documented choice, see module
   * header).
   */
  clientRef?: string
  /** `core_`-prefixed global uuid — required when no clientRef (C2 amend-by-global contract). */
  targetGlobalUuid?: string
  clientUpdatedAt?: string
  /** Replica row key the edit optimistically merges into (appkit-internal hint). */
  replicaUuid?: string
}

export interface FactPairEffectInput {
  /** Raw task uid — the importer identity (`data.source_id` / `metadata.task_source_id` ride the payloads). */
  uid: string
  /** The occurrence day (YYYY-MM-DD): `metadata.day` (adopt-key narrow) + the deterministic-uuid suffix. */
  day: string
  event: {
    data: Record<string, unknown>
    /** Extra metadata; `source` and `day` are builder-owned and must not conflict. */
    metadata?: Record<string, unknown>
    canonical_at?: string
  }
  /** The Note half; omitted = Event only. */
  note?: {
    data: Record<string, unknown>
    metadata?: Record<string, unknown>
    canonical_at?: string
  }
}

/** Deterministic fact internal uuids (slice 5.1b, decision 12). */
export function eventInternalUuid(uid: string, day: string): string {
  return `${uid}::${day}`
}

export function noteInternalUuid(uid: string, day: string): string {
  return `${uid}::${day}::note`
}

/**
 * The LIVE note's deterministic internal uuid per version (tada#7, P1): v1
 * is `<uid>::note`, vN (N ≥ 2) appends `::v<N>`. Each version is a DISTINCT
 * fact — the server keys idempotency on this uuid; the chain semantics ride
 * `supersedes`, never the uuid (two devices minting the same vN is the
 * documented P7 duplicate-drop hazard).
 */
export function liveNoteInternalUuid(uid: string, version: number): string {
  if (!Number.isInteger(version) || version < 1) {
    throw new AppkitError(
      `live-note version must be an integer ≥ 1, got ${String(version)}`,
      'invalid_effect',
    )
  }
  return version === 1 ? `${uid}::note` : `${uid}::note::v${version}`
}

function validateInternalUuid(uuid: string, what: string): string {
  if (typeof uuid !== 'string' || uuid.length === 0) {
    throw new AppkitError(`${what} must be a non-empty string`, 'invalid_effect')
  }
  if (uuid.startsWith('core_') || uuid.startsWith('soil_')) {
    throw new AppkitError(
      `${what} must be a client-minted internal uuid — global uuid formats are minted only by Core (§6.2)`,
      'invalid_effect',
    )
  }
  return uuid
}

/** Entity create effect — server stamps `refs.<slug>` from the internal uuid. */
export function buildCreateEffect(appId: string, input: CreateEffectInput): OutboxEffect {
  validateInternalUuid(input.internalUuid, 'create internalUuid')
  if (isFactRecordType(input.type)) {
    throw new AppkitError(
      `entity-create effect cannot carry fact type ${input.type} — facts are immutable; use buildFactPairEffect`,
      'invalid_effect',
    )
  }
  const payload: Record<string, unknown> = { ...input.data }
  if (input.relations !== undefined) payload['relations'] = input.relations
  assertNoPayloadCollision(input.internalUuid, payload, appId)
  const record: DrainRecord = {
    internal_uuid: input.internalUuid,
    type: input.type,
    op: 'create',
    payload,
  }
  if (input.clientCreatedAt !== undefined) record.client_created_at = input.clientCreatedAt
  if (input.clientUpdatedAt !== undefined) record.client_updated_at = input.clientUpdatedAt
  return {
    kind: 'entity-create',
    idempotencyKeys: [input.internalUuid],
    records: [record],
    replicaKeys: [input.internalUuid],
  }
}

/**
 * Entity edit (amend) effect. Addressing: the recovered client ref wins
 * when present; the `core_` global uuid otherwise (see module header).
 */
export function buildEditEffect(appId: string, input: EditEffectInput): OutboxEffect {
  const set = input.set
  if (set === null || typeof set !== 'object' || Array.isArray(set)) {
    throw new AppkitError('edit set payload must be an object', 'invalid_effect')
  }
  if (Object.keys(set).length === 0) {
    throw new AppkitError('edit set payload is empty — nothing to amend', 'invalid_effect')
  }
  if (isFactRecordType(input.type)) {
    throw new AppkitError(
      `edit effect cannot carry fact type ${input.type} — facts are immutable (§5.2: cancel is a status edit on entities)`,
      'invalid_effect',
    )
  }
  let address: string
  let replicaKeys: string[]
  if (input.clientRef !== undefined && input.clientRef !== '') {
    address = validateInternalUuid(input.clientRef, 'edit clientRef')
    replicaKeys = input.replicaUuid ? [input.replicaUuid] : []
  } else {
    if (typeof input.targetGlobalUuid !== 'string' || !input.targetGlobalUuid.startsWith('core_')) {
      throw new AppkitError(
        'edit effect requires clientRef or a core_-prefixed targetGlobalUuid (C2 amend-by-global contract)',
        'invalid_effect',
      )
    }
    address = input.targetGlobalUuid
    replicaKeys = input.replicaUuid ? [input.replicaUuid] : [address]
  }
  assertNoPayloadCollision(address, set, appId)
  const record: DrainRecord = {
    internal_uuid: address,
    type: input.type,
    op: 'amend',
    payload: set,
  }
  if (input.clientUpdatedAt !== undefined) record.client_updated_at = input.clientUpdatedAt
  return {
    kind: 'entity-edit',
    idempotencyKeys: [address],
    records: [record],
    replicaKeys,
  }
}

export interface RetireEffectInput {
  type: string
  /**
   * Recovered internal uuid (`data.refs.<slug>`) — the preferred address
   * when the record HAS a drain mapping (same ladder as the edit effect).
   */
  clientRef?: string
  /** `core_`-prefixed global uuid — required when no clientRef. */
  targetGlobalUuid?: string
  /**
   * The record's `client_created_at` stamp (ISO-8601). Optional but
   * load-bearing for COMPANION batches (a retire flushed alongside its
   * conversion's fact pair): the flush's topological tie-break sorts
   * client_created_at-less records (empty keys) first, so an UNSTAMPED
   * retire's bare internal uuid sorts ahead of the `<uid>::<day>` fact
   * uuids regardless of enqueue order — stamping the conversion moment
   * keeps the fact pair FIRST on the wire with the retire LAST (the
   * conversion ordering contract, event.yaml:395–398). The stamp itself
   * rides the drain provenance block server-side; the retire payload
   * stays empty.
   */
  clientCreatedAt?: string
  /** Replica row key the retire optimistically deletes (appkit-internal hint). */
  replicaUuid?: string
}

/**
 * Entity retire effect (the 2026-12-17 lane-completion slice): the
 * drain-vocabulary verb for ending an entity in Core's own grammar —
 * the Task schema ends by CONVERSION ("retire the entity, the fact
 * carries the memory; a Task never records that anything happened"),
 * so a done/cancel must supersede, not amend a status the schema does
 * not admit. The server resolves the address exactly like an amend and
 * applies handle_forget's mechanics (Tombstone + core.entity.supersede);
 * idempotent on replay (an already-superseded target answers duplicate).
 * Addressing mirrors {@link buildEditEffect}'s triple; the wire record
 * carries an EMPTY payload (the forget mechanics take no data — the api
 * rejects anything else).
 */
export function buildRetireEffect(appId: string, input: RetireEffectInput): OutboxEffect {
  if (isFactRecordType(input.type)) {
    throw new AppkitError(
      `retire effect cannot carry fact type ${input.type} — facts are immutable and are never retired`,
      'invalid_effect',
    )
  }
  let address: string
  let replicaKeys: string[]
  if (input.clientRef !== undefined && input.clientRef !== '') {
    address = validateInternalUuid(input.clientRef, 'retire clientRef')
    replicaKeys = input.replicaUuid ? [input.replicaUuid] : []
  } else {
    if (typeof input.targetGlobalUuid !== 'string' || !input.targetGlobalUuid.startsWith('core_')) {
      throw new AppkitError(
        'retire effect requires clientRef or a core_-prefixed targetGlobalUuid (C2 amend-by-global contract)',
        'invalid_effect',
      )
    }
    address = input.targetGlobalUuid
    replicaKeys = input.replicaUuid ? [input.replicaUuid] : [address]
  }
  const record: DrainRecord = {
    internal_uuid: address,
    type: input.type,
    op: 'retire',
    payload: {},
  }
  if (input.clientCreatedAt !== undefined) record.client_created_at = input.clientCreatedAt
  return {
    kind: 'entity-retire',
    idempotencyKeys: [address],
    records: [record],
    replicaKeys,
  }
}

/**
 * Fact-pair effect (decisions 11–15): Event then its Note, closed payload
 * shapes, deterministic internal uuids, builder-owned `metadata.source` =
 * appId and `metadata.day` (caller metadata must not conflict), the Note's
 * `contained_by` targeting the Event's internal uuid.
 */
export function buildFactPairEffect(appId: string, input: FactPairEffectInput): OutboxEffect {
  if (typeof input.uid !== 'string' || !input.uid) {
    throw new AppkitError('fact-pair uid must be a non-empty string', 'invalid_effect')
  }
  if (typeof input.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.day)) {
    throw new AppkitError(`fact-pair day must be YYYY-MM-DD, got ${JSON.stringify(input.day)}`, 'invalid_effect')
  }
  const eventUuid = eventInternalUuid(input.uid, input.day)
  const eventMetadata = pairMetadata(appId, input.day, input.event.metadata, 'event')
  const eventPayload: Record<string, unknown> = {
    data: payloadDataOf(input.event.data),
    metadata: eventMetadata,
  }
  if (input.event.canonical_at !== undefined) eventPayload['canonical_at'] = input.event.canonical_at
  assertNoFactPayloadCollision(eventUuid, eventPayload, appId)

  const records: DrainRecord[] = [
    {
      internal_uuid: eventUuid,
      type: 'Event',
      op: 'create',
      payload: eventPayload,
    },
  ]
  const keys = [eventUuid]
  const replicaKeys = [eventUuid]

  if (input.note) {
    const noteUuid = noteInternalUuid(input.uid, input.day)
    const noteMetadata = pairMetadata(appId, input.day, input.note.metadata, 'note')
    const notePayload: Record<string, unknown> = {
      data: payloadDataOf(input.note.data),
      metadata: noteMetadata,
      relations: [{ relation_type: 'contained_by', target: eventUuid }],
    }
    if (input.note.canonical_at !== undefined) notePayload['canonical_at'] = input.note.canonical_at
    assertNoFactPayloadCollision(noteUuid, notePayload, appId)
    records.push({
      internal_uuid: noteUuid,
      type: 'Note',
      op: 'create',
      payload: notePayload,
    })
    keys.push(noteUuid)
    replicaKeys.push(noteUuid)
  }

  return {
    kind: 'fact-pair',
    idempotencyKeys: keys,
    records,
    replicaKeys,
  }
}

export interface LiveNoteEffectInput {
  /** Raw task uid — rides `metadata.task_source_id` (the read idiom, contract §6). */
  uid: string
  /** 1-based version: v1 → `<uid>::note`, vN → `<uid>::note::v<N>` (P1). */
  version: number
  /** The trimmed description; `''` is a valid empty mint (legacy wire
   *  shape) — the CLEAR path no longer routes here (tada#11: the clear is
   *  a Relation/remove edge op, buildRelationRemoveEffect). */
  description: string
  /** The parent entity ref: `core_<uid>` when known, else the internal uid (§4a). */
  target: string
  /** The previous head's ref (its `soil_` global, or its internal uuid while pending) when this mint supersedes it (§4b). */
  supersedes?: string
}

/**
 * Live-note effect (tada#7 notes carrier, contract §4a/§4b): ONE Note fact
 * minting the item's note-head version — `metadata.note_version` (the read
 * head), `metadata.task_source_id` (the metadata read idiom), the
 * `contained_by` edge targeting the parent ENTITY with `target_type:
 * 'entity'` (the W1 item→entity grammar — P3's live phase), and `supersedes`
 * naming the previous head when this mint replaces it. The optimistic
 * replica row carries the metadata, so the read idioms resolve before the
 * api echoes the edge.
 */
export function buildLiveNoteEffect(appId: string, input: LiveNoteEffectInput): OutboxEffect {
  if (typeof input.uid !== 'string' || !input.uid) {
    throw new AppkitError('live-note uid must be a non-empty string', 'invalid_effect')
  }
  if (typeof input.target !== 'string' || !input.target) {
    throw new AppkitError('live-note target must be a non-empty string', 'invalid_effect')
  }
  if (typeof input.description !== 'string') {
    throw new AppkitError(
      'live-note description must be a string (the clear path uses buildRelationRemoveEffect — tada#11)',
      'invalid_effect',
    )
  }
  const uuid = liveNoteInternalUuid(input.uid, input.version)
  const payload: Record<string, unknown> = {
    data: { description: input.description },
    metadata: { source: appId, task_source_id: input.uid, note_version: input.version },
    relations: [{ relation_type: 'contained_by', target: input.target, target_type: 'entity' }],
  }
  if (input.supersedes !== undefined) payload['supersedes'] = input.supersedes
  assertNoFactPayloadCollision(uuid, payload, appId)
  const record: DrainRecord = { internal_uuid: uuid, type: 'Note', op: 'create', payload }
  return { kind: 'fact-op', idempotencyKeys: [uuid], records: [record], replicaKeys: [uuid] }
}

export interface RetargetNoteEffectInput {
  /** Raw task uid — the deterministic retarget identity `<uid>::<day>::note::retarget` (§4c). */
  uid: string
  /** The conversion day (YYYY-MM-DD) — the Event fact's uuid suffix. */
  day: string
  /** The note head's ref (`soil_` global, or its internal uuid while pending). */
  source: string
  /** The entity ref the note's edge currently names (dropped server-side when present, P6). */
  fromTarget: string
  /** The Event fact's ref — its internal uuid (same batch, overlay-resolved). */
  toTarget: string
}

/**
 * Retarget effect (tada#7, contract §4c): ONE `Relation` record with
 * `op:"retarget"` — move the note head's `contained_by` edge from the
 * converted entity to the Event fact in one server-side soil txn (P6:
 * delete the from-edge if present + insert the to-edge if absent,
 * existence-based idempotency — a replay answers `duplicate`). A fact-lane
 * record: the api routes `Relation` down the fact lane. No replica row is
 * written or re-keyed — an edge op has no view of its own.
 */
export function buildRetargetEffect(appId: string, input: RetargetNoteEffectInput): OutboxEffect {
  if (typeof input.uid !== 'string' || !input.uid) {
    throw new AppkitError('retarget uid must be a non-empty string', 'invalid_effect')
  }
  if (typeof input.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.day)) {
    throw new AppkitError(`retarget day must be YYYY-MM-DD, got ${JSON.stringify(input.day)}`, 'invalid_effect')
  }
  for (const [what, value] of [
    ['source', input.source],
    ['fromTarget', input.fromTarget],
    ['toTarget', input.toTarget],
  ] as const) {
    if (typeof value !== 'string' || !value) {
      throw new AppkitError(`retarget ${what} must be a non-empty string`, 'invalid_effect')
    }
  }
  const uuid = `${noteInternalUuid(input.uid, input.day)}::retarget`
  const record: DrainRecord = {
    internal_uuid: uuid,
    type: 'Relation',
    op: 'retarget',
    payload: {
      relation_type: 'contained_by',
      source: input.source,
      from_target: input.fromTarget,
      to_target: input.toTarget,
    },
  }
  // No replicaKeys: the edge move rides server-side; the note head's own
  // replica row (re-keyed by its mint's feedback) is the view.
  return { kind: 'fact-op', idempotencyKeys: [uuid], records: [record] }
}

export interface RelationRemoveEffectInput {
  /** Raw task uid — the deterministic remove identity rides it (§4 remove). */
  uid: string
  /** The cleared head's `note_version` (0 for an import-era version-less head). */
  version: number
  /** The cleared head's read-through-remap ref (`soil_` global when drained, else the pending internal uuid). */
  source: string
  /** The entity ref the deleted edge named (`core_<uid>` via remap, else internal). */
  fromTarget: string
}

/**
 * Relation-remove effect (tada#11 clearing switch — the amended P2): ONE
 * `Relation` record with `op:"remove"` — delete the note head's
 * `contained_by` edge (`source → from_target`) server-side in one soil
 * txn (existence-based idempotency — a replay answers `duplicate` with no
 * write, per the retarget precedent). Deterministic internal uuid
 * `<uid>::note::v<N>::remove` (N = the cleared head's version; `v0` for an
 * import-era version-less head), so clear replays are idempotent and a
 * clear→re-add→clear cycle gets a fresh N each time. NO Note fact is
 * minted — an edge op has no view of its own (the retarget precedent), so
 * no replicaKeys either; the caller's cleared-registry entry + the §6 edge
 * gate converge the reads (session/note-clear.ts).
 */
export function buildRelationRemoveEffect(
  appId: string,
  input: RelationRemoveEffectInput,
): OutboxEffect {
  if (typeof input.uid !== 'string' || !input.uid) {
    throw new AppkitError('relation-remove uid must be a non-empty string', 'invalid_effect')
  }
  if (!Number.isInteger(input.version) || input.version < 0) {
    throw new AppkitError(
      `relation-remove version must be an integer ≥ 0 (the cleared head's note_version; 0 = version-less), got ${String(input.version)}`,
      'invalid_effect',
    )
  }
  for (const [what, value] of [
    ['source', input.source],
    ['fromTarget', input.fromTarget],
  ] as const) {
    if (typeof value !== 'string' || !value) {
      throw new AppkitError(`relation-remove ${what} must be a non-empty string`, 'invalid_effect')
    }
  }
  const uuid = `${input.uid}::note::v${input.version}::remove`
  const record: DrainRecord = {
    internal_uuid: uuid,
    type: 'Relation',
    op: 'remove',
    payload: {
      relation_type: 'contained_by',
      source: input.source,
      from_target: input.fromTarget,
    },
  }
  // No replicaKeys: the edge deletion rides server-side; the cleared head's
  // replica row stays the (now-gated) view until the registry + the §6 gate
  // disqualify it.
  return { kind: 'fact-op', idempotencyKeys: [uuid], records: [record] }
}

/** Builder-owned metadata: `source` = appId, `day` = input.day; caller conflicts are loud bugs. */
function pairMetadata(
  appId: string,
  day: string,
  caller: Record<string, unknown> | undefined,
  which: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(caller ?? {}) }
  if (out['source'] !== undefined && out['source'] !== appId) {
    throw new AppkitError(
      `${which} metadata.source must equal the app slug ('${appId}'), got ${JSON.stringify(out['source'])}`,
      'invalid_effect',
    )
  }
  if (out['day'] !== undefined && out['day'] !== day) {
    throw new AppkitError(
      `${which} metadata.day must equal the effect day ('${day}'), got ${JSON.stringify(out['day'])}`,
      'invalid_effect',
    )
  }
  out['source'] = appId
  out['day'] = day
  return out
}

function payloadDataOf(data: unknown): Record<string, unknown> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new AppkitError('fact payload.data must be an object (closed payload shape)', 'invalid_effect')
  }
  return data as Record<string, unknown>
}

// ============================================================================
// The client
// ============================================================================

export interface OutboxClientOptions extends SessionClientOptionsBase {
  /** Effective batch cap: min(configured, wire max 1000). Default 1000. */
  maxBatchSize?: number
  /** Provenance `device_label` (the server stamps the `_drain_provenance` block). */
  deviceLabel?: string
  /** Apply effects to the replica at enqueue time (default true — the offline view). */
  optimisticApply?: boolean
  /**
   * Notified with the replica keys each write touches (optimistic applies
   * + result feedback). Wire to {@link CoreReplicaClient.notify} in
   * composition so subscribers observe the write lane.
   */
  onReplicaChange?: (keys: string[], reason: 'optimistic' | 'feedback') => void
  /** Mint for batch ids + per-edit journal ids (tests pin determinism). Default `crypto.randomUUID()`. */
  mintUuid?: () => string
  /** Flush failures (rethrown after reporting, mirroring DrainClient). */
  onError?: (err: unknown) => void
}

const OUTBOX_SEQ_META_KEY = 'outbox-seq'

export class OutboxClient {
  readonly appId: string
  private readonly storage: OutboxClientOptions['storage']
  private readonly fetchImpl: FetchLike
  private readonly getCsrfToken?: OutboxClientOptions['getCsrfToken']
  private readonly baseUrl: OutboxClientOptions['baseUrl']
  readonly maxBatchSize: number
  private readonly deviceLabel?: string
  private readonly optimisticApply: boolean
  private readonly onReplicaChange?: OutboxClientOptions['onReplicaChange']
  private readonly mint: () => string
  private readonly onError?: (err: unknown) => void

  /** Serializes enqueue's read-modify-write of the seq counter. */
  private enqueueChain: Promise<unknown> = Promise.resolve()
  private inFlight: Promise<OutboxFlushSummary> | null = null

  constructor(opts: OutboxClientOptions) {
    this.appId = opts.appId
    this.storage = opts.storage
    this.fetchImpl = opts.fetch
    this.getCsrfToken = opts.getCsrfToken
    this.baseUrl = opts.baseUrl ?? ''
    this.maxBatchSize = Math.min(opts.maxBatchSize ?? MAX_DRAIN_BATCH_RECORDS, MAX_DRAIN_BATCH_RECORDS)
    this.deviceLabel = opts.deviceLabel
    this.optimisticApply = opts.optimisticApply ?? true
    this.onReplicaChange = opts.onReplicaChange
    this.mint = opts.mintUuid ?? defaultMintUuid
    this.onError = opts.onError
  }

  // -- enqueue ----------------------------------------------------------------

  /**
   * Persist the effect as a journal entry (BEFORE any send — the durable
   * outbox), then (default) apply it optimistically to the replica.
   *
   * Journal identity: creates/fact-pairs get the deterministic id
   * `<kind>:<keys.join('|')>` — re-enqueueing the identical effect is a
   * no-op overwrite (idempotent by construction server-side); edits get a
   * unique per-entry id so every offline edit stays a distinct LWW event.
   */
  enqueue(effect: OutboxEffect): Promise<OutboxJournalEntry> {
    const run = this.enqueueChain.then(() => this._enqueue(effect))
    this.enqueueChain = run.catch(() => {
      /* the chain only serializes; failures surface via the returned promise */
    })
    return run
  }

  private async _enqueue(effect: OutboxEffect): Promise<OutboxJournalEntry> {
    validateEffectShape(effect)
    for (const record of effect.records) {
      // fact-op records are fact-lane records even when the type is
      // `Relation` (contract §4c) — the fact-lane guard owns their payloads.
      if (isFactRecordType(record.type) || effect.kind === 'fact-op') {
        assertNoFactPayloadCollision(record.internal_uuid, record.payload, this.appId)
      } else {
        assertNoPayloadCollision(record.internal_uuid, record.payload, this.appId)
      }
    }

    const now = new Date().toISOString()
    const existing =
      effect.kind === 'entity-edit'
        ? null // every edit is a distinct LWW event
        : await this.storage.getOutboxEntry(effectIdOf(effect))
    if (
      existing &&
      (existing.state === 'applied' || existing.state === 'rejected' || existing.state === 'discarded')
    ) {
      // Re-enqueueing an already-settled effect: keep the journal history —
      // the wire replay would be idempotent, but the entry's settled state
      // is the truth of record. Surface instead of silently resetting.
      // `discarded` counts too: a retired dead letter stays the truth of
      // record for that identity (the ruling retires the CHANGE, not just
      // the display).
      throw new AppkitError(
        `effect ${existing.effect_id} is already ${existing.state} — re-enqueueing the identical effect is a caller bug`,
        'effect_already_settled',
      )
    }
    const seqValue = await this.storage.getMeta(OUTBOX_SEQ_META_KEY)
    const seq = typeof seqValue === 'number' ? seqValue + 1 : 1
    const entry: OutboxJournalEntry = {
      effect_id: existing ? existing.effect_id : effectIdOf(effect, seq),
      seq: existing ? existing.seq : seq,
      kind: effect.kind,
      state: 'pending',
      records: effect.records,
      enqueued_at: existing ? existing.enqueued_at : now,
    }
    await this.storage.setMeta(OUTBOX_SEQ_META_KEY, entry.seq)
    await this.storage.putOutboxEntry(entry)

    if (this.optimisticApply) {
      const keys = await this.applyOptimistic(effect, now)
      if (keys.length > 0) this.onReplicaChange?.(keys, 'optimistic')
    }
    return entry
  }

  /** Optimistic local apply (§5.2 posture — the offline view over the replica). */
  private async applyOptimistic(effect: OutboxEffect, now: string): Promise<string[]> {
    const touched: string[] = []
    if (effect.kind === 'entity-retire') {
      // The optimistic view of a supersede is the row's ABSENCE — Core
      // answers include_superseded=False queries, so once the retire
      // lands the row stops surfacing; deleting it here mirrors that
      // end state (a rejected letter's next refresh brings it back).
      const key = effect.replicaKeys?.[0] ?? effect.records[0].internal_uuid
      await this.storage.deleteReplicaRecord(key)
      touched.push(key)
      return touched
    }
    if (effect.kind === 'entity-edit') {
      const record = effect.records[0]
      const key = effect.replicaKeys?.[0] ?? record.internal_uuid
      const row = await this.storage.getReplicaRecord(key)
      if (row) {
        await this.storage.putReplicaRecord({
          ...row,
          data: { ...row.data, ...record.payload },
        })
        touched.push(key)
      }
      // No row to merge into (addressing composed without a replica hint
      // and the global row unknown): skip — the replay feedback converges.
      return touched
    }
    if (effect.kind === 'fact-op') {
      // tada#7 notes carrier: the note mint's optimistic row is fact-shaped
      // and carries its metadata (task_source_id + note_version) so the read
      // idioms resolve BEFORE the api echoes the edge (contract §6). The
      // retarget is an edge op — no replica row; the note's own row is the
      // view (its key space is untouched by the move).
      for (const record of effect.records) {
        if (!isFactRecordType(record.type)) continue
        const payload = record.payload
        const row: ReplicaRecord = {
          uuid: record.internal_uuid,
          kind: 'fact',
          type: record.type,
          data: dataOf(payload),
          metadata: metadataOf(payload),
          created_at: record.client_created_at ?? now,
          updated_at: record.client_updated_at ?? now,
          ...(typeof payload['canonical_at'] === 'string'
            ? { canonical_at: payload['canonical_at'] as string }
            : {}),
          client_ref: record.internal_uuid,
        }
        await this.storage.putReplicaRecord(row)
        touched.push(row.uuid)
      }
      return touched
    }
    for (const record of effect.records) {
      const isFact = isFactRecordType(record.type)
      const payload = record.payload
      const data = isFact ? dataOf(payload) : payload
      const metadata = isFact ? metadataOf(payload) : null
      const row: ReplicaRecord = {
        uuid: record.internal_uuid,
        kind: isFact ? 'fact' : 'entity',
        type: record.type,
        data,
        metadata,
        created_at: record.client_created_at ?? now,
        updated_at: record.client_updated_at ?? now,
        ...(isFact ? { canonical_at: typeof payload['canonical_at'] === 'string' ? payload['canonical_at'] : null } : {}),
        client_ref: record.internal_uuid,
      }
      await this.storage.putReplicaRecord(row)
      touched.push(row.uuid)
    }
    return touched
  }

  // -- replay (the session-drain lane) ------------------------------------------

  /**
   * Replay every queued (`pending`/`sent`) effect through the session-drain
   * lane: topo-ordered (Event before Note), chunked ≤ maxBatchSize, sent
   * sequentially. Concurrent calls share the in-flight run.
   */
  flush(): Promise<OutboxFlushSummary> {
    if (this.inFlight) return this.inFlight
    const run = this._flush().catch((err) => {
      try {
        this.onError?.(err)
      } catch {
        /* listener errors never mask the flush error */
      }
      throw err
    })
    this.inFlight = run.finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async _flush(): Promise<OutboxFlushSummary> {
    const summary: OutboxFlushSummary = {
      applied: 0,
      rejected: 0,
      replayed: 0,
      batchesSent: 0,
      deferred: 0,
      rejects: [],
    }
    const entries = await this.storage.listOutboxEntries()
    const queued = entries.filter((e) => e.state === 'pending' || e.state === 'sent')
    summary.replayed = queued.filter((e) => e.state === 'sent').length
    if (queued.length === 0) return summary

    // internal uuid → owning entry (a fact-pair entry owns two records)
    const owner = new Map<string, OutboxJournalEntry>()
    for (const entry of queued) {
      for (const record of entry.records) owner.set(record.internal_uuid, entry)
    }

    const ordered = orderRecordsTopologically(queued.flatMap((e) => e.records))
    const base = await resolveBaseUrl(this.baseUrl)
    for (const chunk of chunkArray(ordered, this.maxBatchSize)) {
      const affected = new Map<string, OutboxJournalEntry>()
      for (const record of chunk) {
        const entry = owner.get(record.internal_uuid)
        if (entry) affected.set(entry.effect_id, entry)
      }
      // Persist-before-send (§7.5 analog): `sent` stands BEFORE the POST —
      // a crash between here and the response replays the identical records.
      for (const entry of affected.values()) {
        if (entry.state === 'pending') {
          entry.state = 'sent'
          entry.sent_at = new Date().toISOString()
          await this.storage.putOutboxEntry(entry)
        }
      }
      const batchId = this.mint()
      const body = {
        app_id: this.appId,
        ...(this.deviceLabel ? { device_label: this.deviceLabel } : {}),
        batch_id: batchId,
        records: chunk,
      }
      let response: unknown
      try {
        response = await fetchJson(this.fetchImpl, sessionUrl(base, '/mg/drain'), {
          method: 'POST',
          headers: await sessionHeaders(this.getCsrfToken),
          body: JSON.stringify(body),
        })
      } catch (err) {
        // Transport death: entries stay `sent` (replayable), the error is
        // recorded on each affected entry, then rethrown.
        const message = err instanceof Error ? err.message : String(err)
        for (const entry of affected.values()) {
          entry.last_error = message
          await this.storage.putOutboxEntry(entry)
        }
        throw err
      }
      const parsed = response as DrainResponse
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.results)) {
        throw new PlatformHttpError(
          `session-drain response for batch ${batchId} is not a {batch_id, results} report (§7.3)`,
          { status: 200, url: sessionUrl(base, '/mg/drain') },
        )
      }
      await this.settle(parsed.results, [...affected.values()], summary)
      summary.batchesSent++
    }
    return summary
  }

  /**
   * Mark-after-ack: settle each affected entry from its batch results and
   * feed mapped/duplicate global uuids back to the replica key space.
   */
  private async settle(
    results: DrainResultStatus[],
    affected: OutboxJournalEntry[],
    summary: OutboxFlushSummary,
  ): Promise<void> {
    const byUuid = new Map<string, DrainResultStatus>()
    for (const result of results) byUuid.set(result.internal_uuid, result)
    const touchedKeys = new Set<string>()
    const now = new Date().toISOString()

    for (const entry of affected) {
      const own: DrainResultStatus[] = []
      let rejected: DrainResultStatus | null = null
      let deferred = 0
      let resolved = 0
      for (const record of entry.records) {
        const result = byUuid.get(record.internal_uuid)
        if (!result) continue // server echoes only what it processed
        own.push(result)
        if (result.status === 'rejected') rejected = rejected ?? result
        else if (result.status === 'deferred') deferred++
        else resolved++
      }
      entry.results = own
      if (rejected) {
        entry.state = 'rejected'
        entry.settled_at = now
        summary.rejected++
        summary.rejects.push({
          effect_id: entry.effect_id,
          internal_uuid: rejected.internal_uuid,
          reason: rejected.reason ?? 'unknown reason',
        })
      } else if (resolved > 0 && resolved + deferred === entry.records.length) {
        // every record mapped/duplicate (deferred 0) → terminal success
        entry.state = 'applied'
        entry.settled_at = now
        summary.applied++
      } else {
        // partial or fully deferred — stays `sent`, replays on the next
        // flush (idempotent: mapped records come back as duplicates)
        entry.state = 'sent'
        summary.deferred += deferred
      }
      await this.storage.putOutboxEntry(entry)
    }

    // Replica key-space feedback (§5.2): mapped/duplicate global uuids
    // re-key optimistic rows / converge edited rows — duplicates included.
    for (const result of results) {
      if ((result.status !== 'mapped' && result.status !== 'duplicate') || !result.global_uuid) continue
      const entry = affected.find((e) => e.records.some((r) => r.internal_uuid === result.internal_uuid))
      if (!entry) continue
      const record = entry.records.find((r) => r.internal_uuid === result.internal_uuid)!
      const keys = await this.feedback(result.global_uuid, entry, record, now)
      for (const key of keys) touchedKeys.add(key)
    }
    if (touchedKeys.size > 0) this.onReplicaChange?.([...touchedKeys], 'feedback')
  }

  private async feedback(
    globalUuid: string,
    entry: OutboxJournalEntry,
    record: DrainRecord,
    now: string,
  ): Promise<string[]> {
    const touched: string[] = []
    if (entry.kind === 'entity-retire') {
      // A retire carries no row to converge — the optimistic delete at
      // enqueue already mirrors the superseded end state, and the
      // deletion reconciliation (full walk) / vanished drop list (delta)
      // removes the row from the replica on the next refresh. No
      // synthesis: the entity is superseded in Core; re-materializing
      // its row here would resurrect exactly what the retire retired.
      return touched
    }
    if (entry.kind === 'entity-edit') {
      // Addressed by global uuid → the row IS that key; addressed by the
      // recovered client ref → the row lives under its global key with
      // client_ref === the internal uuid.
      const row =
        (await this.storage.getReplicaRecord(record.internal_uuid)) ??
        (await this.findByClientRef(record.internal_uuid)) ??
        (await this.storage.getReplicaRecord(globalUuid))
      if (row) {
        await this.storage.putReplicaRecord({ ...row, data: { ...row.data, ...record.payload } })
        touched.push(row.uuid)
      }
      return touched
    }

    if (entry.kind === 'fact-op' && !isFactRecordType(record.type)) {
      // A retarget names no row: the edge move lives server-side, and the
      // note head's replica row is re-keyed by ITS record's feedback.
      // Synthesizing a Relation row here would grow exactly the junk the
      // next walk's fact reconciliation would delete.
      return touched
    }

    // create / fact-pair / fact-op note mint: re-key the optimistic row to
    // the minted global.
    const optimisticKey = record.internal_uuid
    if (optimisticKey === globalUuid) return touched // already global-addressed
    const row = await this.storage.getReplicaRecord(optimisticKey)
    if (row) {
      await this.storage.deleteReplicaRecord(optimisticKey)
      await this.storage.putReplicaRecord({ ...row, uuid: globalUuid })
      touched.push(globalUuid)
      return touched
    }
    // No optimistic row (optimisticApply off, or a replay after external
    // convergence): synthesize the global row from the sent record so the
    // replica holds the mapped record without waiting for a refresh.
    const isFact = isFactRecordType(record.type)
    const synthesized: ReplicaRecord = {
      uuid: globalUuid,
      kind: isFact ? 'fact' : 'entity',
      type: record.type,
      data: isFact ? dataOf(record.payload) : record.payload,
      metadata: isFact ? metadataOf(record.payload) : null,
      created_at: record.client_created_at ?? now,
      updated_at: record.client_updated_at ?? now,
      ...(isFact
        ? { canonical_at: typeof record.payload['canonical_at'] === 'string' ? record.payload['canonical_at'] : null }
        : {}),
      client_ref: optimisticKey,
    }
    await this.storage.putReplicaRecord(synthesized)
    touched.push(globalUuid)
    return touched
  }

  private async findByClientRef(clientRef: string): Promise<ReplicaRecord | null> {
    const all = await this.storage.listReplicaRecords()
    return all.find((r) => r.client_ref === clientRef) ?? null
  }

  // -- journal reads -----------------------------------------------------------

  /**
   * Settle a still-`pending` (never-sent) journal entry as `rejected` — the
   * write-lane caller's rollback when a locally-rejected op must not replay
   * (the webapp enqueues BEFORE its local apply per S1, then discards on the
   * apply's domain rejection so a locally-invalid op never drains). The
   * entry is kept and flagged (never replayed, surfaced in the journal) —
   * the same posture as server-rejected effects; the caller's `reason`
   * lands in `last_error`.
   *
   * Only `pending` entries are discardable: a `sent` entry may already be on
   * the wire (its replay is how the §7.5 crash window converges), and
   * `applied`/`rejected` entries are settled journal history. Returns true
   * when the entry was discarded, false when it was absent or not pending —
   * the caller decides whether false is a bug.
   */
  async discardPending(effectId: string, reason = 'discarded before send'): Promise<boolean> {
    if (typeof effectId !== 'string' || effectId === '') {
      throw new AppkitError('discardPending requires a non-empty effect_id', 'invalid_effect')
    }
    const entry = await this.storage.getOutboxEntry(effectId)
    if (!entry || entry.state !== 'pending') return false
    await this.storage.putOutboxEntry({
      ...entry,
      state: 'rejected',
      settled_at: new Date().toISOString(),
      last_error: reason,
    })
    return true
  }

  /**
   * Retire every `rejected` journal entry as `discarded` — the dead-letter
   * retire (operator UX ruling 2026-12-17). The class property behind it:
   * every journal-`rejected` entry is TERMINAL (the drain handler's rejects
   * are validation/target-resolution verdicts that cannot succeed on a
   * retry; transient failures never enter the journal as rejected — they
   * stay pending and ride the replay backoff). So once the dead letter has
   * informed once, retiring the change itself is the remediation: discarded
   * entries are never replayed (rejected already weren't), drop out of
   * rejected enumeration, and stay in storage (observability, tiny).
   *
   * ENTITY-CREATE TEARDOWN (memogarden#35 defer-reject): discarding a
   * create effect also deletes its optimistic draft row from the SESSION
   * storage — the row the optimistic apply minted under the client-minted
   * internal uuid. Nothing else ever removes it: the flush's key-space
   * feedback only runs for mapped/duplicate results, and pull walks never
   * delete optimistic rows (client-minted uuids are not deletion
   * candidates). The HOST's own optimistic view (tada's UI store — the
   * AFLOAT list enumerates it) keeps a twin of that draft; its teardown
   * rides the same journal transition in the host's discard entry point
   * (tada web's discardDeadLetters → discardDraftItems). The row's fate
   * rides the journal's terminal transition, so the dead-letter chip's
   * inform-once window is preserved (the ghost lingers at most until the
   * retire, 15 s on the auto path). Guarded by `client_ref ===
   * internal_uuid` — the optimistic row's exact shape — so a
   * re-keyed/global row is never deleted. Fact-pair letters keep their
   * optimistic rows (their projection is the done-rails wireframe, not
   * the AFLOAT frame; teardown there is parked in #35). Edit letters need
   * none: their optimistic merge landed on a REAL global row the next
   * full walk re-converges.
   *
   * Idempotent: `discarded` entries are not re-counted. Returns the number
   * of entries transitioned by THIS call.
   */
  async discardRejected(): Promise<number> {
    let discarded = 0
    const touchedKeys = new Set<string>()
    for (const entry of await this.storage.listOutboxEntries()) {
      if (entry.state !== 'rejected') continue
      if (entry.kind === 'entity-create') {
        for (const record of entry.records) {
          const key = record.internal_uuid
          const row = await this.storage.getReplicaRecord(key)
          if (row && row.client_ref === key) {
            await this.storage.deleteReplicaRecord(key)
            touchedKeys.add(key)
          }
        }
      }
      await this.storage.putOutboxEntry({ ...entry, state: 'discarded' })
      discarded++
    }
    if (touchedKeys.size > 0) this.onReplicaChange?.([...touchedKeys], 'feedback')
    return discarded
  }

  /** The full journal (seq order) — rejected and discarded entries are read here. */
  entries(): Promise<OutboxJournalEntry[]> {
    return this.storage.listOutboxEntries()
  }

  /** Entries still queued (pending/sent) — the offline backlog. */
  async pending(): Promise<OutboxJournalEntry[]> {
    const all = await this.storage.listOutboxEntries()
    return all.filter((e) => e.state === 'pending' || e.state === 'sent')
  }

  /**
   * Whether ANY journal entry — in ANY state (`pending` / `sent` /
   * `applied` / `rejected` / `discarded`) — carries a create record for
   * `internalUuid` (exact uuid match; fact creates carry suffixed uuids like
   * `<uid>::<day>` / `<uid>::note`, so they never collide with the bare
   * entity uid). The host's conversion-prepend discriminator (tada#10):
   * a done/cancel conversion may only prepend the entity create when the
   * journal holds NO create for the uid at all — a pending create
   * topo-resolves the same-batch retire, an applied create means the server
   * mapping exists (the retire resolves via find_by_ref on the wire), and a
   * rejected/discarded create is the settled dead letter (the truth of
   * record — prepending would retry or resurrect it).
   */
  async hasCreateRecord(internalUuid: string): Promise<boolean> {
    for (const entry of await this.storage.listOutboxEntries()) {
      for (const record of entry.records) {
        if (record.op === 'create' && record.internal_uuid === internalUuid) return true
      }
    }
    return false
  }
}

// ============================================================================
// Helpers
// ============================================================================

function dataOf(payload: Record<string, unknown>): Record<string, unknown> {
  const data = payload['data']
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {}
}

function metadataOf(payload: Record<string, unknown>): Record<string, unknown> | null {
  const metadata = payload['metadata']
  return metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : null
}

function effectIdOf(effect: OutboxEffect, seq = 0): string {
  if (effect.kind === 'entity-edit') {
    return `entity-edit:${effect.idempotencyKeys[0]}:${seq}`
  }
  return `${effect.kind}:${effect.idempotencyKeys.join('|')}`
}

function validateEffectShape(effect: OutboxEffect): void {
  if (effect === null || typeof effect !== 'object') {
    throw new AppkitError('outbox effect must be an object', 'invalid_effect')
  }
  if (
    effect.kind !== 'entity-create' &&
    effect.kind !== 'entity-edit' &&
    effect.kind !== 'fact-pair' &&
    effect.kind !== 'entity-retire' &&
    effect.kind !== 'fact-op'
  ) {
    throw new AppkitError(`unknown outbox effect kind: ${String(effect.kind)}`, 'invalid_effect')
  }
  if (!Array.isArray(effect.records) || effect.records.length === 0) {
    throw new AppkitError('outbox effect carries no records', 'invalid_effect')
  }
  if (!Array.isArray(effect.idempotencyKeys) || effect.idempotencyKeys.length === 0) {
    throw new AppkitError('outbox effect carries no idempotency keys', 'invalid_effect')
  }
  for (const record of effect.records) {
    if (record === null || typeof record !== 'object') {
      throw new AppkitError('outbox effect record must be an object', 'invalid_effect')
    }
    if (typeof record.internal_uuid !== 'string' || !record.internal_uuid) {
      throw new AppkitError('outbox effect record requires internal_uuid', 'invalid_effect')
    }
    if (
      record.op !== 'create' &&
      record.op !== 'amend' &&
      record.op !== 'retire' &&
      record.op !== 'retarget' &&
      record.op !== 'remove'
    ) {
      throw new AppkitError(
        `outbox effect record op must be create|amend|retire|retarget|remove, got ${String(record.op)}`,
        'invalid_effect',
      )
    }
    if (record.payload === null || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
      throw new AppkitError('outbox effect record payload must be an object', 'invalid_effect')
    }
  }
  if (effect.kind === 'entity-edit' && effect.records.some((r) => r.op !== 'amend')) {
    throw new AppkitError('entity-edit effect must carry amend records', 'invalid_effect')
  }
  if (effect.kind === 'entity-retire') {
    if (effect.records.some((r) => r.op !== 'retire' || isFactRecordType(r.type))) {
      throw new AppkitError('entity-retire effect must carry entity retire records', 'invalid_effect')
    }
    if (effect.records.some((r) => Object.keys(r.payload).length > 0)) {
      throw new AppkitError('entity-retire records carry an empty payload (the forget mechanics take no data)', 'invalid_effect')
    }
  }
  if (effect.kind === 'entity-create' && effect.records.some((r) => r.op !== 'create' || isFactRecordType(r.type))) {
    throw new AppkitError('entity-create effect must carry entity create records (facts: buildFactPairEffect)', 'invalid_effect')
  }
  if (effect.kind === 'fact-pair') {
    if (effect.records.some((r) => r.op !== 'create' || !isFactRecordType(r.type))) {
      throw new AppkitError('fact-pair effect must carry Event/Note create records', 'invalid_effect')
    }
    if (effect.records[0].type !== 'Event') {
      throw new AppkitError('fact-pair effect must lead with the Event record', 'invalid_effect')
    }
  }
  if (effect.kind === 'fact-op') {
    // tada#7 notes carrier + tada#11 clear: exactly the contract §4 shapes —
    // a live-note mint (Note/create), an edge retarget (Relation/retarget),
    // or the clear's edge removal (Relation/remove), one record.
    const shaped =
      effect.records.length === 1 &&
      ((effect.records[0]!.op === 'create' && effect.records[0]!.type === 'Note') ||
        (effect.records[0]!.op === 'retarget' && effect.records[0]!.type === 'Relation') ||
        (effect.records[0]!.op === 'remove' && effect.records[0]!.type === 'Relation'))
    if (!shaped) {
      throw new AppkitError(
        'fact-op effect must carry exactly one Note create or Relation retarget/remove record',
        'invalid_effect',
      )
    }
  }
}

function defaultMintUuid(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  throw new AppkitError(
    'no crypto.randomUUID in this runtime — inject a mintUuid implementation',
    'no_uuid_source',
  )
}
