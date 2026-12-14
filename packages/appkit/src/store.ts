/**
 * Local JSON store adapter (client-platform spec §6, §7.2, §7.4).
 *
 * §6.1 layout under `~/.local/share/memogarden/<slug>` (overridable):
 *
 *   store.json          {schema_version, app_slug, instance_id, uuid_seed, created_at}
 *   entities/<type>/<uuid>.json   StoredEntityRecord per entity
 *   journal.ndjson      append-only op journal — the crash-recovery truth
 *   remap.json          internal uuid → global uuid (§7.4)
 *   drain_log.ndjson    sent/acked batch log (§7.5)
 *   blobs/              content-addressed attachment payloads
 *   tmp/                staging for atomic writes + migrations.ledger
 *   app_local/          app-local-forever files (never escape the root)
 *
 * Discipline:
 * - Every mutation goes through this adapter; atomic writes are
 *   `tmp/<name>-<rand>.tmp` → fsync → rename over the target (§6.1).
 * - Entity write = atomic file write, then fsync'd journal append. On
 *   open, journal entries whose target file is missing or stale (hash
 *   mismatch) are replayed, then the journal is truncated clean. A torn
 *   trailing line (crash mid-append) is truncated; a corrupt mid-file
 *   line or an unrecoverable corrupt file fails closed (§6.4).
 * - Schema versioning: future `schema_version` fails closed; past
 *   versions run ordered deterministic offline migrations gated on
 *   `tmp/migrations.ledger` so a crash mid-migration is idempotent.
 * - Read-only-after-drain (§7.2): mutating a record present in
 *   `remap.json` throws `DrainedRecordReadOnlyError`; the drained copy
 *   is refreshed only via `refreshDrainedCache` after a live Core edit
 *   returns 200 OK.
 */

import { promises as fsp } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { randomBytes, randomUUID } from 'node:crypto'

import { canonicalJson, sha256Hex } from './canonical-json.js'
import {
  AppkitError,
  DrainedRecordReadOnlyError,
  StoreCorruptError,
  UnsupportedSchemaVersionError,
} from './errors.js'
import type {
  DrainLogEntry,
  JournalEntry,
  RemapTable,
  StoreHeader,
  StoredEntityRecord,
} from './types.js'

/** The store format version this SDK writes. */
export const TARGET_SCHEMA_VERSION = 1

/** Default journal rotation threshold (§6.1 "size threshold"; 2 MiB). */
export const DEFAULT_MAX_JOURNAL_BYTES = 2 * 1024 * 1024

const UUID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const TYPE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/** One ordered, deterministic, offline, idempotent store migration (§6.4). */
export interface StoreMigration {
  fromVersion: number
  toVersion: number
  name: string
  run(ctx: MigrationContext): Promise<void>
}

/** Helpers a migration may use. Every write is atomic + journaled. */
export interface MigrationContext {
  rootDir: string
  readEntity(uuid: string): Promise<StoredEntityRecord | null>
  writeEntity(record: StoredEntityRecord): Promise<void>
  deleteEntity(uuid: string): Promise<void>
  listEntityUuids(type: string): Promise<string[]>
  listEntityTypes(): Promise<string[]>
  readAppLocalJson<T>(relPath: string): Promise<T | null>
  writeAppLocalJson(relPath: string, value: unknown): Promise<void>
}

export interface LocalStoreOptions {
  appSlug: string
  /** Store root; default `~/.local/share/memogarden/<appSlug>` (§6.1). */
  rootDir?: string
  targetSchemaVersion?: number
  migrations?: StoreMigration[]
  maxJournalBytes?: number
}

export interface PutEntityInput {
  internal_uuid: string
  type: string
  payload: Record<string, unknown>
  client_created_at?: string
  client_updated_at?: string
}

function isodatetime(): string {
  return new Date().toISOString()
}

