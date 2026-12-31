/**
 * `@memogarden/appkit` — the MemoGarden platform SDK (client-platform
 * spec §5). One app, one SDK instance; everything in this surface
 * (store, drain, auth, credentials, discovery, connection) comes from
 * here. Zero external runtime dependencies, zero `@tada/*` imports —
 * extractable to the `memogarden-appkit` sibling repo unchanged.
 */

// errors — typed failures with stable .code strings
export {
  AppkitError,
  StoreCorruptError,
  UnsupportedSchemaVersionError,
  DrainedRecordReadOnlyError,
  RemapReconciliationError,
  InstanceIdMismatchError,
  CredentialBackendError,
  DrainCollisionError,
  PlatformHttpError,
} from './errors.js'

// canonical JSON + hashing (§6.1; reusable by migration verifiers)
export { canonicalJson, sha256Hex } from './canonical-json.js'

// shared types
export type {
  StoreHeader,
  StoredEntityRecord,
  JournalEntry,
  RemapTable,
  DrainOp,
  DrainRecordStatus,
  DrainRecord,
  DrainResultStatus,
  DrainRequest,
  DrainResponse,
  DrainLogEntry,
  DrainSummary,
  FactDrainRecord,
  FactLaneRecord,
  RelationRemoveRecord,
  RelationRetargetRecord,
  InstanceEntry,
  InstanceRegistryFile,
  IdentityMode,
  HealthInfo,
  EnrollmentIntake,
  EnrollmentManifest,
  ClaimOutcome,
  NativeEnrollmentRequest,
} from './types.js'
export {
  DRAINABLE_FACT_TYPES,
  RELATION_RECORD_TYPE,
  isFactRecordType,
  isRelationRecordType,
} from './types.js'

// store (§6)
export {
  LocalStore,
  TARGET_SCHEMA_VERSION,
  DEFAULT_MAX_JOURNAL_BYTES,
} from './store.js'
export type {
  LocalStoreOptions,
  PutEntityInput,
  StoreMigration,
  MigrationContext,
} from './store.js'

// drain (§7)
export {
  DrainClient,
  MAX_DRAIN_BATCH_RECORDS,
  stripAppLocal,
  toDrainRecord,
  assertNoPayloadCollision,
  assertNoFactPayloadCollision,
  orderRecordsTopologically,
} from './drain.js'
export type {
  DrainClientOptions,
  DrainNowOptions,
  DrainFactSource,
  PendingAmend,
  PendingRetire,
} from './drain.js'

// connection (§8)
export { ConnectionRegistry, probeHealth } from './connection.js'
export type { ConnectionRegistryOptions } from './connection.js'

// credentials (§2.2, §5.2)
export {
  ElectronSafeStorageCredentialAdapter,
  SecretToolCredentialAdapter,
  MemoryCredentialAdapter,
} from './credential.js'
export type {
  CredentialAdapter,
  SafeStorageLike,
  ElectronSafeStorageOptions,
  SecretToolOptions,
  SecretToolExec,
} from './credential.js'

// enrollment (§10.3)
export { EnrollmentClient } from './auth.js'
export type { EnrollmentClientOptions } from './auth.js'

// core semantic API (RFC-005)
export { CoreClient } from './core.js'
export type {
  CoreClientOptions,
  CoreQueryOptions,
  CoreEditOptions,
} from './core.js'

// trigger-verb payload convention of record (Slice B half 2 — the
// unified notification layer's participation surface; every tada
// surface sends THESE values so the natural-key upserts converge)
export {
  TRIGGER_CREATOR,
  itemSourceKey,
  seriesSourceKey,
  itemTriggerPayload,
  seriesTriggerPayload,
} from './triggers.js'

// discovery (§9.2)
export { DiscoveryAdapter, normalizeInstanceUrl } from './discovery.js'
export type {
  DiscoveryAdapterOptions,
  DiscoverOptions,
  DiscoveredInstance,
  MdnsBrowser,
  MdnsHit,
} from './discovery.js'

// electron major gate (§4.1)
export {
  parseElectronMajor,
  satisfiesMajorRange,
  validateElectronMajor,
} from './electron-major.js'

// session adapter (§5.2 — webapp replica + outbox write lane)
export {
  CoreReplicaClient,
  LAST_REFRESH_META_KEY,
  OutboxClient,
  buildCreateEffect,
  buildEditEffect,
  buildFactPairEffect,
  buildLiveNoteEffect,
  buildRelationRemoveEffect,
  buildRetargetEffect,
  buildRetireEffect,
  edgeGateDisqualifies,
  eventInternalUuid,
  findNoteClearEntry,
  latestNoteRow,
  liveNoteInternalUuid,
  noteCleared,
  noteInternalUuid,
  noteVersionOfRow,
  postClearVersion,
  InMemorySessionStorage,
  MAX_QUERY_PAGE_RECORDS,
} from './session/index.js'
export type {
  CoreReplicaClientOptions,
  CreateEffectInput,
  CsrfProvider,
  EditEffectInput,
  FactPairEffectInput,
  LiveNoteEffectInput,
  NoteClearEntry,
  NoteClearRow,
  OutboxClientOptions,
  OutboxEffect,
  OutboxEffectKind,
  RelationRemoveEffectInput,
  RetireEffectInput,
  RetargetNoteEffectInput,
  OutboxFlushSummary,
  OutboxJournalEntry,
  RefreshTrigger,
  ReplicaChange,
  ReplicaKind,
  ReplicaRecord,
  ReplicaRefreshSummary,
  SessionClientOptionsBase,
  SessionStorageAdapter,
} from './session/index.js'
