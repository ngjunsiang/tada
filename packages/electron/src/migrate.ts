/**
 * One-time legacy store migration (`~/.local/share/tada/` → §6 local JSON
 * store root) + the automated verifier, implementing
 * `notes/tada-electron-migration-verification-recipe.md` VERBATIM (§13.2).
 *
 * Safety invariants (recipe §1):
 *   - the source root is opened READ-ONLY (no create/truncate/rename under
 *     it — any write attempt is a hard abort by construction);
 *   - no path aliasing (equal or nested in either direction → refuse);
 *   - pre/post source manifest SHA-256 must match (any difference proves a
 *     write to the source → hard failure);
 *   - idempotent re-run: identical inputs → `migrated: 0, skipped: <total>`
 *     and an identical target manifest hash.
 *
 * The verifier is verify-only by construction: it never fixes, repairs, or
 * mutates anything.
 */
import { promises as fsp } from 'node:fs'
import { realpathSync } from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DateTime } from 'luxon'

import {
  AppkitError,
  LocalStore,
  canonicalJson,
  sha256Hex,
  stripAppLocal,
  type StoredEntityRecord,
} from '@memogarden/appkit'
import { entityToItem, entityToTemplate, itemToTaskPayload, templateToRecurrencePayload, DEFAULT_TADA_ZONE } from './mapping.js'

// ============================================================================
// Errors
// ============================================================================

export class MigrationError extends AppkitError {
  constructor(message: string, code = 'migration_error') {
    super(message, code)
    this.name = 'MigrationError'
  }
}

// ============================================================================
// Manifests (recipe §1/§4 — the "source untouched" witness)
// ============================================================================

export interface ManifestEntry {
  /** Sorted relative POSIX path under the root. */
  path: string
  size: number
  sha256: string
}

export interface DirectoryManifest {
  root: string
  entries: ManifestEntry[]
  /** sha256 of the canonical JSON of the sorted entry list. */
  digest: string
}

/** Read-only traversal: (sorted rel POSIX path, size, sha256) for every file. */
export async function computeDirectoryManifest(rootDir: string): Promise<DirectoryManifest> {
  const root = path.resolve(rootDir)
  const stat = await fsp.stat(root).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    throw new MigrationError(`manifest root is not a directory: ${root}`, 'manifest_root_missing')
  }
  const entries: ManifestEntry[] = []
  async function walk(dir: string): Promise<void> {
    const names = (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const dirent of names) {
      const abs = path.join(dir, dirent.name)
      if (dirent.isDirectory()) {
        await walk(abs)
      } else if (dirent.isFile()) {
        const bytes = await fsp.readFile(abs)
        entries.push({
          path: path.relative(root, abs).split(path.sep).join('/'),
          size: bytes.byteLength,
          sha256: sha256Hex(bytes),
        })
      }
      // symlinks/others: skipped deliberately — the legacy store has none
    }
  }
  await walk(root)
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { root, entries, digest: sha256Hex(canonicalJson(entries)) }
}

function resolvedExisting(dir: string): string {
  try {
    return require('node:fs').realpathSync(dir) as string
  } catch {
    return path.resolve(dir)
  }
}

/**
 * Refuse to run when the target equals the source or nests inside it in
 * either direction (both realpath'd; non-existent leaves resolved).
 */
export function assertNoPathAliasing(sourceDir: string, targetDir: string): void {
  const source = (() => {
    try {
      return realpathSync(sourceDir)
    } catch {
      return path.resolve(sourceDir)
    }
  })()
  const target = (() => {
    try {
      return realpathSync(targetDir)
    } catch {
      return path.resolve(targetDir)
    }
  })()
  if (source === target) {
    throw new MigrationError(
      `path aliasing: source and target are the same directory (${source})`,
      'path_aliasing',
    )
  }
  const a = source.endsWith(path.sep) ? source : source + path.sep
  const b = target.endsWith(path.sep) ? target : target + path.sep
  if (target.startsWith(a) || source.startsWith(b)) {
    throw new MigrationError(
      `path aliasing: source (${source}) and target (${target}) nest inside each other`,
      'path_aliasing',
    )
  }
}

// ============================================================================
// Migration (recipe §2 mapping rows)
// ============================================================================

export interface MigrationRowCounts {
  migrated: number
  skipped: number
  /** Count of source rows seen (0 when the source row is absent entirely). */
  source: number
  /** Whether the source row existed at all (absent rows still verify 1:1). */
  sourcePresent: boolean
}