/** Validate one path segment (uuid or entity type). */
function validateSegment(value: string, kind: string): string {
  if (typeof value !== 'string' || !value) {
    throw new AppkitError(`${kind} must be a non-empty string`, 'invalid_path_segment')
  }
  if (value === '.' || value === '..') {
    throw new AppkitError(`invalid ${kind}: ${JSON.stringify(value)}`, 'invalid_path_segment')
  }
  if (!UUID_RE.test(value)) {
    throw new AppkitError(
      `invalid ${kind} (must match [A-Za-z0-9][A-Za-z0-9_-]{0,127}, ` +
        `no path separators or control chars): ${JSON.stringify(value)}`,
      'invalid_path_segment',
    )
  }
  if (/^core_/i.test(value)) {
    // §6.2: the store never mints or accepts global-format ids.
    throw new AppkitError(
      `${kind} must not carry the core_ global-uuid prefix (§6.2)`,
      'invalid_path_segment',
    )
  }
  return value
}

function validateType(value: string): string {
  if (typeof value !== 'string' || !TYPE_RE.test(value)) {
    throw new AppkitError(
      `invalid entity type (must match [A-Za-z][A-Za-z0-9_-]{0,63}): ${JSON.stringify(value)}`,
      'invalid_path_segment',
    )
  }
  return value
}

/**
 * Remap-key validation (§7.4): keys are INTERNAL uuids and never become
 * file path segments, so unlike {@link validateSegment} they admit the
 * composite deterministic fact-uuid form `<uid>::<day>[::note]`
 * (slice 5.1b, decision 12) — colons included. Still refused: non-strings,
 * empty keys, control characters, overlong keys, and the §6.2 `core_`
 * global-uuid prefix (the store never mints global-format internal ids).
 */
function validateRemapKey(internal: string): string {
  if (typeof internal !== 'string' || internal.length === 0) {
    throw new AppkitError('remap key must be a non-empty string', 'invalid_remap')
  }
  if (internal.length > 512) {
    throw new AppkitError(
      `remap key exceeds 512 characters: ${internal.slice(0, 64)}…`,
      'invalid_remap',
    )
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(internal)) {
    throw new AppkitError('remap key must not contain control characters', 'invalid_remap')
  }
  if (/^core_/i.test(internal)) {
    throw new AppkitError(
      `remap key must not carry the core_ global-uuid prefix (§6.2): ${JSON.stringify(internal)}`,
      'invalid_remap',
    )
  }
  return internal
}

/**
 * Resolve `relPath` under `baseDir`, refusing traversal (absolute paths,
 * `..` segments, control chars) — the resolved path must stay inside
 * `baseDir`. This is the app_local / tmp gate: files MUST NOT escape the
 * store root (§6.1).
 */
function resolveInside(baseDir: string, relPath: string): string {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new AppkitError('relative path must be a non-empty string', 'invalid_path_segment')
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(relPath)) {
    throw new AppkitError('relative path must not contain control characters', 'invalid_path_segment')
  }
  if (path.posix.isAbsolute(relPath) || path.isAbsolute(relPath)) {
    throw new AppkitError(
      `relative path must not be absolute: ${JSON.stringify(relPath)}`,
      'invalid_path_segment',
    )
  }
  for (const part of relPath.split(/[/\\]/)) {
    if (!part || part === '.' || part === '..') {
      throw new AppkitError(
        `relative path must not contain empty, '.', or '..' segments: ${JSON.stringify(relPath)}`,
        'invalid_path_segment',
      )
    }
  }
  const resolved = path.resolve(baseDir, relPath)
  const baseResolved = path.resolve(baseDir)
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + path.sep)) {
    throw new AppkitError(
      `resolved path escapes the store directory: ${JSON.stringify(relPath)}`,
      'invalid_path_segment',
    )
  }
  return resolved
}

/** Atomic write: tmp file (fsync'd) → rename over target. Same-directory tmp keeps the rename atomic. */
async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
  tmpDir: string,
  mode = 0o644,
): Promise<void> {
  const base = path.basename(target)
  const tmp = path.join(tmpDir, `${base}-${randomBytes(6).toString('hex')}.tmp`)
  const fh = await fsp.open(tmp, 'w', mode)
  try {
    await fh.writeFile(data)
    await fh.sync()
  } finally {
    await fh.close()
  }
  await fsp.rename(tmp, target)
}

async function readJsonFile<T>(file: string): Promise<T | null> {
  let text: string
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch {
    return null
  }
  return JSON.parse(text) as T
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fsp.access(file)
    return true
  } catch {
    return false
  }
}

