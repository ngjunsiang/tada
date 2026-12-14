#!/usr/bin/env node
/**
 * flip-tada — the operator's Core-era flip tooling for tada (slice 5.1c C4;
 * client-platform spec §7.2 "The Core-era flip", §13.1 cutover ordering, §15
 * item 10; rulings 2026-12-14, notes/webapp-write-lane-design.md §8).
 *
 * ONE operator, ONE moment: the flip is per-app, operator-gated, and ONE-WAY
 * (no dual-write step exists to undo it). This tool:
 *
 *   node scripts/flip-tada.mjs --verify --store <store root> \
 *        [--core-url <instance>] [--api-key <key> | env MG_API_KEY] \
 *        [--instances-path <registry.json>] [--app-id tada]
 *       Full-drain gate: pending == 0 (store entities not in remap),
 *       deferred == 0 (the last DrainSummary in drain_log.ndjson),
 *       snapshot facts complete (the feeder cursor frontier covers the
 *       newest snapshot day AND the Core fact set for metadata.refs.<app_id>
 *       equals the expected deterministic set, via /mg query over the
 *       configured instance). Prints a PASS/FAIL evidence block.
 *
 *   node scripts/flip-tada.mjs --flip ... (same args)
 *       Refuses unless --verify PASSES IN THE SAME RUN; writes
 *       <store root>/app_local/flip.json; prints the operator's manual
 *       steps (the platform config.toml line, the service restart, and the
 *       post-flip verification checklist).
 *
 * Safety posture:
 *   - NEVER contacts the old tada backend — only the MemoGarden instance
 *     (`--core-url` / the instance registry) for read-only /mg queries.
 *   - Scratch-safe by construction: everything operates on the store root
 *     GIVEN (`--store`) — pass a scratch store and nothing real is touched.
 *   - Refuses: store root missing / store.json absent or corrupt; flip.json
 *     already present (one-way — never flip twice); an UNACKED drain batch
 *     in drain_log.ndjson (a drain plausibly in flight — quit the desktop
 *     app first; the §6 layout has no lockfile, so this is the in-flight
 *     signal we have).
 *   - E2E-friendly: every step is an exported function
 *     (`verifyFlipGate`, `executeFlip`, …) driving plain fs — tests (and
 *     the C5 phase) call these directly against scratch stores.
 */

import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import process from 'node:process'

export const TOOL_VERSION = 'flip-tada/1.0.0 (slice 5.1c C4)'
export const FLIP_FILE = 'flip.json'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

// ============================================================================
// Store reading (plain fs — no SDK import; the layout is §6.1's)
// ============================================================================

/** All stored entity uuids across types (the filename stem IS the uuid). */
export async function listEntityUuids(storeRoot) {
  const entitiesDir = path.join(storeRoot, 'entities')
  const out = []
  let types = []
  try {
    types = await fsp.readdir(entitiesDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const type of types) {
    if (!type.isDirectory()) continue
    let names = []
    try {
      names = await fsp.readdir(path.join(entitiesDir, type.name))
    } catch {
      continue
    }
    for (const name of names) {
      if (name.endsWith('.json')) out.push(name.slice(0, -'.json'.length))
    }
  }
  out.sort()
  return out
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** The snapshot journal: sorted day files + the parsed per-day entries that
 *  produce facts (outcome done/cancelled — unknown outcomes yield none,
 *  mirroring the feeder). */
export async function readSnapshots(storeRoot) {
  const dir = path.join(storeRoot, 'app_local', 'snapshots')
  const out = []
  let names = []
  try {
    names = await fsp.readdir(dir)
  } catch {
    return out
  }
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const day = name.slice(0, -'.json'.length)
    if (!DAY_RE.test(day)) continue
    const snap = await readJson(path.join(dir, name))
    if (snap === null || typeof snap !== 'object') continue
    const entries = Array.isArray(snap.entries) ? snap.entries : []
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const outcome = entry.outcome
      if (outcome !== 'done' && outcome !== 'cancelled') continue
      if (typeof entry.uid !== 'string' || !entry.uid) continue
      out.push({ day, uid: entry.uid, outcome, notes: typeof entry.notes === 'string' ? entry.notes : '' })
    }
  }
  return out
}