export interface MigrationReport {
  preSourceManifestHash: string
  postSourceManifestHash: string
  migrated: number
  skipped: number
  counts: {
    items: MigrationRowCounts
    series: MigrationRowCounts
    snapshots: MigrationRowCounts
    appliedOps: MigrationRowCounts
    notifyState: MigrationRowCounts
    ticktickMap: MigrationRowCounts
    syncLog: MigrationRowCounts
  }
  /** Excluded rows that WERE present in the source (web-push retires). */
  excludedPresentInSource: string[]
}

export interface MigrateLegacyTadaStoreOptions {
  sourceDir: string
  targetDir: string
  /** Journal zone for naive→UTC conversion; default Asia/Singapore. */
  defaultZone?: string
}

/** Web-push rows that retire with `tada.service` — never migrated (recipe §2). */
export const EXCLUDED_PATHS = ['notify/vapid.json', 'notify/subscriptions.json']

function rowCounts(): MigrationRowCounts {
  return { migrated: 0, skipped: 0, source: 0, sourcePresent: false }
}

/** Atomic byte write staged in `tmpDir`, renamed into place. */
async function atomicWriteBytes(target: string, bytes: Uint8Array, tmpDir: string): Promise<void> {
  const tmp = path.join(tmpDir, `${path.basename(target)}-${randomBytes(6).toString('hex')}.tmp`)
  const fh = await fsp.open(tmp, 'w')
  try {
    await fh.writeFile(bytes)
    await fh.sync()
  } finally {
    await fh.close()
  }
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.rename(tmp, target)
}

async function readBytes(file: string): Promise<Buffer | null> {
  try {
    return await fsp.readFile(file)
  } catch {
    return null
  }
}

async function readJsonFile<T>(file: string): Promise<T | null> {
  const bytes = await readBytes(file)
  if (bytes === null) return null
  try {
    return JSON.parse(bytes.toString('utf8')) as T
  } catch {
    throw new MigrationError(`source file is not valid JSON: ${file}`, 'source_corrupt')
  }
}

/** List `*.json` file stems in a directory (absent dir → null). */
async function listJsonStems(dir: string): Promise<string[] | null> {
  try {
    const names = await fsp.readdir(dir)
    return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)).sort()
  } catch {
    return null
  }
}

async function countLines(bytes: Buffer): Promise<number> {
  const text = bytes.toString('utf8')
  if (text === '') return 0
  return text.split('\n').filter((l, i, arr) => l !== '' || i < arr.length - 1).length
}