export class LocalStore {
  readonly rootDir: string
  readonly appSlug: string
  readonly targetSchemaVersion: number
  readonly maxJournalBytes: number

  private readonly migrations: StoreMigration[]
  private header: StoreHeader | null = null
  private openPromise: Promise<void> | null = null

  private readonly entitiesDir: string
  private readonly blobsDir: string
  private readonly tmpDir: string
  private readonly appLocalDir: string
  private readonly storeFile: string
  private readonly journalFile: string
  private readonly remapFile: string
  private readonly drainLogFile: string

  constructor(opts: LocalStoreOptions) {
    if (!opts.appSlug || typeof opts.appSlug !== 'string') {
      throw new AppkitError('appSlug is required', 'invalid_app_slug')
    }
    validateType(opts.appSlug)
    this.appSlug = opts.appSlug
    this.rootDir =
      opts.rootDir ?? path.join(os.homedir(), '.local', 'share', 'memogarden', opts.appSlug)
    if (!path.isAbsolute(this.rootDir)) {
      throw new AppkitError('rootDir must be an absolute path', 'invalid_path_segment')
    }
    this.targetSchemaVersion = opts.targetSchemaVersion ?? TARGET_SCHEMA_VERSION
    this.migrations = opts.migrations ?? []
    this.maxJournalBytes = opts.maxJournalBytes ?? DEFAULT_MAX_JOURNAL_BYTES

    this.entitiesDir = path.join(this.rootDir, 'entities')
    this.blobsDir = path.join(this.rootDir, 'blobs')
    this.tmpDir = path.join(this.rootDir, 'tmp')
    this.appLocalDir = path.join(this.rootDir, 'app_local')
    this.storeFile = path.join(this.rootDir, 'store.json')
    this.journalFile = path.join(this.rootDir, 'journal.ndjson')
    this.remapFile = path.join(this.rootDir, 'remap.json')
    this.drainLogFile = path.join(this.rootDir, 'drain_log.ndjson')
  }

  // ==========================================================================
  // Open: header, schema migrations, journal recovery (§6.1, §6.4)
  // ==========================================================================

  static async open(opts: LocalStoreOptions): Promise<LocalStore> {
    const store = new LocalStore(opts)
    await store.open()
    return store
  }

  async open(): Promise<void> {
    if (this.openPromise) return this.openPromise
    this.openPromise = this._open()
    return this.openPromise
  }

  private async _open(): Promise<void> {
    for (const dir of [
      this.rootDir,
      this.entitiesDir,
      this.blobsDir,
      this.tmpDir,
      this.appLocalDir,
    ]) {
      await fsp.mkdir(dir, { recursive: true })
    }

    // Header: create fresh or load + validate. A corrupt header with no
    // recovery source fails closed — there is no journal record of it (§6.4).
    let header: StoreHeader | null = null
    try {
      header = await readJsonFile<StoreHeader>(this.storeFile)
    } catch {
      throw new StoreCorruptError(
        `store.json exists but is not valid JSON: ${this.storeFile} — ` +
          `fail closed (explicit operator-visible reset required, §6.4)`,
      )
    }
    if (header === null) {
      header = {
        schema_version: this.targetSchemaVersion,
        app_slug: this.appSlug,
        instance_id: null,
        uuid_seed: randomUUID(),
        created_at: isodatetime(),
      }
      await atomicWriteFile(this.storeFile, JSON.stringify(header, null, 2), this.tmpDir, 0o600)
      await this.touchJournal()
    }
    if (header.app_slug !== this.appSlug) {
      throw new StoreCorruptError(
        `store.json belongs to app ${JSON.stringify(header.app_slug)}, ` +
          `opened as ${JSON.stringify(this.appSlug)}`,
      )
    }
    if (!Number.isInteger(header.schema_version) || header.schema_version < 1) {
      throw new StoreCorruptError(
        `store.json schema_version is not a positive integer: ${String(header.schema_version)}`,
      )
    }
    this.header = header

    // §6.4: unknown FUTURE version fails closed — never guess, never reset.
    if (header.schema_version > this.targetSchemaVersion) {
      throw new UnsupportedSchemaVersionError(header.schema_version, this.targetSchemaVersion)
    }
    if (header.schema_version < this.targetSchemaVersion) {
      await this.runMigrations(header.schema_version)
    }

    await this.recoverJournal()
  }