/** The deterministic fact uuids the snapshots imply (feeder decision 12). */
export function expectedFactUuids(entries) {
  const set = new Set()
  for (const entry of entries) {
    set.add(`${entry.uid}::${entry.day}`)
    if (entry.notes.trim() !== '') set.add(`${entry.uid}::${entry.day}::note`)
  }
  return set
}

/** The feeder cursor (`app_local/drain-facts-cursor.json`), lenient. */
export async function readFactsCursor(storeRoot) {
  const raw = await readJson(path.join(storeRoot, 'app_local', 'drain-facts-cursor.json'))
  if (raw === null || typeof raw !== 'object') return { last_day: null, boundary: {} }
  const last = typeof raw.last_day === 'string' && DAY_RE.test(raw.last_day) ? raw.last_day : null
  return { last_day: last, boundary: raw.boundary ?? {} }
}

/** The last DrainSummary-ish evidence: the LAST acked drain_log entry's
 *  results (the definitive tally; unacked = in-flight). A batch counts as
 *  unacked only when its LATEST log line is `sent`: crash-resume replays
 *  APPEND (the original `sent` line is never rewritten — the ack lands as a
 *  new line with the same batch_id), so counting bare `sent` lines would
 *  report every post-crash store as permanently in-flight (slice 5.1c C5,
 *  caught by E2E S18). */
export async function readDrainLogTail(storeRoot) {
  let text
  try {
    text = await fsp.readFile(path.join(storeRoot, 'drain_log.ndjson'), 'utf8')
  } catch {
    return { exists: false, unacked: 0, lastAcked: null }
  }
  const lines = text.split('\n').filter((l) => l.trim() !== '')
  const lastStateByBatch = new Map()
  let lastAcked = null
  for (const line of lines) {
    let entry = null
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry?.state === 'acked') {
      lastAcked = entry
      lastStateByBatch.set(entry.batch_id, 'acked')
    } else if (entry?.state === 'sent') {
      lastStateByBatch.set(entry.batch_id, 'sent')
    }
  }
  let unacked = 0
  for (const state of lastStateByBatch.values()) {
    if (state === 'sent') unacked++
  }
  return { exists: true, unacked, lastAcked }
}

// ============================================================================
// The Core-side fact check (read-only /mg query over the configured instance)
// ============================================================================

async function queryCoreFacts(coreUrl, apiKey, appId, log) {
  const out = new Set()
  const pageSize = 100
  let startIndex = 0
  for (;;) {
    const res = await fetch(`${coreUrl.replace(/\/+$/, '')}/mg`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        op: 'query',
        target_type: 'fact',
        filters: { 'metadata.source': appId },
        count: pageSize,
        start_index: startIndex,
      }),
    })
    if (!res.ok) {
      throw new Error(`/mg query failed: HTTP ${res.status} ${res.statusText}`)
    }
    const body = (await res.json().catch(() => null)) ?? {}
    const result = body?.result ?? body ?? {}
    const rows = Array.isArray(result.results) ? result.results : []
    if (rows.length === 0 && out.size === 0 && startIndex === 0 && typeof result.total === 'number' && result.total !== 0) {
      throw new Error('/mg query answered a non-zero total with no rows — wire shape mismatch')
    }
    for (const row of rows) {
      const metadata = row?.metadata ?? {}
      const refs = metadata?.refs ?? {}
      const internal = refs?.[appId]
      if (typeof internal === 'string' && internal) out.add(internal)
    }
    const total = typeof result.total === 'number' ? result.total : out.size
    if (rows.length === 0 || startIndex + rows.length >= total) break
    startIndex += rows.length
  }
  return out
}

// ============================================================================
// The gate (§7.2 flip gate: pending == 0, deferred == 0, snapshot facts complete)
// ============================================================================

/** Resolve the instance URL: explicit --core-url, else the instance registry
 *  entry for the slug. Never the old tada backend. */