export async function migrateLegacyTadaStore(
  opts: MigrateLegacyTadaStoreOptions,
): Promise<MigrationReport> {
  const zone = opts.defaultZone ?? DEFAULT_TADA_ZONE
  const sourceDir = path.resolve(opts.sourceDir)
  const targetDir = path.resolve(opts.targetDir)

  // Pre-flight: source exists, read-only intent, no aliasing (recipe §1).
  const sourceStat = await fsp.stat(sourceDir).catch(() => null)
  if (!sourceStat || !sourceStat.isDirectory()) {
    throw new MigrationError(`source root is not a directory: ${sourceDir}`, 'source_missing')
  }
  assertNoPathAliasing(sourceDir, targetDir)

  const pre = await computeDirectoryManifest(sourceDir)

  // Target store: open/initialize (store.json, journal, dirs — all §6.1).
  const store = await LocalStore.open({ appSlug: 'tada', rootDir: targetDir })
  // Recipe §2 scaffolding: `remap.json` initialized {} and `drain_log.ndjson`
  // empty at rest — LocalStore only creates both on first use, so the
  // migration pins the at-rest layout explicitly.
  if (!(await store.hasRemapFile())) {
    await store.recordRemap({})
  }
  {
    const drainLogPath = path.join(targetDir, 'drain_log.ndjson')
    if ((await readBytes(drainLogPath)) === null) {
      await atomicWriteBytes(drainLogPath, new Uint8Array(0), path.join(targetDir, 'tmp'))
    }
  }
  const counts = {
    items: rowCounts(),
    series: rowCounts(),
    snapshots: rowCounts(),
    appliedOps: rowCounts(),
    notifyState: rowCounts(),
    ticktickMap: rowCounts(),
    syncLog: rowCounts(),
  }

  // --- items/<uid>.json → entities/Task/<uid>.json ---------------------------
  const itemStems = await listJsonStems(path.join(sourceDir, 'items'))
  counts.items.sourcePresent = itemStems !== null
  for (const uid of itemStems ?? []) {
    counts.items.source++
    const item = await readJsonFile<Record<string, unknown>>(path.join(sourceDir, 'items', `${uid}.json`))
    if (!item || typeof item !== 'object' || typeof item['uid'] !== 'string') {
      throw new MigrationError(`items/${uid}.json has no uid`, 'source_corrupt')
    }
    const payload = itemToTaskPayload(item as never, zone)
    const existing = await store.getEntity('Task', uid)
    if (existing && canonicalJson(existing.payload) === canonicalJson(payload)) {
      counts.items.skipped++
      continue
    }
    const created = typeof item['createdAt'] === 'string' ? item['createdAt'] : undefined
    const updated = typeof item['updatedAt'] === 'string' ? item['updatedAt'] : undefined
    await store.putEntity({
      internal_uuid: uid,
      type: 'Task',
      payload,
      ...(created ? { client_created_at: isoOf(created, String(item['timeZone'] ?? zone)) } : {}),
      ...(updated ? { client_updated_at: isoOf(updated, String(item['timeZone'] ?? zone)) } : {}),
    })
    counts.items.migrated++
  }

  // --- series/<uid>.json → entities/Recurrence/<uid>.json --------------------
  const seriesStems = await listJsonStems(path.join(sourceDir, 'series'))
  counts.series.sourcePresent = seriesStems !== null
  for (const uid of seriesStems ?? []) {
    counts.series.source++
    const template = await readJsonFile<Record<string, unknown>>(path.join(sourceDir, 'series', `${uid}.json`))
    if (!template || typeof template !== 'object' || typeof template['uid'] !== 'string') {
      throw new MigrationError(`series/${uid}.json has no uid`, 'source_corrupt')
    }
    const payload = templateToRecurrencePayload(template as never, zone)
    const existing = await store.getEntity('Recurrence', uid)
    if (existing && canonicalJson(existing.payload) === canonicalJson(payload)) {
      counts.series.skipped++
      continue
    }
    const created = typeof template['createdAt'] === 'string' ? template['createdAt'] : undefined
    const updated = typeof template['updatedAt'] === 'string' ? template['updatedAt'] : undefined
    await store.putEntity({
      internal_uuid: uid,
      type: 'Recurrence',
      payload,
      ...(created ? { client_created_at: isoOf(created, String(template['timeZone'] ?? zone)) } : {}),
      ...(updated ? { client_updated_at: isoOf(updated, String(template['timeZone'] ?? zone)) } : {}),
    })
    counts.series.migrated++
  }

  // --- byte-identical relocations (snapshots + app_local files) --------------
  const copyRow = async (
    relSource: string,
    relTarget: string,
    row: MigrationRowCounts,
    isDir: boolean,
  ): Promise<void> => {
    if (isDir) {
      const stems = await listJsonStems(path.join(sourceDir, relSource))
      row.sourcePresent = stems !== null
      for (const stem of stems ?? []) {
        row.source++
        const src = await readBytes(path.join(sourceDir, relSource, `${stem}.json`))
        if (src === null) continue
        const dst = path.join(targetDir, 'app_local', relTarget, `${stem}.json`)
        const existingBytes = await readBytes(dst)
        if (existingBytes && existingBytes.equals(src)) {
          row.skipped++
          continue
        }
        await atomicWriteBytes(dst, src, path.join(targetDir, 'tmp'))
        row.migrated++
      }
      return
    }
    row.sourcePresent = (await readBytes(path.join(sourceDir, relSource))) !== null
    if (!row.sourcePresent) return
    row.source = 1
    const src = (await readBytes(path.join(sourceDir, relSource)))!
    const dst = path.join(targetDir, 'app_local', relTarget)
    const existingBytes = await readBytes(dst)
    if (existingBytes && existingBytes.equals(src)) {
      row.skipped++
      return
    }
    await atomicWriteBytes(dst, src, path.join(targetDir, 'tmp'))
    row.migrated++
  }

  await copyRow('snapshots', 'snapshots', counts.snapshots, true)
  await copyRow('applied-ops.json', 'applied-ops.json', counts.appliedOps, false)
  await copyRow('notify/state.json', 'notify/state.json', counts.notifyState, false)
  await copyRow('import/ticktick-map.json', 'import/ticktick-map.json', counts.ticktickMap, false)
  await copyRow('import/sync-log.jsonl', 'import/sync-log.jsonl', counts.syncLog, false)

  // --- exclusions (web-push retires with tada.service; recipe §2) ------------
  const excludedPresentInSource: string[] = []
  for (const rel of EXCLUDED_PATHS) {
    if ((await readBytes(path.join(sourceDir, rel))) !== null) {
      excludedPresentInSource.push(rel)
    }
  }

  // --- source immutability (recipe §4) ---------------------------------------
  const post = await computeDirectoryManifest(sourceDir)
  if (post.digest !== pre.digest) {
    throw new MigrationError(
      'source manifest hash changed during migration — a write to the source occurred; ' +
        'treat this run as unsafe (recipe §4)',
      'source_mutated',
    )
  }

  return {
    preSourceManifestHash: pre.digest,
    postSourceManifestHash: post.digest,
    migrated:
      counts.items.migrated + counts.series.migrated + counts.snapshots.migrated +
      counts.appliedOps.migrated + counts.notifyState.migrated + counts.ticktickMap.migrated +
      counts.syncLog.migrated,
    skipped:
      counts.items.skipped + counts.series.skipped + counts.snapshots.skipped +
      counts.appliedOps.skipped + counts.notifyState.skipped + counts.ticktickMap.skipped +
      counts.syncLog.skipped,
    counts,
    excludedPresentInSource,
  }
}