  /** Ordered deterministic migrations, gated on tmp/migrations.ledger for crash idempotency. */
  private async runMigrations(fromVersion: number): Promise<void> {
    const ledgerFile = path.join(this.tmpDir, 'migrations.ledger')
    let ledger: { completed: string[] }
    try {
      ledger = await readJsonFile<{ completed: string[] }>(ledgerFile) ?? { completed: [] }
    } catch {
      throw new StoreCorruptError('tmp/migrations.ledger is not valid JSON')
    }
    if (!Array.isArray(ledger.completed)) ledger.completed = []

    let current = fromVersion
    while (current < this.targetSchemaVersion) {
      const migration = this.migrations.find(
        (m) => m.fromVersion === current && m.toVersion > current,
      )
      if (!migration) {
        throw new StoreCorruptError(
          `no migration registered from schema_version ${current} to ` +
            `${this.targetSchemaVersion} — fail closed (§6.4)`,
        )
      }
      if (!ledger.completed.includes(migration.name)) {
        const ctx: MigrationContext = {
          rootDir: this.rootDir,
          readEntity: (uuid) => this.getEntityByUuidOnly(uuid),
          writeEntity: async (record) => {
            await this.writeEntityFile(record, 'put')
          },
          deleteEntity: (uuid) => this.deleteEntityByUuidOnly(uuid),
          listEntityUuids: (type) => this.listEntityUuids(validateType(type)),
          listEntityTypes: () => this.listEntityTypes(),
          readAppLocalJson: (rel) => this.readAppLocalJson(rel),
          writeAppLocalJson: (rel, value) => this.writeAppLocalJson(rel, value),
        }
        // Idempotent re-run after a crash mid-run is the migration's own
        // contract (§6.4); the ledger only records completed steps.
        await migration.run(ctx)
        ledger.completed.push(migration.name)
        await atomicWriteFile(
          ledgerFile,
          JSON.stringify(ledger, null, 2),
          this.tmpDir,
          0o600,
        )
      }
      current = migration.toVersion
    }

    // Commit the new header, then clear the ledger.
    const committed: StoreHeader = { ...this.header!, schema_version: this.targetSchemaVersion }
    await atomicWriteFile(this.storeFile, JSON.stringify(committed, null, 2), this.tmpDir, 0o600)
    this.header = committed
    await fsp.rm(ledgerFile, { force: true })
  }

  // ==========================================================================
  // Journal: append, recover, rotate (§6.1)
  // ==========================================================================

  private entityPath(type: string, uuid: string): string {
    validateType(type)
    validateSegment(uuid, 'internal uuid')
    return resolveInside(this.entitiesDir, path.join(type, `${uuid}.json`))
  }

  /** Atomically write the entity file, then append the fsync'd journal entry (§6.1 order). */
  private async writeEntityFile(
    record: StoredEntityRecord,
    op: JournalEntry['op'],
  ): Promise<void> {
    const file = this.entityPath(record.type, record.internal_uuid)
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await atomicWriteFile(file, JSON.stringify(record), this.tmpDir)
    await this.appendJournal({
      op,
      entity_type: record.type,
      uuid: record.internal_uuid,
      payload_hash: sha256Hex(canonicalJson(record)),
      record,
      ts: isodatetime(),
    })
  }

  private async appendJournal(entry: JournalEntry): Promise<void> {
    const fh = await fsp.open(this.journalFile, 'a')
    try {
      await fh.write(`${JSON.stringify(entry)}\n`)
      await fh.sync()
    } finally {
      await fh.close()
    }
    // Size-threshold rotation (§6.1): the verified-at-open history moves
    // aside; recovery reads the live journal only. The live file is
    // recreated immediately so the §6.1 layout invariant holds at rest.
    const stat = await fsp.stat(this.journalFile)
    if (stat.size > this.maxJournalBytes) {
      await fsp.rename(this.journalFile, `${this.journalFile}.1`)
      await this.touchJournal()
    }
  }

  /** Ensure the live journal file exists (empty). */
  private async touchJournal(): Promise<void> {
    const fh = await fsp.open(this.journalFile, 'a')
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
  }