export function resolveCoreUrl(opts) {
  if (opts.coreUrl) return opts.coreUrl.replace(/\/+$/, '')
  const registryPath = opts.instancesPath ?? path.join(process.env.HOME ?? '', '.config', 'memogarden', 'instances.json')
  let registry = null
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
  } catch {
    throw new Error(`no --core-url given and the instance registry is unreadable: ${registryPath}`)
  }
  const slug = opts.appId ?? 'tada'
  const entry = registry?.apps?.[slug] ?? registry?.[slug]
  const url = entry?.instance_url ?? entry?.url
  if (typeof url !== 'string' || !url) {
    throw new Error(`no --core-url given and the registry has no instance_url for "${slug}"`)
  }
  return url.replace(/\/+$/, '')
}

/**
 * Verify the full-drain flip gate against one store root. Pure + exported
 * for tests/C5. `core` (url + apiKey) is REQUIRED for the snapshot-facts
 * check — without it the gate cannot prove completeness and fails with an
 * explicit reason (no silent partial gates).
 */
export async function verifyFlipGate(opts) {
  const storeRoot = opts.storeRoot
  const appId = opts.appId ?? 'tada'
  const checks = {
    store: { ok: false, detail: '' },
    pending: { ok: false, count: null, detail: '' },
    deferred: { ok: false, count: null, detail: '' },
    cursorFrontier: { ok: false, detail: '' },
    coreFacts: { ok: false, expected: null, actual: null, missing: 0, extra: 0, detail: '' },
  }
  const evidence = { storeRoot, appId, checks }

  // 0. Store present + not already flipped + no drain in flight.
  const header = await readJson(path.join(storeRoot, 'store.json'))
  if (header === null || typeof header !== 'object') {
    checks.store.detail = `store.json is missing or unreadable at ${storeRoot} — not a §6 store root`
    return { ok: false, evidence, error: checks.store.detail }
  }
  checks.store.ok = true
  checks.store.detail = `app_slug=${header.app_slug} schema_version=${header.schema_version}`
  if ((await readJson(path.join(storeRoot, 'app_local', FLIP_FILE))) !== null) {
    const error = 'app_local/flip.json already exists — the flip is ONE-WAY; refusing to run again'
    return { ok: false, evidence, error }
  }
  const log = await readDrainLogTail(storeRoot)
  if (log.unacked > 0) {
    const error = `${log.unacked} unacked drain batch(es) in drain_log.ndjson — a drain is plausibly in flight; quit the desktop app and re-run (crash resume drains them first)`
    return { ok: false, evidence, error }
  }

  // 1. pending == 0 — every stored entity has a remap entry.
  const [uuids, remapRaw] = await Promise.all([listEntityUuids(storeRoot), readJson(path.join(storeRoot, 'remap.json'))])
  const remap = remapRaw !== null && typeof remapRaw === 'object' && !Array.isArray(remapRaw) ? remapRaw : {}
  const pending = uuids.filter((u) => !remap[u])
  checks.pending.count = pending.length
  checks.pending.ok = pending.length === 0
  checks.pending.detail = `${uuids.length} stored entities, ${pending.length} not in remap.json` +
    (pending.length > 0 ? ` (first: ${pending.slice(0, 5).join(', ')})` : '')

  // 2. deferred == 0 — the last acked batch's results carry no deferrals.
  const lastAcked = log.lastAcked
  if (lastAcked === null) {
    checks.deferred.count = null
    checks.deferred.ok = false
    checks.deferred.detail = 'no acked batch in drain_log.ndjson — nothing has drained yet'
  } else {
    const results = Array.isArray(lastAcked.results) ? lastAcked.results : []
    const deferred = results.filter((r) => r?.status === 'deferred').length
    checks.deferred.count = deferred
    checks.deferred.ok = deferred === 0
    checks.deferred.detail = `last acked batch ${String(lastAcked.batch_id)} (${results.length} results), ${deferred} deferred`
  }

  // 3a. cursor frontier covers the newest snapshot day.
  const entries = await readSnapshots(storeRoot)
  const days = [...new Set(entries.map((e) => e.day))].sort()
  const cursor = await readFactsCursor(storeRoot)
  const newestDay = days.length > 0 ? days[days.length - 1] : null
  const frontierPast =
    cursor.last_day !== null && (newestDay === null || cursor.last_day > newestDay)
  checks.cursorFrontier.ok = frontierPast
  checks.cursorFrontier.detail =
    `cursor last_day=${String(cursor.last_day)} vs newest snapshot day=${String(newestDay)} — ` +
    (frontierPast ? 'the frontier is past the final day' : 'the frontier has not covered the final day')

  // 3b. Core fact set == the expected deterministic set.
  if (!opts.coreUrl || !opts.apiKey) {
    checks.coreFacts.detail = 'core facts check NOT RUN — --core-url and --api-key (or MG_API_KEY) are required; the gate refuses to pass without it'
    return { ok: false, evidence, error: checks.coreFacts.detail }
  }
  let coreUrl
  try {
    coreUrl = resolveCoreUrl(opts)
  } catch (err) {
    checks.coreFacts.detail = String(err instanceof Error ? err.message : err)
    return { ok: false, evidence, error: checks.coreFacts.detail }
  }
  evidence.coreUrl = coreUrl
  let actual
  try {
    actual = await queryCoreFacts(coreUrl, opts.apiKey, appId)
  } catch (err) {
    checks.coreFacts.detail = `core fact query failed: ${err instanceof Error ? err.message : String(err)}`
    return { ok: false, evidence, error: checks.coreFacts.detail }
  }
  const expected = expectedFactUuids(entries)
  const missing = [...expected].filter((u) => !actual.has(u))
  const extra = [...actual].filter((u) => !expected.has(u))
  checks.coreFacts.expected = expected.size
  checks.coreFacts.actual = actual.size
  checks.coreFacts.missing = missing.length
  checks.coreFacts.extra = extra.length
  checks.coreFacts.ok = missing.length === 0 && extra.length === 0
  checks.coreFacts.detail =
    `expected ${expected.size} deterministic fact uuids from app_local/snapshots, Core holds ${actual.size}` +
    (missing.length > 0 ? ` — MISSING ${missing.length} (first: ${missing.slice(0, 5).join(', ')})` : '') +
    (extra.length > 0 ? ` — EXTRA ${extra.length} (first: ${extra.slice(0, 5).join(', ')})` : '') +
    (checks.coreFacts.ok ? ' — sets equal' : '')

  const ok = checks.pending.ok && checks.deferred.ok && checks.cursorFrontier.ok && checks.coreFacts.ok
  return { ok, evidence }
}

