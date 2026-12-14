/**
 * @tada/electron — the tada Electron vertical (slice 5.1 Slice C):
 * lossless Core-schema mapping, the appkit-backed `@tada/core` Store, the
 * one-time legacy-store migration + verifier (§13.2), the Electron
 * notification engine, the in-app TickTick sync engine, and the headless
 * main-process controller. `main.ts` (the real Electron entry) is NOT
 * exported here — it imports the `electron` built-in.
 */

// mapping (lossless Task/Recurrence ⇄ legacy Item)
export {
  DEFAULT_TADA_ZONE,
  naiveToUtcIso,
  itemToTaskPayload,
  templateToRecurrencePayload,
  entityToItem,
  entityToTemplate,
  clientTimestamps,
  wireProjection,
  type TadaAppLocal,
} from './mapping.js'

// store (§6 + §7.2)
export { TadaAppkitStore, type TadaAppkitStoreOptions } from './tada-store.js'

// snapshot fact feeder (slice 5.1b — DrainFactSource over app_local/snapshots)
// (its own naiveToUtcIso lives unexported here — mapping.js already exports
// that name; import from the module directly when needed)
export {
  SnapshotFactFeeder,
  CURSOR_FILE,
  normalizeCursor,
  eventInternalUuid,
  noteInternalUuid,
  parseFactInternalUuid,
  endsAtUtcIso,
  translateSnapshotEntry,
  type DrainFactsCursor,
  type SnapshotFactFeederOptions,
} from './fact-feeder.js'

// migration + verifier (§13.2 + recipe)
export {
  migrateLegacyTadaStore,
  verifyTadaMigration,
  computeDirectoryManifest,
  assertNoPathAliasing,
  MigrationError,
  EXCLUDED_PATHS,
  type MigrationReport,
  type MigrationRowCounts,
  type MigrateLegacyTadaStoreOptions,
  type VerifyReport,
  type VerifyInvariant,
  type SpotCheckResult,
  type VerifyTadaMigrationOptions,
  type ManifestEntry,
  type DirectoryManifest,
} from './migrate.js'

// notification engine (§6.1/§6.5 on the desktop lane)
export {
  ElectronNotificationEngine,
  type ElectronNotificationEngineOptions,
  type CreateNotification,
  type CreateNotificationOptions,
  type NotificationAction,
  type NotificationHandleLike,
  type EngineEvent,
  type EngineStatus,
  type SweepOutcome,
} from './notifications.js'

// in-app TickTick sync (store-direct; zero /reload)
export {
  TickTickSyncEngine,
  TickTickSyncConflictError,
  runTickTickSync,
  type SyncCounts,
  type TickTickSyncEngineOptions,
} from './ticktick.js'

// headless controller (pinned IPC contract)
export {
  TadaElectronController,
  READ_ONLY_OPS,
  type TadaElectronControllerOptions,
  type TadaCmdRequest,
  type TadaCmdResponse,
  type AppkitStatus,
} from './controller.js'