  /**
   * Replay journal entries whose target file is missing or stale, then
   * truncate the journal clean. Torn trailing line (crash mid-append) is
   * cut; corrupt mid-file content fails closed.
   */
  private async recoverJournal(): Promise<void> {
    let text: string
    try {
      text = await fsp.readFile(this.journalFile, 'utf8')
    } catch {
      return // no journal yet
    }
    if (text === '') return

    let cutAt = -1
    let lines: string[]
    if (text.endsWith('\n')) {
      lines = text.slice(0, -1).split('\n')
    } else {
      // Torn tail: keep only complete lines; remember the truncation offset.
      const lastNewline = text.lastIndexOf('\n')
      cutAt = lastNewline + 1
      lines = text.slice(0, cutAt).replace(/\n$/, '').split('\n')
    }

    let replayed = 0
    for (const line of lines) {
      if (!line.trim()) continue
      let entry: JournalEntry
      try {
        entry = JSON.parse(line) as JournalEntry
      } catch {
        throw new StoreCorruptError(
          `journal.ndjson has a corrupt (non-tail) line — fail closed (§6.1)`,
        )
      }
      if (
        (entry.op !== 'put' && entry.op !== 'delete' && entry.op !== 'cache_refresh') ||
        typeof entry.uuid !== 'string' ||
        typeof entry.entity_type !== 'string'
      ) {
        throw new StoreCorruptError(`journal.ndjson has a malformed entry: ${line.slice(0, 120)}`)
      }
      const file = this.entityPath(entry.entity_type, entry.uuid)
      if (entry.op === 'delete') {
        if (await pathExists(file)) {
          await fsp.rm(file, { force: true })
          replayed++
        }
        continue
      }
      if (!entry.record || typeof entry.payload_hash !== 'string') {
        throw new StoreCorruptError(
          `journal.ndjson ${entry.op} entry is missing record/hash for ${entry.uuid}`,
        )
      }
      if (sha256Hex(canonicalJson(entry.record)) !== entry.payload_hash) {
        throw new StoreCorruptError(
          `journal.ndjson entry for ${entry.uuid} does not match its own payload_hash`,
        )
      }
      const existing = await this.readEntityFileRaw(entry.entity_type, entry.uuid)
      const stale =
        existing === null ||
        sha256Hex(canonicalJson(existing)) !== entry.payload_hash
      if (stale) {
        // Restore atomically, then confirm.
        await fsp.mkdir(path.dirname(file), { recursive: true })
        await atomicWriteFile(file, JSON.stringify(entry.record), this.tmpDir)
        replayed++
      }
    }

    if (cutAt >= 0) {
      // Truncate only the incomplete tail.
      const fh = await fsp.open(this.journalFile, 'r+')
      try {
        await fh.truncate(cutAt)
        await fh.sync()
      } finally {
        await fh.close()
      }
    } else if (replayed > 0) {
      // Everything verified or repaired — the journal can start clean.
      const fh = await fsp.open(this.journalFile, 'w')
      try {
        await fh.sync()
      } finally {
        await fh.close()
      }
    }
  }

  private async readEntityFileRaw(
    type: string,
    uuid: string,
  ): Promise<StoredEntityRecord | null> {
    const file = this.entityPath(type, uuid)
    let text: string
    try {
      text = await fsp.readFile(file, 'utf8')
    } catch {
      return null
    }
    try {
      return JSON.parse(text) as StoredEntityRecord
    } catch {
      return null
    }
  }

  /**
   * Read one entity; on a corrupt file attempt journal repair first, then
   * fail closed if unrecoverable (§6.1).
   */
  private async getEntityByUuidOnly(uuid: string): Promise<StoredEntityRecord | null> {
    for (const type of await this.listEntityTypes()) {
      const rec = await this.getEntity(type, uuid)
      if (rec) return rec
    }
    return null
  }

  private async deleteEntityByUuidOnly(uuid: string): Promise<void> {
    for (const type of await this.listEntityTypes()) {
      const file = this.entityPath(type, uuid)
      if (await pathExists(file)) {
        await this.appendJournal({
          op: 'delete',
          entity_type: type,
          uuid,
          payload_hash: '',
          ts: isodatetime(),
        })
        await fsp.rm(file, { force: true })
      }
    }
  }