function isoOf(naive: string, zone: string): string {
  // Same conversion as the payload's start_at; fall back to wall-clock ISO so
  // a record header always carries a valid ISO timestamp.
  const dt = DateTime.fromISO(naive, { zone })
  if (!dt.isValid) return new Date().toISOString()
  return dt.toUTC().toISO({ suppressMilliseconds: true }) ?? new Date().toISOString()
}

// ============================================================================
// Verifier (recipe §2–§4) — verify-only by construction
// ============================================================================

export interface VerifyInvariant {
  id: string
  pass: boolean
  expected?: unknown
  actual?: unknown
  detail?: string
}

export interface SpotCheckResult {
  id: string
  category: string
  present: boolean
  pass: boolean
  uid?: string
  sourceSha256?: string
  reconstructedSha256?: string
  detail?: string
}

export interface VerifyReport {
  ok: boolean
  invariants: VerifyInvariant[]
  spotChecks: SpotCheckResult[]
  mismatches: string[]
  sourceManifestHash: string
  targetManifestHash: string
  counts: Record<string, unknown>
}

export interface VerifyTadaMigrationOptions {
  sourceDir: string
  targetDir: string
  expectedSourceManifestHash?: string
  defaultZone?: string
}

interface SpotEntity {
  id: string
  category: string
  type: 'Task' | 'Recurrence'
  uid?: string
  date?: string
}