/** The PASS/FAIL evidence block (printed by the CLI; returned by tests). */
export function renderEvidence(result) {
  const lines = []
  const mark = (ok) => (ok ? 'PASS' : 'FAIL')
  if (result.error) lines.push(`REFUSED: ${result.error}`)
  const c = result.evidence?.checks
  if (c) {
    lines.push(`store root : ${result.evidence.storeRoot}`)
    lines.push(`app id     : ${result.evidence.appId}`)
    if (result.evidence.coreUrl) lines.push(`core url   : ${result.evidence.coreUrl}`)
    lines.push(`store      : [${mark(c.store.ok)}] ${c.store.detail}`)
    lines.push(`pending==0 : [${mark(c.pending.ok)}] ${c.pending.detail}`)
    lines.push(`deferred==0: [${mark(c.deferred.ok)}] ${c.deferred.detail}`)
    lines.push(`cursor     : [${mark(c.cursorFrontier.ok)}] ${c.cursorFrontier.detail}`)
    lines.push(`core facts : [${mark(c.coreFacts.ok)}] ${c.coreFacts.detail}`)
  }
  lines.push(`GATE: ${result.ok ? 'PASS — the flip may proceed' : 'FAIL — do not flip'}`)
  return lines.join('\n')
}

// ============================================================================
// The flip (one-way)
// ============================================================================

/** Execute the flip: verify IN THIS CALL, then write app_local/flip.json.
 *  Returns {ok, evidence?, flippedAt?} and NEVER removes or edits an
 *  existing flip.json (the one-way contract). */