  // ==========================================================================
  // Header
  // ==========================================================================

  getHeader(): StoreHeader {
    if (!this.header) {
      throw new AppkitError('store is not open — await LocalStore.open() first', 'store_not_open')
    }
    return { ...this.header }
  }

  /** Atomically update the pinned instance identity in store.json. */
  async setInstanceId(instanceId: string | null): Promise<void> {
    if (!this.header) {
      throw new AppkitError('store is not open — await LocalStore.open() first', 'store_not_open')
    }
    const updated: StoreHeader = { ...this.header, instance_id: instanceId }
    await atomicWriteFile(this.storeFile, JSON.stringify(updated, null, 2), this.tmpDir, 0o600)
    this.header = updated
  }

  // ==========================================================================
  // Entities (§6.2 opaque uuids; §7.2 read-only guard)
  // ==========================================================================

  /** Mint a fresh internal uuid: plain UUIDv4, never core_-prefixed (§6.2). */
  mintInternalUuid(): string {
    return randomUUID()
  }

  private async assertNotDrained(internalUuid: string): Promise<void> {
    const remap = await this.getRemap()
    const global = remap[internalUuid]
    if (global) throw new DrainedRecordReadOnlyError(internalUuid, global)
  }

  /**
   * Create or update an entity. Accepts a fresh uuid or an existing opaque
   * internal uuid (migrated UUIDv7s welcome); rejects core_-prefixed ids
   * and path-unsafe strings. Throws `DrainedRecordReadOnlyError` when the
   * record is already drained (§7.2).
   */
  async putEntity(input: PutEntityInput): Promise<StoredEntityRecord> {
    this.assertOpen()
    validateType(input.type)
    validateSegment(input.internal_uuid, 'internal uuid')
    if (input.payload === null || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
      throw new AppkitError('payload must be a JSON object', 'invalid_payload')
    }
    await this.assertNotDrained(input.internal_uuid)
    const existing = await this.readEntityFileRaw(input.type, input.internal_uuid)
    const now = isodatetime()
    const record: StoredEntityRecord = {
      internal_uuid: input.internal_uuid,
      type: input.type,
      payload: input.payload,
      client_created_at: input.client_created_at ?? existing?.client_created_at ?? now,
      client_updated_at: input.client_updated_at ?? now,
      revision: (existing?.revision ?? 0) + 1,
    }
    await this.writeEntityFile(record, 'put')
    return record
  }

  /** Read one entity (null when absent). Corrupt files attempt journal repair, then fail closed. */
  async getEntity(type: string, uuid: string): Promise<StoredEntityRecord | null> {
    this.assertOpen()
    const raw = await this.readEntityFileRaw(type, uuid)
    if (raw !== null) {
      if (!raw || typeof raw !== 'object' || raw.internal_uuid !== uuid || raw.type !== type) {
        const repaired = await this.repairFromJournal(type, uuid)
        if (!repaired) {
          throw new StoreCorruptError(`entity file for ${type}/${uuid} is corrupt`)
        }
        return repaired
      }
      return raw
    }
    const file = this.entityPath(type, uuid)
    if (await pathExists(file)) {
      const repaired = await this.repairFromJournal(type, uuid)
      if (!repaired) {
        throw new StoreCorruptError(`entity file for ${type}/${uuid} is corrupt`)
      }
      return repaired
    }
    return null
  }

