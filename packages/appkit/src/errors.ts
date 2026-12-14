/**
 * Typed appkit errors — every failure carries a stable `.code` string so
 * apps can branch on contract failures without parsing messages
 * (client-platform spec §5.2; fail-closed posture §6.4, §7.4, §8.1).
 */

/** Base class for every error this SDK raises. */
export class AppkitError extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = new.target.name
    this.code = code
  }
}

/** The store root or one of its files is corrupt and no journal recovery applies (§6.1). Fail closed. */
export class StoreCorruptError extends AppkitError {
  constructor(message: string) {
    super(message, 'store_corrupt')
  }
}

/** `store.json.schema_version` is newer than the SDK's target — never guess or reset (§6.4). */
export class UnsupportedSchemaVersionError extends AppkitError {
  readonly foundVersion: number
  readonly supportedVersion: number

  constructor(foundVersion: number, supportedVersion: number) {
    super(
      `store schema_version ${foundVersion} is newer than this SDK's ` +
        `supported version ${supportedVersion}; refusing to run (upgrade ` +
        `the app — never downgrade or reset a store)`,
      'unsupported_schema_version',
    )
    this.foundVersion = foundVersion
    this.supportedVersion = supportedVersion
  }
}

/** Local mutation of an already-drained record (§7.2 read-only-after-drain guard). */
export class DrainedRecordReadOnlyError extends AppkitError {
  readonly internalUuid: string
  readonly globalUuid: string

  constructor(internalUuid: string, globalUuid: string) {
    super(
      `record ${internalUuid} is already drained (global ${globalUuid}); ` +
        `its local copy is a read-only cache — edit through Core ` +
        `(POST /mg op:"edit") and refresh via refreshDrainedCache`,
      'drained_record_readonly',
    )
    this.internalUuid = internalUuid
    this.globalUuid = globalUuid
  }
}

/** `remap.json` lost with acked drains on record and reconciliation cannot verify completeness (§7.4). */
export class RemapReconciliationError extends AppkitError {
  constructor(message: string) {
    super(
      `${message} — refusing to drain: re-deriving the local→global ` +
        `table failed, and draining on would risk double-minting (§7.4)`,
      'remap_reconciliation_failed',
    )
  }
}

/** The pinned `instance_id` differs from what `/-/health` advertises (§8.1). Fail closed until user confirms. */
export class InstanceIdMismatchError extends AppkitError {
  readonly url: string
  readonly expectedInstanceId: string
  readonly actualInstanceId: string

  constructor(url: string, expectedInstanceId: string, actualInstanceId: string) {
    super(
      `instance identity changed at ${url}: pinned ${expectedInstanceId}, ` +
        `health advertises ${actualInstanceId} — possible re-point or spoof; ` +
        `failing closed until the user confirms (§8.1)`,
      'instance_id_mismatch',
    )
    this.url = url
    this.expectedInstanceId = expectedInstanceId
    this.actualInstanceId = actualInstanceId
  }
}

/** The OS credential backend is unsafe (e.g. Electron safeStorage degraded to `basic_text` plaintext). */
export class CredentialBackendError extends AppkitError {
  readonly backend: string | null

  constructor(message: string, backend: string | null) {
    super(message, 'credential_backend_unsafe')
    this.backend = backend
  }
}

/** A drain payload collides with a drain-owned namespace (`drain`, `refs.<app_id>`). */
export class DrainCollisionError extends AppkitError {
  readonly internalUuid: string
  readonly collisionKey: string

  constructor(internalUuid: string, collisionKey: string) {
    super(
      `payload for ${internalUuid} collides with the drain-owned ` +
        `'${collisionKey}' namespace — the app must not write there (§7.3)`,
      'drain_payload_collision',
    )
    this.internalUuid = internalUuid
    this.collisionKey = collisionKey
  }
}

/** A platform HTTP call returned a non-2xx or an `{ok: false}` envelope. */
export class PlatformHttpError extends AppkitError {
  readonly status: number
  readonly errorType?: string
  readonly errorCode?: string
  readonly details?: unknown
  readonly url: string

  constructor(
    message: string,
    opts: {
      status: number
      url: string
      errorType?: string
      errorCode?: string
      details?: unknown
    },
  ) {
    super(message, 'platform_http_error')
    this.status = opts.status
    this.url = opts.url
    this.errorType = opts.errorType
    this.errorCode = opts.errorCode
    this.details = opts.details
  }
}