export async function verifyTadaMigration(
  opts: VerifyTadaMigrationOptions,
): Promise<VerifyReport> {
  const zone = opts.defaultZone ?? DEFAULT_TADA_ZONE
  const sourceDir = path.resolve(opts.sourceDir)
  const targetDir = path.resolve(opts.targetDir)
  const invariants: VerifyInvariant[] = []
  const spotChecks: SpotCheckResult[] = []
  const mismatches: string[] = []
  const push = (inv: VerifyInvariant): void => {
    invariants.push(inv)
    if (!inv.pass) mismatches.push(`${inv.id}: expected ${JSON.stringify(inv.expected)} got ${JSON.stringify(inv.actual)}${inv.detail ? ` — ${inv.detail}` : ''}`)
  }

  // --- §1 pre-flight ----------------------------------------------------------
  const sourceStat = await fsp.stat(sourceDir).catch(() => null)
  if (!sourceStat || !sourceStat.isDirectory()) {
    throw new MigrationError(`source root is not a directory: ${sourceDir}`, 'source_missing')
  }
  let aliasOk = true
  try {
    assertNoPathAliasing(sourceDir, targetDir)
  } catch (err) {
    aliasOk = false
    push({ id: 'no_path_aliasing', pass: false, detail: (err as Error).message })
  }
  if (aliasOk) push({ id: 'no_path_aliasing', pass: true })

  const sourceManifest = await computeDirectoryManifest(sourceDir)
  const targetManifest = await computeDirectoryManifest(targetDir)

  // --- §2 mapping rows: 1:1 counts + content identity -------------------------
  const targetDirHas = async (rel: string): Promise<boolean> =>
    (await readBytes(path.join(targetDir, rel))) !== null

  // items / series / snapshots: count + per-file presence
  const countRows: Array<{
    id: string
    sourceRel: string
    targetRel: string
    targetRoot: string
  }> = [
    { id: 'count_items', sourceRel: 'items', targetRel: 'Task', targetRoot: 'entities' },
    { id: 'count_series', sourceRel: 'series', targetRel: 'Recurrence', targetRoot: 'entities' },
    { id: 'count_snapshots', sourceRel: 'snapshots', targetRel: 'snapshots', targetRoot: 'app_local' },
  ]
  const counts: Record<string, unknown> = {}
  for (const row of countRows) {
    const sourceStems = (await listJsonStems(path.join(sourceDir, row.sourceRel))) ?? []
    const targetStems =
      (await listJsonStems(path.join(targetDir, row.targetRoot, row.targetRel))) ?? []
    const missing = sourceStems.filter((s) => !targetStems.includes(s))
    const extra = targetStems.filter((s) => !sourceStems.includes(s))
    counts[row.id] = { source: sourceStems.length, target: targetStems.length }
    push({
      id: row.id,
      pass: missing.length === 0 && extra.length === 0,
      expected: sourceStems.length,
      actual: targetStems.length,
      detail:
        missing.length || extra.length
          ? `missing in target: ${missing.slice(0, 20).join(', ')}; unexpected in target: ${extra.slice(0, 20).join(', ')}`
          : undefined,
    })
  }

  // byte-identical single-file rows
  const byteRows: Array<{ id: string; rel: string; targetRel: string }> = [
    { id: 'content_applied_ops', rel: 'applied-ops.json', targetRel: 'app_local/applied-ops.json' },
    { id: 'content_notify_state', rel: 'notify/state.json', targetRel: 'app_local/notify/state.json' },
    { id: 'content_ticktick_map', rel: 'import/ticktick-map.json', targetRel: 'app_local/import/ticktick-map.json' },
  ]
  for (const row of byteRows) {
    const sourceBytes = await readBytes(path.join(sourceDir, row.rel))
    const targetBytes = await readBytes(path.join(targetDir, row.targetRel))
    if (sourceBytes === null && targetBytes === null) {
      counts[row.id] = { present: false }
      push({ id: row.id, pass: true, detail: 'absent on both sides (1:1)' })
      continue
    }
    if (sourceBytes === null || targetBytes === null) {
      counts[row.id] = { present: sourceBytes !== null }
      push({
        id: row.id,
        pass: false,
        expected: sourceBytes === null ? 'absent' : 'present',
        actual: targetBytes === null ? 'absent' : 'present',
      })
      continue
    }
    // canonical JSON identical (byte layout may differ between writer versions)
    const sourceJson = JSON.parse(sourceBytes.toString('utf8')) as unknown
    const targetJson = JSON.parse(targetBytes.toString('utf8')) as unknown
    const identical = canonicalJson(sourceJson) === canonicalJson(targetJson)
    counts[row.id] = { present: true, identical }
    if (row.id === 'content_ticktick_map' && typeof sourceJson === 'object' && sourceJson !== null) {
      const srcMap = sourceJson as Record<string, unknown>
      counts['ticktick_map_sections'] = {
        open: Object.keys((srcMap['open'] as Record<string, unknown>) ?? {}).length,
        completed: Object.keys((srcMap['completed'] as Record<string, unknown>) ?? {}).length,
      }
    }
    push({
      id: row.id,
      pass: identical,
      expected: sha256Hex(canonicalJson(sourceJson)),
      actual: sha256Hex(canonicalJson(targetJson)),
      detail: row.rel,
    })
  }

  // sync-log.jsonl: line count + whole-file SHA-256 (byte-identical)
  {
    const sourceBytes = await readBytes(path.join(sourceDir, 'import/sync-log.jsonl'))
    const targetBytes = await readBytes(path.join(targetDir, 'app_local/import/sync-log.jsonl'))
    if (sourceBytes === null && targetBytes === null) {
      counts['content_sync_log'] = { present: false, lines: 0 }
      push({ id: 'content_sync_log', pass: true, detail: 'absent on both sides (1:1)' })
    } else if (sourceBytes === null || targetBytes === null) {
      counts['content_sync_log'] = { present: sourceBytes !== null }
      push({
        id: 'content_sync_log',
        pass: false,
        expected: sourceBytes === null ? 'absent' : 'present',
        actual: targetBytes === null ? 'absent' : 'present',
      })
    } else {
      const sourceLines = await countLines(sourceBytes)
      const targetLines = await countLines(targetBytes)
      const sameHash = sha256Hex(sourceBytes) === sha256Hex(targetBytes)
      counts['content_sync_log'] = { present: true, lines: sourceLines, identical: sameHash }
      push({
        id: 'content_sync_log',
        pass: sameHash && sourceLines === targetLines,
        expected: { lines: sourceLines, sha256: sha256Hex(sourceBytes) },
        actual: { lines: targetLines, sha256: sha256Hex(targetBytes) },
      })
    }
  }

  // --- exclusions: vapid + subscriptions must NOT be in the target ------------
  for (const rel of EXCLUDED_PATHS) {
    const id = `excluded_${rel.replace(/[/.]/g, '_')}_absent`
    const leaked = await targetDirHas(rel) || await targetDirHas(path.join('app_local', rel))
    push({ id, pass: !leaked, expected: 'absent from target', actual: leaked ? 'present' : 'absent' })
  }

  // --- store scaffolding (recipe §2) --------------------------------------------
  const storeJson = await readJsonFile<Record<string, unknown>>(path.join(targetDir, 'store.json'))
  if (!storeJson) {
    push({ id: 'scaffold_store_json', pass: false, expected: 'present with header', actual: 'missing' })
  } else {
    const uuidOk =
      typeof storeJson['uuid_seed'] === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(storeJson['uuid_seed'] as string)
    const headerOk =
      storeJson['schema_version'] === 1 &&
      storeJson['app_slug'] === 'tada' &&
      storeJson['instance_id'] === null &&
      uuidOk &&
      typeof storeJson['created_at'] === 'string'
    push({
      id: 'scaffold_store_json',
      pass: headerOk,
      expected: '{schema_version:1, app_slug:"tada", instance_id:null, uuid_seed:<uuid>, created_at}',
      actual: storeJson,
    })
  }
  {
    const remap = await readJsonFile<Record<string, unknown>>(path.join(targetDir, 'remap.json'))
    const empty = remap !== null && typeof remap === 'object' && Object.keys(remap).length === 0
    push({ id: 'scaffold_remap_empty', pass: empty, expected: '{}', actual: remap })
  }
  {
    const drainLog = await readBytes(path.join(targetDir, 'drain_log.ndjson'))
    const lines = drainLog === null ? null : await countLines(drainLog)
    push({
      id: 'scaffold_drain_log_empty',
      pass: lines === 0,
      expected: 0,
      actual: lines,
      detail: drainLog === null ? 'file missing' : undefined,
    })
  }
  {
    const tmpEntries = await fsp.readdir(path.join(targetDir, 'tmp')).catch(() => null)
    const empty = tmpEntries !== null && tmpEntries.length === 0
    push({
      id: 'scaffold_tmp_empty',
      pass: empty,
      expected: '[]',
      actual: tmpEntries,
      detail: tmpEntries === null ? 'tmp/ missing' : undefined,
    })
  }
  {
    const blobsStat = await fsp.stat(path.join(targetDir, 'blobs')).catch(() => null)
    push({
      id: 'scaffold_blobs_present',
      pass: blobsStat !== null && blobsStat.isDirectory(),
      expected: 'directory present',
      actual: blobsStat ? 'directory' : 'missing',
    })
  }
  {
    const journal = await readBytes(path.join(targetDir, 'journal.ndjson'))
    push({
      id: 'scaffold_journal_present',
      pass: journal !== null,
      expected: 'present',
      actual: journal === null ? 'missing' : `${await countLines(journal)} lines`,
    })
  }

  // --- §3 full-corpus lossless round-trip --------------------------------------
  const entityRows: Array<{ type: 'Task' | 'Recurrence', sourceRel: string, map: (r: StoredEntityRecord) => unknown }> = [
    { type: 'Task', sourceRel: 'items', map: entityToItem },
    { type: 'Recurrence', sourceRel: 'series', map: entityToTemplate },
  ]
  const spotEntities: SpotEntity[] = []
  for (const row of entityRows) {
    const targetStems = (await listJsonStems(path.join(targetDir, 'entities', row.type))) ?? []
    for (const uid of targetStems) {
      const entityBytes = await readBytes(path.join(targetDir, 'entities', row.type, `${uid}.json`))
      const sourceBytes = await readBytes(path.join(sourceDir, row.sourceRel, `${uid}.json`))
      if (entityBytes === null || sourceBytes === null) {
        mismatches.push(`roundtrip: missing ${row.type}/${uid} (entity ${entityBytes === null ? 'target' : 'source'} side)`)
        continue
      }
      let entity: StoredEntityRecord
      try {
        entity = JSON.parse(entityBytes.toString('utf8')) as StoredEntityRecord
      } catch (err) {
        mismatches.push(`roundtrip: ${row.type}/${uid} target file is not valid JSON (${(err as Error).message})`)
        continue
      }
      let sourceJson: unknown
      try {
        sourceJson = JSON.parse(sourceBytes.toString('utf8'))
      } catch (err) {
        mismatches.push(`roundtrip: items/${uid} source file is not valid JSON (${(err as Error).message})`)
        continue
      }
      try {
        const reconstructed = row.map(entity)
        const sourceSha = sha256Hex(canonicalJson(sourceJson))
        const reconstructedSha = sha256Hex(canonicalJson(reconstructed))
        if (sourceSha !== reconstructedSha) {
          mismatches.push(`roundtrip: ${row.type}/${uid} mismatch source=${sourceSha} reconstructed=${reconstructedSha}`)
        }
        // Track spot-check candidates (source-side properties decide).
        trackSpotCandidates(row.type, sourceJson, uid, spotEntities)
      } catch (err) {
        mismatches.push(`roundtrip: ${row.type}/${uid} reconstruction failed: ${(err as Error).message}`)
      }
    }
  }

  const roundtripPass = mismatches.filter((m) => m.startsWith('roundtrip:')).length === 0
  push({
    id: 'roundtrip_full_corpus',
    pass: roundtripPass,
    expected: 'zero SHA-256 mismatches across every entity',
    actual: roundtripPass ? 'zero mismatches' : 'mismatches present (see full list)',
  })

  // --- §3 targeted category spot-checks (a)–(i) --------------------------------
  await runSpotChecks(spotEntities, opts, zone, spotChecks, push)

  // --- §4 source manifest hash ---------------------------------------------------
  if (opts.expectedSourceManifestHash !== undefined) {
    push({
      id: 'source_manifest_hash',
      pass: sourceManifest.digest === opts.expectedSourceManifestHash,
      expected: opts.expectedSourceManifestHash,
      actual: sourceManifest.digest,
    })
  }

  const ok = invariants.every((i) => i.pass) && spotChecks.every((s) => s.pass)
  return {
    ok,
    invariants,
    spotChecks,
    mismatches,
    sourceManifestHash: sourceManifest.digest,
    targetManifestHash: targetManifest.digest,
    counts,
  }
}