  private async repairFromJournal(
    type: string,
    uuid: string,
  ): Promise<StoredEntityRecord | null> {
    let text: string
    try {
      text = await fsp.readFile(this.journalFile, 'utf8')
    } catch {
      return null
    }
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line.trim()) continue
      let entry: JournalEntry
      try {
        entry = JSON.parse(line) as JournalEntry
      } catch {
        continue // torn tail line
      }
      if (entry.uuid !== uuid || entry.entity_type !== type) continue
      if ((entry.op === 'put' || entry.op === 'cache_refresh') && entry.record) {
        if (sha256Hex(canonicalJson(entry.record)) !== entry.payload_hash) continue
        const file = this.entityPath(type, uuid)
        await fsp.mkdir(path.dirname(file), { recursive: true })
        await atomicWriteFile(file, JSON.stringify(entry.record), this.tmpDir)
        return entry.record
      }
      if (entry.op === 'delete') {
        await fsp.rm(this.entityPath(type, uuid), { force: true })
        return null
      }
    }
    return null
  }

  /** Delete an undrained entity (journaled first so a crash cannot resurrect it). */
  async deleteEntity(type: string, uuid: string): Promise<void> {
    this.assertOpen()
    validateType(type)
    validateSegment(uuid, 'internal uuid')
    await this.assertNotDrained(uuid)
    const file = this.entityPath(type, uuid)
    if (!(await pathExists(file))) return
    await this.appendJournal({
      op: 'delete',
      entity_type: type,
      uuid,
      payload_hash: '',
      ts: isodatetime(),
    })
    await fsp.rm(file, { force: true })
  }

  async listEntityUuids(type: string): Promise<string[]> {
    this.assertOpen()
    validateType(type)
    const dir = resolveInside(this.entitiesDir, type)
    try {
      const names = await fsp.readdir(dir)
      return names
        .filter((n) => n.endsWith('.json'))
        .map((n) => n.slice(0, -'.json'.length))
        .sort()
    } catch {
      return []
    }
  }

  async listEntityTypes(): Promise<string[]> {
    this.assertOpen()
    try {
      const names = await fsp.readdir(this.entitiesDir, { withFileTypes: true })
      return names.filter((n) => n.isDirectory()).map((n) => n.name).sort()
    } catch {
      return []
    }
  }

  /** All stored records across types (drain's pending scan). */
  async listAllEntities(): Promise<StoredEntityRecord[]> {
    this.assertOpen()
    const out: StoredEntityRecord[] = []
    for (const type of await this.listEntityTypes()) {
      for (const uuid of await this.listEntityUuids(type)) {
        const rec = await this.getEntity(type, uuid)
        if (rec) out.push(rec)
      }
    }
    return out
  }

  // ==========================================================================
  // Read-only-after-drain guard (§7.2)
  // ==========================================================================

  /**
   * Refresh the local read-only cache copy of an ALREADY-drained record.
   * Allowed only when the record is in remap.json — i.e. only after a live
   * Core `POST /mg op:"edit"` confirmed 200 OK (§7.2).
   */
  async refreshDrainedCache(record: StoredEntityRecord): Promise<void> {
    this.assertOpen()
    validateType(record.type)
    validateSegment(record.internal_uuid, 'internal uuid')
    const remap = await this.getRemap()
    const global = remap[record.internal_uuid]
    if (!global) {
      throw new AppkitError(
        `refreshDrainedCache refuses ${record.internal_uuid}: it is not drained — ` +
          `mutate undrained records with putEntity (§7.2)`,
        'cache_refresh_not_drained',
      )
    }
    const existing = await this.readEntityFileRaw(record.type, record.internal_uuid)
    await this.writeEntityFile(
      {
        ...record,
        internal_uuid: record.internal_uuid,
        revision: (existing?.revision ?? record.revision ?? 0) + 1,
        client_updated_at: record.client_updated_at ?? isodatetime(),
      },
      'cache_refresh',
    )
  }

  // ==========================================================================
  // Remap (§7.4)
  // ==========================================================================

  async hasRemapFile(): Promise<boolean> {
    return pathExists(this.remapFile)
  }

  async getRemap(): Promise<RemapTable> {
    const remap = await readJsonFile<RemapTable>(this.remapFile)
    if (remap === null) return {}
    if (typeof remap !== 'object' || Array.isArray(remap)) {
      throw new StoreCorruptError('remap.json is not a JSON object')
    }
    return remap
  }

  async getGlobalUuid(internalUuid: string): Promise<string | null> {
    const remap = await this.getRemap()
    return remap[internalUuid] ?? null
  }

  /** Atomically merge local→global mappings into remap.json — never drops prior entries (§7.4). */
  async recordRemap(mappings: RemapTable): Promise<void> {
    this.assertOpen()
    if (typeof mappings !== 'object' || mappings === null) {
      throw new AppkitError('mappings must be an object', 'invalid_remap')
    }
    const current = await this.getRemap()
    for (const [internal, global] of Object.entries(mappings)) {
      validateRemapKey(internal)
      if (typeof global !== 'string' || !global) {
        throw new AppkitError(`invalid global uuid for ${internal}`, 'invalid_remap')
      }
      const prior = current[internal]
      if (prior !== undefined && prior !== global) {
        throw new StoreCorruptError(
          `remap conflict for ${internal}: ${prior} vs ${global} — this would double-mint`,
        )
      }
      current[internal] = global
    }
    await atomicWriteFile(this.remapFile, JSON.stringify(current, null, 2), this.tmpDir, 0o600)
  }

  // ==========================================================================
  // Drain log (§7.5)
  // ==========================================================================

  async appendDrainLog(entry: DrainLogEntry): Promise<void> {
    this.assertOpen()
    const fh = await fsp.open(this.drainLogFile, 'a')
    try {
      await fh.write(`${JSON.stringify(entry)}\n`)
      await fh.sync()
    } finally {
      await fh.close()
    }
  }

  /** Read all drain log entries; a torn trailing line is ignored (crash mid-append). */
  async readDrainLog(): Promise<DrainLogEntry[]> {
    this.assertOpen()
    let text: string
    try {
      text = await fsp.readFile(this.drainLogFile, 'utf8')
    } catch {
      return []
    }
    const lines = text.split('\n')
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    const out: DrainLogEntry[] = []
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line) as DrainLogEntry)
      } catch {
        break // torn tail — ignore
      }
    }
    return out
  }

  // ==========================================================================
  // App-local files (§6.1 — strictly inside <rootDir>/app_local/)
  // ==========================================================================

  async readAppLocalJson<T>(relPath: string): Promise<T | null> {
    this.assertOpen()
    const file = resolveInside(this.appLocalDir, relPath)
    try {
      const text = await fsp.readFile(file, 'utf8')
      return JSON.parse(text) as T
    } catch {
      return null
    }
  }

  async readAppLocalText(relPath: string): Promise<string | null> {
    this.assertOpen()
    const file = resolveInside(this.appLocalDir, relPath)
    try {
      return await fsp.readFile(file, 'utf8')
    } catch {
      return null
    }
  }

  async writeAppLocalJson(relPath: string, value: unknown): Promise<void> {
    this.assertOpen()
    const file = resolveInside(this.appLocalDir, relPath)
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await atomicWriteFile(file, JSON.stringify(value, null, 2), this.tmpDir)
  }

  async appendAppLocalLine(relPath: string, line: string): Promise<void> {
    this.assertOpen()
    const file = resolveInside(this.appLocalDir, relPath)
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const fh = await fsp.open(file, 'a')
    try {
      await fh.write(`${line}\n`)
      await fh.sync()
    } finally {
      await fh.close()
    }
  }

  /** List files (not directories) under an app_local subdirectory, as names relative to it. */
  async listAppLocalFiles(relDir: string): Promise<string[]> {
    this.assertOpen()
    const dir = resolveInside(this.appLocalDir, relDir)
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true })
      return entries.filter((e) => e.isFile()).map((e) => e.name).sort()
    } catch {
      return []
    }
  }

  // ==========================================================================
  // Blobs (§6.1 — content-addressed, strictly inside <rootDir>/blobs/)
  // ==========================================================================

  /** Store bytes content-addressed by their sha256; returns the hex hash. */
  async putBlob(bytes: Uint8Array): Promise<string> {
    this.assertOpen()
    const hash = sha256Hex(bytes)
    const file = this.blobPath(hash)
    if (!(await pathExists(file))) {
      await atomicWriteFile(file, bytes, this.tmpDir)
    }
    return hash
  }

  async getBlob(hash: string): Promise<Uint8Array | null> {
    this.assertOpen()
    const file = this.blobPath(hash)
    try {
      return new Uint8Array(await fsp.readFile(file))
    } catch {
      return null
    }
  }

  private blobPath(hash: string): string {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new AppkitError(`invalid blob hash: ${JSON.stringify(hash)}`, 'invalid_blob_hash')
    }
    return resolveInside(this.blobsDir, hash)
  }

  // ==========================================================================

  private assertOpen(): void {
    if (!this.header) {
      throw new AppkitError('store is not open — await LocalStore.open() first', 'store_not_open')
    }
  }
}