export async function executeFlip(opts) {
  const verified = await verifyFlipGate(opts)
  if (!verified.ok) return { ok: false, verified }
  const flippedAt = new Date().toISOString()
  const c = verified.evidence.checks
  const flipState = {
    flipped_at: flippedAt,
    gate: {
      pending: c.pending.count ?? 0,
      deferred: c.deferred.count ?? 0,
      snapshot_facts: c.coreFacts.expected ?? 0,
    },
    tool_version: TOOL_VERSION,
  }
  const file = path.join(opts.storeRoot, 'app_local', FLIP_FILE)
  // Atomic-ish: tmp then rename inside the store's own app_local dir.
  const tmp = `${file}.tmp-${process.pid}`
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(tmp, `${JSON.stringify(flipState, null, 2)}\n`, 'utf8')
  await fsp.rename(tmp, file)
  return { ok: true, verified, flippedAt, flipState, flipFile: file }
}

/** The operator's manual steps printed after a successful --flip. */
export function renderManualSteps(opts) {
  const slug = opts.appId ?? 'tada'
  return [
    'POST-FLIP MANUAL STEPS (operator):',
    `  1. Enable the webapp write lane — add to the platform config.toml:`,
    `       [apps.${slug}]`,
    `       write_lane = true`,
    `     (the flip is advertised via GET /-/health; the webapp activates on its next focus probe)`,
    `  2. Restart the platform: systemctl --user restart memogarden.service`,
    `  3. Verify, in order:`,
    `       a. curl -s http://127.0.0.1:7400/-/health | grep -A2 '"apps"'   # shows write_lane: true`,
    `       b. Open the webapp at /apps/${slug}/ — capture surfaces enabled; a quick add lands in Core (POST /mg/drain in the network panel, NOT /cmd)`,
    `       c. Launch the desktop app — the log shows "POST-FLIP MODE"; edit a completed-era item and drain: the record amends in Core (data.drain.lane stays current)`,
    `       d. Old backend store is now FROZEN — do not write to the old PWA`,
    `  4. Un-flipping is a MANUAL operator action (remove app_local/${FLIP_FILE} + the config line) — there is no code path for it.`,
  ].join('\n')
}

// ============================================================================
// CLI
// ============================================================================

function parseArgs(argv) {
  const opts = { storeRoot: null, verify: false, flip: false, coreUrl: null, apiKey: null, instancesPath: null, appId: 'tada' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--verify') opts.verify = true
    else if (arg === '--flip') opts.flip = true
    else if (arg === '--store') opts.storeRoot = argv[++i]
    else if (arg === '--core-url') opts.coreUrl = argv[++i]
    else if (arg === '--api-key') opts.apiKey = argv[++i]
    else if (arg === '--instances-path') opts.instancesPath = argv[++i]
    else if (arg === '--app-id') opts.appId = argv[++i]
    else {
      process.stderr.write(`unknown argument: ${arg}\n`)
      process.exit(2)
    }
  }
  if (!opts.verify && !opts.flip) {
    process.stderr.write('nothing to do — pass --verify and/or --flip\n')
    process.exit(2)
  }
  if (!opts.storeRoot || !path.isAbsolute(opts.storeRoot)) {
    process.stderr.write('--store <absolute store root> is required\n')
    process.exit(2)
  }
  opts.apiKey ??= process.env.MG_API_KEY ?? null
  return opts
}

export async function main(argv) {
  const opts = parseArgs(argv)
  const result = await verifyFlipGate(opts)
  process.stdout.write(renderEvidence(result) + '\n')
  if (!opts.flip) {
    process.exit(result.ok ? 0 : 1)
  }
  if (!result.ok) {
    process.stderr.write('REFUSING to flip: the gate did not pass in this run (evidence above).\n')
    process.exit(1)
  }
  const flipped = await executeFlip(opts)
  if (!flipped.ok) {
    process.stdout.write(renderEvidence(flipped.verified ?? result) + '\n')
    process.stderr.write('REFUSING to flip: re-verification failed.\n')
    process.exit(1)
  }
  process.stdout.write(`\nFLIPPED: ${flipped.flipFile}\n${JSON.stringify(flipped.flipState, null, 2)}\n\n`)
  process.stdout.write(renderManualSteps(opts) + '\n')
}

const isDirectRun = process.argv[1] !== undefined && (process.argv[1].endsWith('flip-tada.mjs') || process.argv[1].endsWith('flip-tada'))
if (isDirectRun && !process.env.FLIP_TADA_NO_MAIN) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`flip-tada failed: ${err instanceof Error ? err.stack : String(err)}\n`)
    process.exit(1)
  })
}