function trackSpotCandidates(
  type: 'Task' | 'Recurrence',
  sourceJson: unknown,
  uid: string,
  out: SpotEntity[],
): void {
  if (type !== 'Task') {
    const t = sourceJson as Record<string, unknown>
    if (typeof t['recurrenceRule'] === 'string' && t['recurrenceRule']) {
      out.push({ id: 'spot_h', category: '(h) recurring series template with recurrenceRule', type, uid })
    }
    return
  }
  const item = sourceJson as Record<string, unknown>
  if (item['status'] === 'confirmed' && item['start'] === undefined && item['kind'] !== 'event') {
    out.push({ id: 'spot_a', category: '(a) plain confirmed floating task', type, uid })
  }
  if (item['notify'] === true && Array.isArray(item['recoveries']) && item['recoveries'].length > 0 && item['start'] !== undefined) {
    out.push({ id: 'spot_b', category: '(b) scheduled task with notify + recoveries', type, uid })
  }
  if (typeof item['recurrenceOf'] === 'string' && item['recurrenceOf']) {
    out.push({ id: 'spot_c', category: '(c) recurrenceOf materialized occurrence', type, uid })
  }
  if (item['kind'] === 'event') {
    out.push({ id: 'spot_d', category: '(d) kind:"event" item', type, uid })
  }
  if (item['status'] === 'cancelled') {
    out.push({ id: 'spot_e', category: '(e) status:"cancelled" item', type, uid })
  }
  if (item['source'] === 'ticktick') {
    out.push({ id: 'spot_f', category: '(f) source:"ticktick" item', type, uid })
  }
  if (typeof item['followedFrom'] === 'string' && item['followedFrom']) {
    out.push({ id: 'spot_g', category: '(g) followedFrom chain item', type, uid })
  }
}

/** §3 spot-checks (a)–(i) + the Core-schema wire projection on the same records. */
async function runSpotChecks(
  candidates: SpotEntity[],
  opts: VerifyTadaMigrationOptions,
  zone: string,
  spotChecks: SpotCheckResult[],
  push: (inv: VerifyInvariant) => void,
): Promise<void> {
  const sourceDir = path.resolve(opts.sourceDir)
  const targetDir = path.resolve(opts.targetDir)
  void zone

  // (i) most recent daily snapshot — compare source vs target bytes.
  {
    const stems = (await listJsonStems(path.join(sourceDir, 'snapshots'))) ?? []
    const latest = stems.sort().at(-1)
    if (!latest) {
      spotChecks.push({
        id: 'spot_i',
        category: '(i) most recent daily snapshot',
        present: false,
        pass: false,
        detail: 'no snapshots in source',
      })
    } else {
      const sourceBytes = (await readBytes(path.join(sourceDir, 'snapshots', `${latest}.json`)))!
      const targetBytes = await readBytes(path.join(targetDir, 'app_local/snapshots', `${latest}.json`))
      const sourceSha = sha256Hex(sourceBytes)
      const targetSha = targetBytes === null ? null : sha256Hex(targetBytes)
      spotChecks.push({
        id: 'spot_i',
        category: '(i) most recent daily snapshot',
        present: true,
        pass: sourceSha === targetSha,
        uid: latest,
        sourceSha256: sourceSha,
        reconstructedSha256: targetSha ?? undefined,
        detail: targetBytes === null ? 'missing in target app_local/snapshots' : undefined,
      })
    }
  }

  // (a)–(h): pick one candidate per category (deterministic: first in uid order).
  const seen = new Map<string, SpotEntity>()
  for (const cand of candidates) if (!seen.has(cand.id)) seen.set(cand.id, cand)

  for (const [id, category] of [
    ['spot_a', '(a) plain confirmed floating task'],
    ['spot_b', '(b) scheduled task with notify:true and recoveries'],
    ['spot_c', '(c) recurrenceOf materialized occurrence'],
    ['spot_d', '(d) kind:"event" item'],
    ['spot_e', '(e) status:"cancelled" item'],
    ['spot_f', '(f) source:"ticktick" item'],
    ['spot_g', '(g) followedFrom chain item (allowed absent)'],
    ['spot_h', '(h) recurring series template with recurrenceRule'],
  ] as const) {
    const cand = seen.get(id)
    if (!cand || !cand.uid) {
      spotChecks.push({
        id,
        category,
        present: false,
        // (g) may legitimately be absent; every other category is expected by
        // the recipe when the census says the source carries one.
        pass: id === 'spot_g',
        detail: id === 'spot_g' ? 'no followedFrom items in source — reported absent, not a failure' : 'no candidate found in source',
      })
      continue
    }
    const entityBytes = await readBytes(path.join(targetDir, 'entities', cand.type, `${cand.uid}.json`))
    if (entityBytes === null) {
      spotChecks.push({ id, category, present: true, pass: false, uid: cand.uid, detail: 'target entity missing' })
      continue
    }
    const sourceBytes = (await readBytes(
      path.join(sourceDir, cand.type === 'Task' ? 'items' : 'series', `${cand.uid}.json`),
    ))!
    let entity: StoredEntityRecord
    try {
      entity = JSON.parse(entityBytes.toString('utf8')) as StoredEntityRecord
    } catch (err) {
      spotChecks.push({ id, category, present: true, pass: false, uid: cand.uid, detail: `target not JSON: ${(err as Error).message}` })
      continue
    }
    let sourceSha = ''
    let reconstructedSha = ''
    let projection: Record<string, unknown> | null = null
    let projectionFail: string | null = null
    try {
      const sourceJson = JSON.parse(sourceBytes.toString('utf8')) as unknown
      const item = cand.type === 'Task' ? entityToItem(entity) : entityToTemplate(entity)
      sourceSha = sha256Hex(canonicalJson(sourceJson))
      reconstructedSha = sha256Hex(canonicalJson(item))
      projection = stripAppLocal(entity.payload)
      // Core-schema projection checks (recipe §3): the schema's field
      // universe populated (task.yaml / recurrence.yaml respectively),
      // NO app_local, NO drain, NO refs.tada.
      const missing: string[] = []
      const requiredFields =
        cand.type === 'Task'
          ? ['source_id', 'title', 'kind', 'status', 'start_at', 'duration', 'time_zone', 'appear_after', 'notify', 'focus', 'tags', 'recurrence_of', 'follows_from']
          : ['source_id', 'title', 'kind', 'rrule', 'start_at', 'duration', 'time_zone', 'notify', 'tags']
      for (const field of requiredFields) {
        if (!(field in projection)) missing.push(field)
      }
      if ('app_local' in projection) missing.push('app_local (must be stripped)')
      if ('drain' in projection) missing.push('drain (must never be pre-seeded)')
      const refs = projection['refs']
      if (refs !== null && typeof refs === 'object' && 'tada' in (refs as Record<string, unknown>)) {
        missing.push('refs.tada (Core mints it at drain time)')
      }
      if (missing.length > 0) projectionFail = `projection field problems: ${missing.join(', ')}`
    } catch (err) {
      projectionFail = `round-trip failed: ${(err as Error).message}`
    }
    spotChecks.push({
      id,
      category,
      present: true,
      pass: sourceSha === reconstructedSha && projectionFail === null,
      uid: cand.uid,
      sourceSha256: sourceSha,
      reconstructedSha256: reconstructedSha,
      detail: projectionFail ?? undefined,
    })
  }

  const failed = spotChecks.filter((s) => !s.pass)
  push({
    id: 'spot_checks',
    pass: failed.length === 0,
    expected: 'each of (a)–(i) reports a concrete pass ((g) may be absent)',
    actual: failed.length === 0 ? 'all spot-checks pass' : `failed: ${failed.map((f) => f.id).join(', ')}`,
  })
}
