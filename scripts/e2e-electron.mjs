#!/usr/bin/env node
/**
 * Slice D + 5.1b + 5.1c — Full Playwright `_electron` E2E for tada Electron
 * vertical (S1–S13 slice D; S14–S16 slice 5.1b phase 4; S17–S19 slice 5.1c
 * phase C5).
 *
 * Runs against the REAL Arch `/usr/lib/electron41/electron` binary and the REAL
 * MemoGarden scratch platform (`scripts/e2e-scratch/boot.sh` on 17400/18600).
 *
 * Safety fences:
 *   - Refuses to start if 17400 or 18600 is busy.
 *   - All scratch state lives under `~/.cache/memogarden-tada-e2e` (never /tmp).
 *   - Never touches ~/ngjunsiang/tada, ~/.local/share/tada, ~/.config/memogarden,
 *     or production ports 7400/8600/7427/7430.
 *   - Kills scratch gunicorn ONLY by explicit PID from $SCRATCH/gunicorn.pid.
 *   - Cleans up $SCRATCH on exit unless `--keep-scratch` is passed.
 *   - The flip tooling runs ONLY against the scratch fixture store
 *     ($SCRATCH/store) — NEVER in --flip mode against anything real.
 *
 * Slice 5.1b steps (phase 4):
 *   S14 snapshot fact-drain — seed `app_local/snapshots/` day files, drain, and
 *        verify the Core Event/Note facts (source/day/refs.tada/drain
 *        provenance, RAW source_id, translate-rule canonical_at), the
 *        Note→Event contained_by soil relation row, the remap entries, the
 *        advanced fact cursor, and the DrainSummary fact counts.
 *   S15 cross-lane adopt + kill -9 replay — pre-seed an importer-shaped fact
 *        via the 18600 lane, drain the same (uid, day), and require ADOPT
 *        (duplicate carrying the existing soil_ uuid, no second row); then
 *        rewind to the mid-crash window + SIGKILL + relaunch and require the
 *        replay to be duplicate-safe with the cursor converged.
 *   S16 companion hosting + login story — package the webapp build into the
 *        scratch apps root, assert the platform surface (308 / SW-Allowed /
 *        assets / unknown slug / bogus-Host 403), then a headless-Chromium
 *        story: no session → LoginPanel → login → drained entities render →
 *        logout → login again across a reload.
 *
 * Slice 5.1c steps (phase C5) — the §7.2 Core-era flip end to end:
 *   S17 session-lane write path — flip the scratch config (`[apps.tada]
 *        write_lane = true`) + restart, then a headless-Chromium story on the
 *        SAME companion package: /-/health advertises write_lane → capture
 *        surfaces go live → CREATE via the day-add form → the outbox replays
 *        through POST /mg/drain (session lane: Referer-bound, cookie+CSRF) →
 *        Core entity with data.refs.tada + data.drain.lane "session" + actor
 *        stamp → EDIT (full-mirror amend, refs-replay addressed) → COMPLETE →
 *        the completion Event fact at the deterministic <uid>::<day> key
 *        (note-gated: the web lane has no durable notes carrier, so no Note
 *        twin — the pair + contained_by row is proven on the desktop feeder
 *        lane in S14) → the done batch's EXACT bytes replayed as a second
 *        pass through the session lane (the §7.5 idempotency contract at the
 *        wire) → facts duplicate, amend idempotent, NO duplicate rows →
 *        logout/login persists.
 *   S18 flip gate + desktop post-flip — mirror the webapp's completion into
 *        the desktop snapshot journal (the §7.2 convergence: the same
 *        deterministic fact keys), seed a PENDING entity, require
 *        flip-tada's --verify to FAIL on pending>0; complete the drain and
 *        require --verify to PASS (pending==0, deferred==0, cursor frontier
 *        past the final day, Core fact set == the expected deterministic
 *        set); require refusals (unacked drain in flight fixture; flip.json
 *        already present); executeFlip writes app_local/flip.json; boot the
 *        Electron app POST-FLIP (banner in the main-process log) against a
 *        Core-side-reset record → cache-refresh re-pull adopts it at launch →
 *        a drained-record edit applies optimistically + queues a redrain
 *        amend (Core unchanged until drainNow) → drainNow redrains → Core
 *        shows the amended field on the app-key lane.
 *   S19 viewer-before-flip regression — strip the config line + restart;
 *        /-/health omits `apps`; a FRESH-Chromium-profile story on the same
 *        package: viewer-only 5.1b posture (capture surfaces absent, detail
 *        card inert) and ZERO POST /mg/drain across interactions (the write
 *        attempt path is gone, not merely failing).
 *
 * Worktree recipe (decision 19, reused verbatim from 5.1b): the scratch
 * platform must run the slice worktree api+system code:
 *   TADA_E2E_API_REPO=/home/kureshii/.wt/api-51b
 *   TADA_E2E_PYTHONPATH=/home/kureshii/.wt/api-51b:/home/kureshii/.wt/system-51b
 * (boot.sh adds PYTHONPATH verbatim inside its env scrub; the api worktree's
 * .venv symlinks to the primary venv for deps). S14/S17's positive assertions
 * (`metadata.refs.tada` + `metadata.drain` + `lane`/`actor` on drained
 * records) only pass on worktree code — they ARE the live-lane proof.
 */
import assert from 'node:assert/strict'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DateTime } from 'luxon'
import { _electron as electron } from 'playwright-core'

import { executeFlip, renderEvidence, verifyFlipGate } from './flip-tada.mjs'

const execFile = promisify(execFileCb)

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ELECTRON_BIN = '/usr/lib/electron41/electron'
const MAIN_JS = path.join(REPO_ROOT, 'packages', 'electron', 'dist', 'main.js')
const WEB_INDEX = path.join(REPO_ROOT, 'packages', 'web', 'dist', 'index.html')
const BOOT_SH = path.join(REPO_ROOT, 'scripts', 'e2e-scratch', 'boot.sh')
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'migrate-tada-store.mjs')
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-tada-migration.mjs')

const PLATFORM_URL = 'http://127.0.0.1:17400'
const LEGACY_URL = 'http://127.0.0.1:18600'
const KEEP_SCRATCH = process.argv.includes('--keep-scratch')

const CACHE_ROOT = path.resolve(os.homedir(), '.cache')
const SCRATCH = path.resolve(
  process.env.TADA_E2E_SCRATCH || path.join(CACHE_ROOT, 'memogarden-tada-e2e'),
)

if (!SCRATCH.startsWith(CACHE_ROOT + path.sep)) {
  throw new Error(`Refusing unsafe scratch dir outside ${CACHE_ROOT}: ${SCRATCH}`)
}

const LEGACY_SRC = path.join(SCRATCH, 'legacy-src')
const STORE_DIR = path.join(SCRATCH, 'store')
const INSTANCES_PATH = path.join(SCRATCH, 'instances.json')
const VAULT_PATH = path.join(SCRATCH, 'credentials.vault.json')
const TICKTICK_STUB_PATH = path.join(SCRATCH, 'ticktick-stub.json')
const GUNICORN_PID_FILE = path.join(SCRATCH, 'gunicorn.pid')

const FORBIDDEN_URL_PATTERNS = [
  /\/cmd(?:[/?#]|$)/,
  /\/events(?:[/?#]|$)/,
  /\/push\//,
  /\/notify\/stale(?:[/?#]|$)/,
  /\/reload(?:[/?#]|$)/,
  /\/sw\.js(?:[/?#]|$)/,
]

const t0 = Date.now()
function elapsed() {
  return `${((Date.now() - t0) / 1000).toFixed(1)}s`
}
function pass(step, detail) {
  console.log(`[PASS] ${step} (${elapsed()}) — ${detail}`)
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms))
}

async function isPortListening(port) {
  const { stdout } = await execFile('ss', ['-ltn'])
  const re = new RegExp(`[:.]${port}\\b`)
  return re.test(stdout)
}

async function assertPortsFree() {
  for (const port of [17400, 18600]) {
    if (await isPortListening(port)) {
      throw new Error(`Scratch port ${port} is already in use — refusing to start`)
    }
  }
}

async function waitForHealth(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${PLATFORM_URL}/-/health`)
      if (res.ok) return await res.json()
    } catch {
      /* not up yet */
    }
    await sleep(250)
  }
  throw new Error(`Timed out waiting for ${PLATFORM_URL}/-/health`)
}

async function readGunicornPid() {
  try {
    const raw = (await fsp.readFile(GUNICORN_PID_FILE, 'utf8')).trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 1 ? pid : null
  } catch {
    return null
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function stopGunicorn(childRef) {
  const pid = (await readGunicornPid()) ?? childRef?.pid ?? null
  if (pid && isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && isPidAlive(pid)) {
      await sleep(150)
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* ignore */
      }
      await sleep(300)
    }
  }
  const portDeadline = Date.now() + 10_000
  while (Date.now() < portDeadline) {
    const p1 = await isPortListening(17400)
    const p2 = await isPortListening(18600)
    if (!p1 && !p2) break
    await sleep(150)
  }
}

async function startGunicorn() {
  await assertPortsFree()
  const logOut = fs.openSync(path.join(SCRATCH, 'gunicorn-boot.log'), 'a')
  const child = spawn(BOOT_SH, [], {
    env: {
      ...process.env,
      TADA_E2E_SCRATCH: SCRATCH,
    },
    stdio: ['ignore', logOut, logOut],
  })
  fs.closeSync(logOut)
  const health = await waitForHealth()
  return { child, health }
}

/** Collect all PIDs in the process tree rooted at `rootPid` via /proc/<pid>/stat. */
async function collectProcessTree(rootPid) {
  const entries = await fsp.readdir('/proc')
  const childrenByPpid = new Map()
  const commByPid = new Map()
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const stat = await fsp.readFile(`/proc/${pid}/stat`, 'utf8')
      const rparen = stat.lastIndexOf(')')
      if (rparen === -1) continue
      const comm = stat.slice(stat.indexOf('(') + 1, rparen)
      const rest = stat.slice(rparen + 2).split(' ')
      const ppid = Number(rest[1])
      commByPid.set(pid, comm)
      if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, [])
      childrenByPpid.get(ppid).push(pid)
    } catch {
      /* process exited */
    }
  }
  const tree = []
  const queue = [rootPid]
  const seen = new Set()
  while (queue.length > 0) {
    const cur = queue.shift()
    if (seen.has(cur)) continue
    seen.add(cur)
    tree.push({ pid: cur, comm: commByPid.get(cur) ?? 'unknown' })
    for (const child of childrenByPpid.get(cur) ?? []) {
      queue.push(child)
    }
  }
  return tree
}

async function measureTreePss(rootPid) {
  const tree = await collectProcessTree(rootPid)
  const perProc = []
  let totalKb = 0
  for (const { pid, comm } of tree) {
    try {
      const rollup = await fsp.readFile(`/proc/${pid}/smaps_rollup`, 'utf8')
      const m = rollup.match(/^Pss:\s+(\d+)\s+kB/m)
      const kb = m ? Number(m[1]) : 0
      totalKb += kb
      perProc.push({ pid, comm, pssMiB: Number((kb / 1024).toFixed(1)) })
    } catch {
      /* exited or unreadable */
    }
  }
  return {
    pids: tree.map((t) => t.pid),
    perProc,
    totalMiB: Number((totalKb / 1024).toFixed(1)),
  }
}

async function assertZeroTcpListeners(pids) {
  const { stdout } = await execFile('ss', ['-ltnp'])
  const pidSet = new Set(pids.map(String))
  const offending = []
  for (const line of stdout.split('\n')) {
    for (const m of line.matchAll(/pid=(\d+)/g)) {
      if (pidSet.has(m[1])) {
        offending.push(line.trim())
      }
    }
  }
  assert.equal(
    offending.length,
    0,
    `Electron process tree must own ZERO TCP listening sockets, found: ${offending.join('; ')}`,
  )
}

function buildElectronEnv() {
  const env = { ...process.env }
  // Ensure we NEVER bypass the real OS keyring (kwallet6).
  delete env.TADA_ELECTRON_ALLOW_BASIC_TEXT_KEYRING
  delete env.TADA_ELECTRON_MAJOR_RANGE
  env.TADA_ELECTRON_STORE_DIR = STORE_DIR
  env.MEMOGARDEN_INSTANCES_PATH = INSTANCES_PATH
  env.TADA_ELECTRON_VAULT_PATH = VAULT_PATH
  env.TADA_ELECTRON_TICKTICK_STUB_JSON = TICKTICK_STUB_PATH
  env.TADA_ELECTRON_DRAIN_INTERVAL_MS = '0'
  env.TADA_ELECTRON_TEST_MODE = '1'
  env.TADA_ELECTRON_MOCK_NOTIFICATIONS = '1'
  return env
}

async function seedLegacyStore() {
  await fsp.mkdir(path.join(LEGACY_SRC, 'items'), { recursive: true })
  await fsp.mkdir(path.join(LEGACY_SRC, 'series'), { recursive: true })
  await fsp.mkdir(path.join(LEGACY_SRC, 'snapshots'), { recursive: true })
  await fsp.mkdir(path.join(LEGACY_SRC, 'notify'), { recursive: true })
  await fsp.mkdir(path.join(LEGACY_SRC, 'import'), { recursive: true })

  const uidA = 'e2e00000-0000-4000-8000-00000000000a'
  const uidB = 'e2e00000-0000-4000-8000-00000000000b'
  const uidC = 'e2e00000-0000-4000-8000-00000000000c'
  const uidD = 'e2e00000-0000-4000-8000-00000000000d'
  const uidE = 'e2e00000-0000-4000-8000-00000000000e'
  const uidF = 'e2e00000-0000-4000-8000-00000000000f'
  const uidG = 'e2e00000-0000-4000-8000-000000000010'
  const uidH = 'e2e00000-0000-4000-8000-000000000011'

  const base = {
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: ['e2e'],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: '2026-12-10T08:00',
    updatedAt: '2026-12-13T08:00',
  }

  const items = [
    // (a) plain confirmed floating task
    { ...base, uid: uidA, kind: 'task', title: 'Migrated floating task' },
    // (b) scheduled task with notify: true and recoveries
    {
      ...base,
      uid: uidB,
      kind: 'task',
      title: 'Migrated scheduled notify task',
      start: '2026-12-20T09:00',
      duration: 'PT1H',
      notify: true,
      recoveries: [{ scheduledStart: '2026-12-10T09:00', floatedAt: '2026-12-11T00:05' }],
    },
    // (c) recurrenceOf materialized occurrence
    {
      ...base,
      uid: uidC,
      kind: 'task',
      title: 'Migrated daily standup occurrence',
      start: '2026-12-12T09:30',
      duration: 'PT30M',
      recurrenceOf: uidH,
      completedAt: '2026-12-12T10:00',
    },
    // (d) kind: "event"
    {
      ...base,
      uid: uidD,
      kind: 'event',
      title: 'Migrated calendar event',
      start: '2026-12-21T14:00',
      duration: 'PT1H',
    },
    // (e) status: "cancelled"
    {
      ...base,
      uid: uidE,
      kind: 'task',
      title: 'Migrated cancelled task',
      status: 'cancelled',
    },
    // (f) source: "ticktick"
    {
      ...base,
      uid: uidF,
      kind: 'task',
      title: 'Migrated ticktick task',
      source: 'ticktick',
    },
    // (g) followedFrom chain item
    {
      ...base,
      uid: uidG,
      kind: 'task',
      title: 'Migrated follow-on task',
      followedFrom: uidA,
    },
  ]

  for (const item of items) {
    await fsp.writeFile(
      path.join(LEGACY_SRC, 'items', `${item.uid}.json`),
      JSON.stringify(item, null, 2) + '\n',
    )
  }

  // (h) recurring series template
  const seriesTemplate = {
    ...base,
    uid: uidH,
    kind: 'task',
    title: 'Migrated daily standup series',
    start: '2026-12-01T09:30',
    duration: 'PT30M',
    recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
  }
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'series', `${uidH}.json`),
    JSON.stringify(seriesTemplate, null, 2) + '\n',
  )

  // (i) daily snapshot — `timeZone` is REQUIRED by the snapshot schema; with
  // the slice-5.1b fact feeder live, S6's drain schema-validates this file, so
  // the legacy seed must carry it (migration relocates the file byte-identical).
  const snapshot = {
    date: '2026-12-13',
    timeZone: 'Asia/Singapore',
    entries: [
      {
        uid: uidC,
        kind: 'task',
        title: 'Migrated daily standup occurrence',
        outcome: 'done',
        at: '2026-12-13T10:00',
        completedAt: '2026-12-13T10:00',
        tags: ['e2e'],
      },
    ],
  }
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'snapshots', '2026-12-13.json'),
    JSON.stringify(snapshot, null, 2) + '\n',
  )

  // Support files
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'applied-ops.json'),
    JSON.stringify({ version: 1, ops: { 'seed-op-1': { at: '2026-12-13T08:00:00Z', result: { ok: true } } } }, null, 2) + '\n',
  )
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'notify', 'state.json'),
    JSON.stringify({ 'seed-fire-key': { sentAt: '2026-12-13T09:00' } }, null, 2) + '\n',
  )
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'import', 'ticktick-map.json'),
    JSON.stringify({ open: {}, completed: {}, sync: { lastSuccess: '2026-12-13T00:00:00Z' } }, null, 2) + '\n',
  )
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'import', 'sync-log.jsonl'),
    JSON.stringify({ ts: '2026-12-13T00:00:00Z', added: 0, updated: 0 }) + '\n',
  )

  // Intentionally excluded web-push files
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'notify', 'vapid.json'),
    JSON.stringify({ publicKey: 'dummy-pub', privateKey: 'dummy-priv' }) + '\n',
  )
  await fsp.writeFile(
    path.join(LEGACY_SRC, 'notify', 'subscriptions.json'),
    JSON.stringify([{ endpoint: 'https://push.example/sub1' }]) + '\n',
  )
}

async function mgQuery(jwt, body) {
  const res = await fetch(`${LEGACY_URL}/mg`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${jwt}`,
    },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  assert.ok(res.ok, `POST /mg failed (${res.status}): ${JSON.stringify(json)}`)
  return json.result ?? json
}

// ---------------------------------------------------------------------------
// Slice 5.1b helpers (S14–S16)
// ---------------------------------------------------------------------------

// Fixture uids (UUID-shaped — the feeder's deterministic internal uuids are
// `<uid>::<day>` / `<uid>::<day>::note`).
const SNAP_DONE_NOTES = 'e2ef0000-0000-4000-8000-0000000000f1'
const SNAP_CANCELLED = 'e2ef0000-0000-4000-8000-0000000000f2'
const SNAP_DONE_BARE = 'e2ef0000-0000-4000-8000-0000000000f3'
const SNAP_RECURRING = 'e2ee0000-0000-4000-8000-0000000000e1'
const SNAP_ADOPT = 'e2ea0000-0000-4000-8000-0000000000a2'

const CHROME_BIN = '/usr/sbin/google-chrome-stable'
// readly pattern: the full playwright package (browser launcher) comes from
// mg-project-studio's node_modules — no dependency added to this repo. The
// electron steps only need playwright-core (already imported above).
const PLAYWRIGHT_MJS = 'file:///home/kureshii/memogarden/mg-project-studio/node_modules/playwright/index.mjs'

/** luxon UTC ISO in the feeder's Python-isoformat shape (`+00:00`) — the SAME
 * lane as packages/electron/src/fact-feeder.ts, so expectations cannot drift. */
function isoPlus(dt) {
  const iso = dt.toUTC().toISO({ suppressMilliseconds: true })
  return iso.endsWith('Z') ? `${iso.slice(0, -1)}+00:00` : iso
}

/** Naive wall clock (`YYYY-MM-DDTHH:MM`) in `zone` → UTC ISO string, exactly
 * as the feeder's naiveToUtcIso emits it (same luxon + ICU math). */
function naiveUtc(naive, zone) {
  return isoPlus(DateTime.fromISO(naive, { zone }))
}

function dayAfterOf(day) {
  return DateTime.fromISO(day, { zone: 'UTC' }).plus({ days: 1 }).toISODate()
}

/** Read-only peek at the scratch soil DB's system_relation rows — a drained
 * fact's relations are ROWS, not fields on the fact response. python3 stdlib
 * only, opened with mode=ro. */
async function soilRelationRows(kind) {
  const script = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)',
    'rows = con.execute("SELECT source, target FROM system_relation WHERE kind = ?", (sys.argv[2],)).fetchall()',
    'con.close()',
    'print(json.dumps([{"source": r[0], "target": r[1]} for r in rows]))',
  ].join('\n')
  const { stdout } = await execFile('python3', ['-I', '-c', script, path.join(SCRATCH, 'data', 'soil.db'), kind])
  return JSON.parse(stdout)
}

/** GET with a hostile Host header (§11.3 allowlist probe) — node:http, since
 * Host overrides through fetch are stack-dependent. Resolves the status code. */
function statusWithHost(urlPath, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: 17400, path: urlPath, method: 'GET', headers: { Host: hostHeader } },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      },
    )
    req.on('error', reject)
    req.end()
  })
}

/** Controlled React inputs need the native value setter + a bubbling input
 * event (readly e2e recorded quirk) — tada's LoginPanel is the same shape. */
async function fillCompanionLogin(bpage, user, pass) {
  await bpage.waitForSelector('#login-username', { timeout: 20_000 })
  await bpage.evaluate(
    ([u, p]) => {
      const set = (el, value) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
      }
      set(document.querySelector('#login-username'), u)
      set(document.querySelector('#login-password'), p)
    },
    [user, pass],
  )
}

/** Click via evaluate — Playwright locator clicks can silently no-op on this
 * stack (readly recorded quirk); a real el.click() never does. */
async function clickSelector(bpage, selector) {
  await bpage.waitForSelector(selector, { timeout: 20_000 })
  await bpage.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error(`no element for ${sel}`)
    el.click()
  }, selector)
}

// ---------------------------------------------------------------------------
// Slice 5.1c helpers (S17–S19)
// ---------------------------------------------------------------------------

// localhost, never 127.0.0.1: the C2 session-lane binding compares the
// Referer HOSTNAME against the request Host hostname — both sides must say
// "localhost" for the harness's own session-lane calls (S18's reset amend).
const PLATFORM_LOCAL = 'http://localhost:17400'

const CONFIG_BASE = '[platform]\nport = 17400\n'
const CONFIG_FLIPPED = `${CONFIG_BASE}\n[apps.tada]\nwrite_lane = true\n`

async function restartPlatformWithConfig(gunicornRef, configBody) {
  await stopGunicorn(gunicornRef)
  await fsp.writeFile(path.join(SCRATCH, 'config.toml'), configBody)
  const booted = await startGunicorn()
  return booted.child
}

/** Poll a Node-side async getter until `pred` holds (Core convergence waits). */
async function pollUntil(label, fn, pred, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (pred(value)) return value
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(value)?.slice(0, 300)})`)
    }
    await sleep(300)
  }
}

/** The operator's scratch API key for the flip gate's Core facts check —
 * minted via the legacy admin lane (POST /api-keys/ shows the full key once). */
async function mintOperatorApiKey(jwt) {
  const res = await fetch(`${LEGACY_URL}/api-keys/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt}` },
    body: JSON.stringify({ name: 'e2e-flip-gate' }),
  })
  const json = await res.json()
  assert.ok(res.ok, `POST /api-keys/ failed (${res.status}): ${JSON.stringify(json)}`)
  assert.match(json.key ?? '', /^mg_sk_/, 'minted api key missing')
  return json.key
}

/** BFF password login from the HARNESS (node fetch): returns the cookie header
 * + CSRF token for direct session-lane wire calls. */
async function loginBffSession(user, pass) {
  const res = await fetch(`${PLATFORM_LOCAL}/auth/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PLATFORM_LOCAL },
    body: JSON.stringify({ username: user, password: pass }),
  })
  const json = await res.json().catch(() => null)
  assert.ok(res.ok, `harness BFF login failed (${res.status}): ${JSON.stringify(json)}`)
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0].trim())
    .join('; ')
  assert.match(cookie, /mg_app_session=/, 'harness login missing session cookie')
  return { cookie, csrf: json.csrf_token }
}

/** One harness-side SESSION-LANE POST /mg/drain (C2's lane): the same-origin
 * Referer carries the /apps/tada/ slug binding; CSRF double-submit. */
async function sessionDrain(session, bodyObj) {
  const res = await fetch(`${PLATFORM_LOCAL}/mg/drain`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: session.cookie,
      'x-mg-csrf': session.csrf,
      origin: PLATFORM_LOCAL,
      referer: `${PLATFORM_LOCAL}/apps/tada/`,
    },
    body: JSON.stringify(bodyObj),
  })
  const json = await res.json().catch(() => null)
  assert.ok(res.ok, `harness session drain failed (${res.status}): ${JSON.stringify(json)}`)
  return json
}

/** Controlled-input fill by selector (same native-setter lane as
 * fillCompanionLogin, generalized for the timeline add form + detail editor). */
async function fillSelector(bpage, selector, value) {
  await bpage.waitForSelector(selector, { timeout: 20_000 })
  await bpage.evaluate(
    ([sel, val]) => {
      const el = document.querySelector(sel)
      if (!el) throw new Error(`no element for ${sel}`)
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val)
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    },
    [selector, value],
  )
}

/** Click the button whose exact trimmed text matches, scoped to a container —
 * tada's save/add buttons are text-only (no aria-label of their own). */
async function clickButtonByText(bpage, scopeSelector, text) {
  await bpage.waitForSelector(scopeSelector, { timeout: 20_000 })
  await bpage.evaluate(
    ([scope, label]) => {
      const root = document.querySelector(scope)
      if (!root) throw new Error(`no scope element for ${scope}`)
      const btn = [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === label)
      if (!btn) throw new Error(`no "${label}" button inside ${scope}`)
      btn.click()
    },
    [scopeSelector, text],
  )
}

/** The count of day-add buttons on the timeline — the C4 capture surface that
 * exists only when the write lane is advertised. */
async function countCaptureSurfaces(bpage) {
  return bpage.evaluate(() => document.querySelectorAll('.tl-dayadd').length)
}

async function launchElectronAndAttach(audit) {
  const app = await electron.launch({
    executablePath: ELECTRON_BIN,
    args: [MAIN_JS],
    env: buildElectronEnv(),
  })
  const page = await app.firstWindow()
  page.on('pageerror', (err) => audit.pageErrors.push(String(err)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') audit.consoleErrors.push(msg.text())
  })
  page.on('request', (req) => {
    const u = req.url()
    for (const pat of FORBIDDEN_URL_PATTERNS) {
      if (pat.test(u)) audit.forbiddenRequests.push(u)
    }
  })
  // Main-process stderr (the POST-FLIP MODE banner + cache-refresh degradation
  // lines ride process.stdout/stderr in main.ts) — S18 asserts the banner.
  const mainProc = app.process()
  if (mainProc.stderr) mainProc.stderr.on('data', (d) => audit.mainStderr.push(d.toString()))
  if (mainProc.stdout) mainProc.stdout.on('data', (d) => audit.mainStderr.push(d.toString()))
  await page.waitForSelector('[data-testid="platform-status-trigger"]', { timeout: 20_000 })
  return { app, page }
}

async function main() {
  assert.ok(fs.existsSync(ELECTRON_BIN), `Missing system Electron binary at ${ELECTRON_BIN}`)
  assert.ok(fs.existsSync(MAIN_JS), `Missing built main.js at ${MAIN_JS} — run npm run build first`)
  assert.ok(fs.existsSync(WEB_INDEX), `Missing built web bundle at ${WEB_INDEX}`)

  await assertPortsFree()

  // Fresh scratch root
  await fsp.rm(SCRATCH, { recursive: true, force: true })
  await fsp.mkdir(SCRATCH, { recursive: true })

  let gunicornRef = null
  let electronApp = null

  const audit = {
    pageErrors: [],
    consoleErrors: [],
    forbiddenRequests: [],
    mainStderr: [],
  }

  try {
    // -----------------------------------------------------------------------
    // S1 — electron_major gate (refuse out-of-range with exit code 2)
    // -----------------------------------------------------------------------
    {
      const s1Env = buildElectronEnv()
      s1Env.TADA_ELECTRON_MAJOR_RANGE = '>=99 <100'
      const child = spawn(ELECTRON_BIN, [MAIN_JS], {
        env: s1Env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', (d) => (stderr += d.toString()))
      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error('S1 timed out waiting for electron_major refusal'))
        }, 15_000)
        child.on('exit', (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      assert.equal(exitCode, 2, `S1 expected exit code 2, got ${exitCode}; stderr=${stderr}`)
      assert.match(stderr, /pacman|Flatpak/i, `S1 stderr must mention package manager: ${stderr}`)
      pass('S1', `electron_major gate refused out-of-range with exit 2`)
    }

    // -----------------------------------------------------------------------
    // S2 — Legacy-store migration + Document-2 verifier + idempotent re-run
    // -----------------------------------------------------------------------
    {
      await seedLegacyStore()
      const m1 = await execFile('node', [
        MIGRATE_SCRIPT,
        '--source',
        LEGACY_SRC,
        '--target',
        STORE_DIR,
        '--json',
      ])
      const m1Json = JSON.parse(m1.stdout)
      assert.ok(m1Json.migrated > 0, `Expected migrated > 0, got ${m1.stdout}`)

      const v1 = await execFile('node', [
        VERIFY_SCRIPT,
        '--source',
        LEGACY_SRC,
        '--target',
        STORE_DIR,
        '--json',
      ])
      const v1Json = JSON.parse(v1.stdout)
      assert.equal(v1Json.ok, true, `Verifier failed: ${v1.stdout}`)
      assert.equal(
        fs.existsSync(path.join(STORE_DIR, 'app_local', 'notify', 'vapid.json')),
        false,
        'vapid.json must be excluded',
      )
      assert.equal(
        fs.existsSync(path.join(STORE_DIR, 'app_local', 'notify', 'subscriptions.json')),
        false,
        'subscriptions.json must be excluded',
      )

      const m2 = await execFile('node', [
        MIGRATE_SCRIPT,
        '--source',
        LEGACY_SRC,
        '--target',
        STORE_DIR,
        '--json',
      ])
      const m2Json = JSON.parse(m2.stdout)
      assert.equal(m2Json.migrated, 0, `Idempotent re-run must migrate 0 files, got ${m2.stdout}`)
      assert.equal(
        m2Json.targetManifestHash,
        m1Json.targetManifestHash,
        'Idempotent re-run must produce identical target manifest hash',
      )
      pass(
        'S2',
        `migrated ${m1Json.migrated} files, verifier OK (0 mismatches), idempotent re-run migrated=0`,
      )
    }

    // -----------------------------------------------------------------------
    // S3 — Offline boot + security posture + Appendix-A levers + PSS
    // -----------------------------------------------------------------------
    let page
    {
      const launched = await launchElectronAndAttach(audit)
      electronApp = launched.app
      page = launched.page

      const posture = await page.evaluate(() => ({
        origin: window.location.origin,
        isSecureContext: window.isSecureContext,
        hasRequire: typeof window.require !== 'undefined',
        hasProcess: typeof window.process !== 'undefined',
        runtime: window.memogardenAppkit?.runtime ?? null,
      }))
      assert.equal(posture.origin, 'app://tada')
      assert.equal(posture.isSecureContext, true)
      assert.equal(posture.hasRequire, false)
      assert.equal(posture.hasProcess, false)
      assert.equal(posture.runtime, 'electron')

      const mainChecks = await electronApp.evaluate(({ app, session }) => ({
        jsFlags: app.commandLine.getSwitchValue('js-flags'),
        disableFeatures: app.commandLine.getSwitchValue('disable-features'),
        spellChecker: session.defaultSession.isSpellCheckerEnabled(),
      }))
      assert.match(mainChecks.jsFlags, /max-old-space-size=192/, `js-flags: ${mainChecks.jsFlags}`)
      assert.match(mainChecks.disableFeatures, /BFCache/, `disable-features: ${mainChecks.disableFeatures}`)
      assert.equal(mainChecks.spellChecker, false, 'spellchecker must be disabled')

      // Verify ZERO TCP listening sockets on a clean (non-Playwright) Electron
      // launch — Playwright's _electron.launch injects --remote-debugging-port=0
      // and --inspect=0 on its own harness process, so we verify the clean app.
      {
        const cleanEnv = buildElectronEnv()
        cleanEnv.TADA_ELECTRON_STORE_DIR = path.join(SCRATCH, 'clean-tcp-check-store')
        const cleanProc = spawn(ELECTRON_BIN, [MAIN_JS], {
          env: cleanEnv,
          stdio: 'ignore',
        })
        try {
          await sleep(1200)
          const cleanTree = await collectProcessTree(cleanProc.pid)
          await assertZeroTcpListeners(cleanTree.map((t) => t.pid))
        } finally {
          try {
            cleanProc.kill('SIGTERM')
          } catch {
            /* ignore */
          }
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 3000)
            cleanProc.once('exit', () => {
              clearTimeout(t)
              resolve()
            })
          })
        }
      }

      // Let renderer settle briefly before measuring PSS
      await sleep(500)
      const electronPid = electronApp.process().pid
      assert.ok(electronPid, 'Electron PID must exist')
      const pss = await measureTreePss(electronPid)

      const breakdown = pss.perProc.map((p) => `${p.comm}(${p.pid})=${p.pssMiB}MiB`).join(', ')
      pass('S3', `origin=app://tada, secure=true, 0 TCP listeners, total PSS=${pss.totalMiB} MiB [${breakdown}]`)
    }

    // -----------------------------------------------------------------------
    // S4 — Offline authoring + opId idempotency
    // -----------------------------------------------------------------------
    let offlineTaskUid
    {
      const initialList = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', { op: 'list', args: {} }),
      )
      assert.equal(initialList.ok, true, `S4 initial list failed: ${JSON.stringify(initialList)}`)
      try {
        await page.waitForSelector('text=Migrated floating task', { timeout: 15_000 })
      } catch (e) {
        const bodyText = await page.evaluate(() => document.body.innerText).catch(() => '')
        console.error('S4 DEBUG bodyText:', bodyText.slice(0, 600))
        console.error('S4 DEBUG audit:', JSON.stringify(audit))
        throw e
      }

      const add1 = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', {
          op: 'add',
          args: { title: 'Offline E2E floating task' },
          opId: 'e2e-op-add-1',
        }),
      )
      assert.equal(add1.ok, true, `S4 add failed: ${JSON.stringify(add1)}`)
      offlineTaskUid = add1.result.item.uid
      assert.ok(offlineTaskUid, 'offlineTaskUid missing')

      const add1Replay = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', {
          op: 'add',
          args: { title: 'Offline E2E floating task' },
          opId: 'e2e-op-add-1',
        }),
      )
      assert.equal(add1Replay.ok, true)
      assert.equal(add1Replay.replayed, true, 'opId replay must return replayed: true')
      assert.equal(add1Replay.result.item.uid, offlineTaskUid)

      const addFollowOn = await page.evaluate(
        (pred) =>
          window.memogardenAppkit.app.invoke('tada.cmd', {
            op: 'add',
            args: { title: 'Offline E2E follow-on task', after: pred },
            opId: 'e2e-op-add-2',
          }),
        offlineTaskUid,
      )
      assert.equal(addFollowOn.ok, true, `S4 follow-on failed: ${JSON.stringify(addFollowOn)}`)

      await page.waitForSelector('text=Offline E2E floating task', { timeout: 10_000 })
      const onDisk = path.join(STORE_DIR, 'entities', 'Task', `${offlineTaskUid}.json`)
      assert.ok(fs.existsSync(onDisk), `Expected ${onDisk} on disk`)
      pass('S4', `offline authoring + opId idempotency verified (uid=${offlineTaskUid})`)
    }

    // -----------------------------------------------------------------------
    // S5 — Scratch platform boot + RFC-018 native enrollment
    // -----------------------------------------------------------------------
    let operatorJwt
    let platformInstanceId
    {
      const booted = await startGunicorn()
      gunicornRef = booted.child
      assert.equal(booted.health.identity_mode, 'none')
      platformInstanceId = booted.health.instance_id
      assert.ok(platformInstanceId, 'platform health must return instance_id')

      // Bootstrap operator on legacy lane 18600
      const regRes = await fetch(`${LEGACY_URL}/admin/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'e2e_admin', password: 'E2e-Strong-Pass-2026!' }),
      })
      assert.ok(regRes.ok, `admin/register failed (${regRes.status}): ${await regRes.text()}`)

      const loginRes = await fetch(`${LEGACY_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'e2e_admin', password: 'E2e-Strong-Pass-2026!' }),
      })
      const loginJson = await loginRes.json()
      assert.ok(loginRes.ok, `auth/login failed: ${JSON.stringify(loginJson)}`)
      operatorJwt = loginJson.access_token
      assert.ok(operatorJwt, 'operatorJwt missing')

      // Drive PlatformPanel UI
      await page.click('[data-testid="platform-status-trigger"]')
      await page.waitForSelector('[data-testid="platform-panel"]')
      await page.fill('[data-testid="platform-url-input"]', PLATFORM_URL)
      await page.click('[data-testid="platform-url-save"]')
      await page.waitForFunction(
        (id) => {
          const el = document.querySelector('[data-testid="platform-panel"]')
          return el && el.textContent.includes(id) && el.textContent.includes('identity none')
        },
        platformInstanceId,
        { timeout: 10_000 },
      )

      await page.click('[data-testid="platform-enroll-start"]')
      await page.waitForSelector('[data-testid="platform-enroll-claim"]', { timeout: 10_000 })

      // Fetch pending enrollment from platform and approve
      const listRes = await fetch(`${PLATFORM_URL}/auth/enrollments`, {
        headers: { Authorization: `Bearer ${operatorJwt}` },
      })
      const listJson = await listRes.json()
      assert.ok(listRes.ok, `GET /auth/enrollments failed: ${JSON.stringify(listJson)}`)
      const enrollments = Array.isArray(listJson) ? listJson : (listJson.enrollments ?? listJson.items ?? [])
      const pending = enrollments.find((e) => e.status === 'pending')
      assert.ok(pending?.id, `No pending enrollment found: ${JSON.stringify(listJson)}`)

      const approveRes = await fetch(`${PLATFORM_URL}/auth/enrollments/${pending.id}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${operatorJwt}`,
        },
        body: JSON.stringify({}),
      })
      assert.ok(approveRes.ok, `approve failed (${approveRes.status}): ${await approveRes.text()}`)

      await page.click('[data-testid="platform-enroll-claim"]')
      await page.waitForSelector('[data-testid="platform-agent-id"]', { timeout: 10_000 })

      const status = await page.evaluate(() => window.memogardenAppkit.appkit.getStatus())
      assert.equal(status.enrolled, true)
      assert.ok(status.agentId, 'agentId must be set')
      assert.notEqual(
        status.credentialBackend,
        'basic_text',
        `Expected real OS keyring, got basic_text`,
      )

      const vaultRaw = await fsp.readFile(VAULT_PATH, 'utf8')
      assert.equal(
        vaultRaw.includes('_agent_'),
        false,
        'Vault file on disk must be ciphertext-only (found plaintext _agent_)',
      )
      pass('S5', `enrolled agent=${status.agentId}, keyring=${status.credentialBackend}, vault ciphertext-only`)
    }

    // -----------------------------------------------------------------------
    // S6 — Topological drain + remap + Core verification
    // -----------------------------------------------------------------------
    {
      await page.click('[data-testid="platform-drain-now"]')
      await page.waitForFunction(
        () => {
          const p = document.querySelector('[data-testid="platform-pending-count"]')
          const d = document.querySelector('[data-testid="platform-drained-count"]')
          return p?.textContent?.trim() === '0' && Number(d?.textContent?.trim() || '0') > 0
        },
        null,
        { timeout: 15_000 },
      )

      const remap = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      const taskFiles = await fsp.readdir(path.join(STORE_DIR, 'entities', 'Task'))
      const recFiles = await fsp.readdir(path.join(STORE_DIR, 'entities', 'Recurrence'))
      for (const f of [...taskFiles, ...recFiles]) {
        const uid = f.replace(/\.json$/, '')
        assert.match(remap[uid] ?? '', /^core_/, `Expected remap[${uid}] to start with core_`)
      }

      const coreTasks = await mgQuery(operatorJwt, {
        op: 'query',
        target_type: 'entity',
        type: 'Task',
        count: 100,
      })
      const coreRecs = await mgQuery(operatorJwt, {
        op: 'query',
        target_type: 'entity',
        type: 'Recurrence',
        count: 100,
      })
      const taskResults = coreTasks.results ?? []
      const recResults = coreRecs.results ?? []
      assert.ok(taskResults.length >= taskFiles.length, `Core Task count ${taskResults.length} < ${taskFiles.length}`)
      assert.ok(recResults.length >= recFiles.length, `Core Recurrence count ${recResults.length} < ${recFiles.length}`)

      for (const ent of [...taskResults, ...recResults]) {
        assert.ok(ent.data?.refs?.tada, `Core entity ${ent.uuid} missing refs.tada`)
        assert.ok(ent.data?.drain, `Core entity ${ent.uuid} missing drain provenance`)
        assert.equal('app_local' in (ent.data ?? {}), false, `Core entity ${ent.uuid} leaked app_local`)
      }
      pass('S6', `drained ${taskFiles.length} Tasks + ${recFiles.length} Recurrences; remap & Core verified`)
    }

    // -----------------------------------------------------------------------
    // S7 — kill -9 mid-drain crash-resume (§7.5 ratification)
    // -----------------------------------------------------------------------
    {
      // Create a brand-new task and drain it so Core commits it, then rewind
      // local remap.json + drain_log.ndjson to the exact post-POST / pre-ack
      // window and SIGKILL Electron.
      const addCrash = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', {
          op: 'add',
          args: { title: 'Crash-resume E2E task' },
          opId: 'e2e-op-crash-1',
        }),
      )
      assert.equal(addCrash.ok, true)
      const crashTaskUid = addCrash.result.item.uid

      const drain1 = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(drain1.ok, true, `S7 pre-crash drain failed: ${JSON.stringify(drain1)}`)

      // Rewind local state to the exact mid-drain crash window:
      // Core has committed crashTaskUid, `sent` is in drain_log.ndjson,
      // but `acked` and `remap[crashTaskUid]` were NOT persisted before SIGKILL.
      const drainLogPath = path.join(STORE_DIR, 'drain_log.ndjson')
      const lines = (await fsp.readFile(drainLogPath, 'utf8')).trim().split('\n').filter(Boolean)
      const entries = lines.map((l) => JSON.parse(l))
      const sentEntry = [...entries]
        .reverse()
        .find((e) => e.state === 'sent' && e.records?.some((r) => r.internal_uuid === crashTaskUid))
      assert.ok(sentEntry, 'Could not find sent drain_log entry for crashTaskUid')

      const rewoundEntries = entries.filter(
        (e) => !(e.state === 'acked' && e.batch_id === sentEntry.batch_id),
      )
      await fsp.writeFile(
        drainLogPath,
        rewoundEntries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      )

      const remapPath = path.join(STORE_DIR, 'remap.json')
      const remap = JSON.parse(await fsp.readFile(remapPath, 'utf8'))
      delete remap[crashTaskUid]
      await fsp.writeFile(remapPath, JSON.stringify(remap, null, 2) + '\n')

      // SIGKILL the real Electron process and wait for it to die
      const deadPid = electronApp.process().pid
      const exitPromise = new Promise((resolve) => electronApp.process().once('exit', resolve))
      process.kill(deadPid, 'SIGKILL')
      await exitPromise
      electronApp = null

      // Relaunch Electron against the exact same scratch store
      const relaunched = await launchElectronAndAttach(audit)
      electronApp = relaunched.app
      page = relaunched.page

      const replayRes = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(replayRes.ok, true, `S7 replay drain failed: ${JSON.stringify(replayRes)}`)
      // WHO replays is a launch race: the relaunch's boot drain and this
      // explicit run both target the rewound batch, so THIS run's summary may
      // legitimately be all-zero. The replay evidence lives on disk + Core:
      // the batch acked with a duplicate for crashTaskUid, the remap restored,
      // exactly one Core row (asserted below).
      const remapAfter = await pollUntil(
        'crashTaskUid remap restored after the replay',
        () => fsp.readFile(remapPath, 'utf8').then(JSON.parse),
        (r) => /^core_/.test(r[crashTaskUid] ?? ''),
      )
      const ackedReplay = await pollUntil(
        'the crash batch to settle acked with a duplicate',
        async () => {
          const entries = (await fsp.readFile(path.join(STORE_DIR, 'drain_log.ndjson'), 'utf8'))
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
          return entries.flatMap((e) =>
            e.state === 'acked' && Array.isArray(e.results) ? e.results : [],
          )
        },
        (results) =>
          results.some((r) => r.internal_uuid === crashTaskUid && r.status === 'duplicate'),
      )
      const replayResult = ackedReplay.find((r) => r.internal_uuid === crashTaskUid)
      assert.match(replayResult.global_uuid ?? '', /^core_/, `replay duplicate must carry the global uuid: ${JSON.stringify(replayResult)}`)

      const coreTasks = await mgQuery(operatorJwt, {
        op: 'query',
        target_type: 'entity',
        type: 'Task',
        count: 100,
      })
      const matches = (coreTasks.results ?? []).filter((e) => e.data?.refs?.tada === crashTaskUid)
      assert.equal(matches.length, 1, `Expected EXACTLY 1 Core entity for ${crashTaskUid}, found ${matches.length}`)
      pass(
        'S7',
        `SIGKILL mid-drain crash-resume: batch replayed acked-duplicate (global ${replayResult.global_uuid}), remap restored, Core count=1`,
      )
    }

    // -----------------------------------------------------------------------
    // S8 — §7.2 drained read-only offline + online live Core edit
    // -----------------------------------------------------------------------
    let offlinePostDrainUid
    {
      await stopGunicorn(gunicornRef)
      gunicornRef = null
      assert.equal(await isPortListening(17400), false, '17400 must be closed after stopGunicorn')
      assert.equal(await isPortListening(18600), false, '18600 must be closed after stopGunicorn')
      const remapS8 = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      assert.ok(remapS8[offlineTaskUid], `offlineTaskUid ${offlineTaskUid} must be in remap.json`)

      const entityPath = path.join(STORE_DIR, 'entities', 'Task', `${offlineTaskUid}.json`)
      const beforeOffline = await fsp.readFile(entityPath, 'utf8')

      const editOffline = await page.evaluate(
        (uid) =>
          window.memogardenAppkit.app.invoke('tada.cmd', {
            op: 'edit',
            args: { ref: uid, title: 'Should fail offline' },
          }),
        offlineTaskUid,
      )
      assert.equal(
        editOffline.ok,
        false,
        `Offline edit of drained record must fail closed, got: ${JSON.stringify(editOffline)}`,
      )
      assert.equal(editOffline.code, 'drained_record_readonly')
      const afterOffline = await fsp.readFile(entityPath, 'utf8')
      assert.equal(afterOffline, beforeOffline, 'Local entity file must remain unchanged on failed offline edit')

      const listOffline = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', { op: 'list', args: {} }),
      )
      assert.equal(listOffline.ok, true, 'Offline list must succeed')

      const addOffline = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', {
          op: 'add',
          args: { title: 'Created offline after drain' },
          opId: 'e2e-op-post-drain-1',
        }),
      )
      assert.equal(addOffline.ok, true, 'Creating a new task offline must succeed')
      offlinePostDrainUid = addOffline.result.item.uid

      // Restart scratch gunicorn against the SAME $SCRATCH/data
      const restarted = await startGunicorn()
      gunicornRef = restarted.child

      const editOnline = await page.evaluate(
        (uid) =>
          window.memogardenAppkit.app.invoke('tada.cmd', {
            op: 'edit',
            args: { ref: uid, title: 'Edited online in Core' },
          }),
        offlineTaskUid,
      )
      assert.equal(editOnline.ok, true, `Online edit of drained task failed: ${JSON.stringify(editOnline)}`)

      const remap = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      const globalUuid = remap[offlineTaskUid]
      const coreEnt = await mgQuery(operatorJwt, { op: 'get', target: globalUuid })
      assert.equal(coreEnt.data?.title, 'Edited online in Core')

      const refreshedLocal = JSON.parse(await fsp.readFile(entityPath, 'utf8'))
      assert.equal(refreshedLocal.payload?.title, 'Edited online in Core')
      pass('S8', 'offline drained edit failed closed; offline list+add OK; online Core edit + cache refresh verified')
    }

    // -----------------------------------------------------------------------
    // S9 — instance_id mismatch fail-closed (§8.1)
    // -----------------------------------------------------------------------
    {
      const instances = JSON.parse(await fsp.readFile(INSTANCES_PATH, 'utf8'))
      const bogusId = '00000000-0000-4000-8000-00000000bad1'
      if (instances.overrides?.tada) {
        instances.overrides.tada.instance_id = bogusId
      } else if (instances.default) {
        instances.default.instance_id = bogusId
      }
      await fsp.writeFile(INSTANCES_PATH, JSON.stringify(instances, null, 2) + '\n')

      await page.click('[data-testid="platform-status-trigger"]')
      await page.waitForSelector('[data-testid="platform-panel"]')
      await page.click('[data-testid="platform-drain-now"]')
      await page.waitForSelector('[data-testid="platform-confirm-instance-id"]', { timeout: 10_000 })

      // Confirm offlinePostDrainUid is NOT in Core yet
      const coreBefore = await mgQuery(operatorJwt, {
        op: 'query',
        target_type: 'entity',
        type: 'Task',
        count: 100,
      })
      const leaked = (coreBefore.results ?? []).find((e) => e.data?.refs?.tada === offlinePostDrainUid)
      assert.equal(leaked, undefined, 'offlinePostDrainUid must NOT drain while instance_id is mismatched')

      // Confirm new instance_id and drain
      await page.click('[data-testid="platform-confirm-instance-id"]')
      await page.waitForSelector('[data-testid="platform-confirm-instance-id"]', {
        state: 'detached',
        timeout: 10_000,
      })
      await page.click('[data-testid="platform-drain-now"]')
      await page.waitForFunction(
        () => document.querySelector('[data-testid="platform-pending-count"]')?.textContent?.trim() === '0',
        null,
        { timeout: 15_000 },
      )

      const remap = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      assert.match(remap[offlinePostDrainUid] ?? '', /^core_/, 'offlinePostDrainUid must drain after confirm')
      pass('S9', 'instance_id mismatch failed closed, then confirmed & drained cleanly')
    }

    // -----------------------------------------------------------------------
    // S10 — Electron notification sweep (task + virtual occurrence) + retract
    // -----------------------------------------------------------------------
    {
      // Dates are TODAY-relative (the app zone Asia/Singapore — the sweep's
      // now is INJECTED, so the wall clock never matters): a yesterday-started
      // task would be floated by the rollover sweep (start deleted) before the
      // reminder pass ever saw it. The step's semantics are unchanged: task +
      // series both start at today 09:00, the sweep fires exactly at 09:00.
      const notifDay = DateTime.now().setZone('Asia/Singapore').toISODate()
      const nowIso = `${notifDay}T09:00:00+08:00`
      const addNotifTask = await page.evaluate(
        (day) =>
          window.memogardenAppkit.app.invoke('tada.cmd', {
            op: 'add',
            args: { title: 'Notify E2E task', start: `${day} 09:00`, notify: true },
          }),
        notifDay,
      )
      assert.equal(addNotifTask.ok, true)
      const notifyTaskUid = addNotifTask.result.item.uid

      const addNotifSeries = await page.evaluate(
        (day) =>
          window.memogardenAppkit.app.invoke('tada.cmd', {
            op: 'add',
            args: {
              title: 'Notify E2E series',
              start: `${day} 09:00`,
              rrule: 'FREQ=DAILY;INTERVAL=1',
              notify: true,
            },
          }),
        notifDay,
      )
      assert.equal(addNotifSeries.ok, true)
      const notifySeriesUid = addNotifSeries.result.item.uid

      const sweep1 = await page.evaluate(
        (iso) => window.memogardenAppkit.app.invoke('tada.notifications.sweepNow', { nowIso: iso }),
        nowIso,
      )
      assert.equal(sweep1.ok, true)
      assert.ok(sweep1.fired >= 2, `Expected fired >= 2, got ${JSON.stringify(sweep1)}`)
      const virtualKey = `series|${notifySeriesUid}|${notifDay}T09:00`
      const taskKey = sweep1.activeTags.find((t) => t.includes(notifyTaskUid))
      assert.ok(taskKey, `Expected task fireKey in activeTags: ${JSON.stringify(sweep1.activeTags)}`)
      assert.ok(
        sweep1.activeTags.includes(virtualKey),
        `Expected virtual fireKey ${virtualKey} in activeTags: ${JSON.stringify(sweep1.activeTags)}`,
      )

      const mockLog = await fsp.readFile(
        path.join(STORE_DIR, 'app_local', 'notify', 'mock-log.jsonl'),
        'utf8',
      )
      assert.ok(mockLog.includes(taskKey), 'mock-log.jsonl missing task fireKey')
      assert.ok(mockLog.includes(virtualKey), 'mock-log.jsonl missing virtual fireKey')

      // Mark task done and verify retract
      const doneRes = await page.evaluate(
        (uid) => window.memogardenAppkit.app.invoke('tada.cmd', { op: 'done', args: { ref: uid } }),
        notifyTaskUid,
      )
      assert.equal(doneRes.ok, true)

      const sweep2 = await page.evaluate(
        (iso) => window.memogardenAppkit.app.invoke('tada.notifications.sweepNow', { nowIso: iso }),
        nowIso,
      )
      assert.equal(sweep2.ok, true)
      assert.ok(sweep2.retracted >= 1, `Expected retracted >= 1, got ${JSON.stringify(sweep2)}`)
      assert.equal(sweep2.activeTags.includes(taskKey), false, 'Retracted task key must leave activeTags')
      pass('S10', `notification sweep fired=${sweep1.fired} (task + virtual), retracted=${sweep2.retracted}`)
    }

    // -----------------------------------------------------------------------
    // S11 — In-app TickTick sync (store-direct, zero /reload)
    // -----------------------------------------------------------------------
    {
      // Seeded ticktick-map.json has lastSuccess: '2026-12-13T00:00:00Z' -> since = '2026-12-12T23:00:00Z'
      const stub = {
        'project list --json': JSON.stringify([{ id: 'proj-e2e', name: 'E2E Project', closed: false }]),
        'task filter --status 0 --json': JSON.stringify([
          {
            id: 'tt-e2e-1',
            projectId: 'proj-e2e',
            title: 'Stubbed TickTick E2E Task',
            timeZone: 'Asia/Singapore',
          },
        ]),
        'task completed --start-date 2026-12-12T23:00:00Z --json': '[]',
      }
      await fsp.writeFile(TICKTICK_STUB_PATH, JSON.stringify(stub, null, 2) + '\n')

      const syncRes = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.syncTickTick'),
      )
      assert.equal(syncRes.ok, true, `TickTick sync failed: ${JSON.stringify(syncRes)}`)
      assert.ok(syncRes.counts.added >= 1, `Expected added >= 1, got ${JSON.stringify(syncRes)}`)

      const ttMap = JSON.parse(
        await fsp.readFile(path.join(STORE_DIR, 'app_local', 'import', 'ticktick-map.json'), 'utf8'),
      )
      assert.ok(ttMap.open['tt-e2e-1']?.uid, 'ticktick-map.json must record tt-e2e-1')
      const ttUid = ttMap.open['tt-e2e-1'].uid
      const ttEnt = JSON.parse(
        await fsp.readFile(path.join(STORE_DIR, 'entities', 'Task', `${ttUid}.json`), 'utf8'),
      )
      assert.equal(ttEnt.payload?.app_local?.raw?.source, 'ticktick')

      const syncLogLines = (
        await fsp.readFile(path.join(STORE_DIR, 'app_local', 'import', 'sync-log.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
      assert.ok(syncLogLines.length >= 2, 'sync-log.jsonl must have appended a new entry')
      pass('S11', `in-app TickTick sync added=${syncRes.counts.added}, uid=${ttUid}, zero /reload`)
    }

    // -----------------------------------------------------------------------
    // S12 — destroy()-don't-hide window lifecycle (§12.3)
    // -----------------------------------------------------------------------
    {
      const exitPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('S12 timed out waiting for Electron exit')), 10_000)
        electronApp.process().once('exit', (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      try {
        await page.evaluate(() => window.memogardenAppkit.app.invoke('tada.window.close'))
      } catch {
        /* the window is destroyed synchronously by the IPC handler — the
           renderer's connection drops before the evaluate answer arrives */
      }
      const exitCode = await exitPromise
      electronApp = null
      assert.equal(exitCode, 0, `Expected clean exit code 0 on window close, got ${exitCode}`)
      pass('S12', 'tada.window.close destroyed window and exited cleanly with code 0')
    }

    // -----------------------------------------------------------------------
    // S13 — Console & network hygiene audit
    // -----------------------------------------------------------------------
    {
      assert.deepEqual(audit.pageErrors, [], `Unexpected pageerror(s): ${audit.pageErrors.join('; ')}`)
      assert.deepEqual(audit.consoleErrors, [], `Unexpected console.error(s): ${audit.consoleErrors.join('; ')}`)
      assert.deepEqual(
        audit.forbiddenRequests,
        [],
        `Unexpected legacy network request(s): ${audit.forbiddenRequests.join('; ')}`,
      )
      pass('S13', '0 pageerrors, 0 console.errors, 0 legacy HTTP/SW requests across both launches')
    }

    // -----------------------------------------------------------------------
    // S14 — snapshot fact-drain E2E (slice 5.1b: feeder → /mg/drain fact lane)
    // -----------------------------------------------------------------------
    let dayA // S14 fixture days, reused by S15
    let dayB
    let dayC
    let cursorFrontier // the S14-end fact cursor value (S15 rewinds to it)
    {
      // 14a. The S6 drain already carried the migrated 2026-12-13 snapshot on
      // the worktree fact lane — the cursor must sit PAST it (never null).
      const cursorPath = path.join(STORE_DIR, 'app_local', 'drain-facts-cursor.json')
      const cursorS6 = JSON.parse(await fsp.readFile(cursorPath, 'utf8'))
      assert.ok(
        typeof cursorS6.last_day === 'string' && cursorS6.last_day >= '2026-12-14',
        `S6-era fact cursor frontier must be past the migrated day: ${JSON.stringify(cursorS6)}`,
      )

      // 14b. Third launch (the S5/S6 flow — enrollment persists in the scratch
      // registry/vault). The boot drain collects nothing new (the fixture day
      // files do not exist yet), so the explicit run below owns the whole fact
      // batch deterministically. The settle also consumes any REAL snapshot
      // days written by earlier steps (S10's done op writes the real today),
      // so the fixture days below are computed from the POST-settle frontier:
      // it is by construction strictly past every existing day file.
      {
        const relaunched = await launchElectronAndAttach(audit)
        electronApp = relaunched.app
        page = relaunched.page
        const settle = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
        assert.equal(settle.ok, true, `S14 settle drain failed: ${JSON.stringify(settle)}`)
      }
      const cursorSettled = JSON.parse(await fsp.readFile(cursorPath, 'utf8'))

      // 14c. Fixture days, computed from the SETTLED cursor frontier so the
      // run is date-independent (any real-store snapshot days — e.g. S10's
      // done op — sit strictly below the settled frontier).
      dayA = dayAfterOf(cursorSettled.last_day)
      dayB = dayAfterOf(dayA)
      dayC = dayAfterOf(dayB) // S15's adopt day (beyond S14's last day)
      const snapDir = path.join(STORE_DIR, 'app_local', 'snapshots')
      for (const d of [dayA, dayB, dayC]) {
        assert.equal(
          fs.existsSync(path.join(snapDir, `${d}.json`)),
          false,
          `fixture day ${d} must be unclaimed by real store writes`,
        )
      }

      // ≥2 day files: dayA (Asia/Singapore) + dayB (non-UTC America/New_York).
      // Entries: completed-with-notes, cancelled-without-notes (with a start,
      // pinning the cancelled→start canonical_at branch), no-notes done, and a
      // recurring uid on TWO days.
      const snapA = {
        date: dayA,
        timeZone: 'Asia/Singapore',
        entries: [
          { uid: SNAP_DONE_NOTES, kind: 'task', title: 'Snapshot done with notes', notes: 'Drained note body A', start: `${dayA}T09:00`, duration: 'PT30M', outcome: 'done', at: `${dayA}T10:00`, tags: ['e2e', 'snap'] },
          { uid: SNAP_CANCELLED, kind: 'task', title: 'Snapshot cancelled with start', start: `${dayA}T11:00`, duration: 'PT30M', outcome: 'cancelled', at: `${dayA}T11:30`, tags: [] },
          { uid: SNAP_DONE_BARE, kind: 'task', title: 'Snapshot done bare', start: `${dayA}T14:00`, duration: 'PT1H', outcome: 'done', at: `${dayA}T15:00`, tags: [] },
          { uid: SNAP_RECURRING, kind: 'task', title: 'Snapshot recurring occurrence', start: `${dayA}T07:30`, duration: 'PT15M', outcome: 'done', at: `${dayA}T08:00`, tags: [] },
        ],
      }
      const snapB = {
        date: dayB,
        timeZone: 'America/New_York',
        entries: [
          { uid: SNAP_RECURRING, kind: 'task', title: 'Snapshot recurring occurrence', start: `${dayB}T07:30`, duration: 'PT15M', outcome: 'done', at: `${dayB}T08:00`, tags: ['e2e'] },
        ],
      }
      await fsp.writeFile(path.join(snapDir, `${dayA}.json`), JSON.stringify(snapA, null, 2) + '\n')
      await fsp.writeFile(path.join(snapDir, `${dayB}.json`), JSON.stringify(snapB, null, 2) + '\n')

      // 14d. Trigger drain — exactly the 6 new fact records (5 Events + 1 Note).
      // The IPC surface returns the UI-projected summary (the fact sub-counts
      // live on the SDK DrainSummary only — phase-2 pinned the renderer bridge
      // shape); its drained/duplicates tally IS fact-aware, and entities were
      // fully drained in S6–S11, so this run's counts are all-fact.
      const s14 = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(s14.ok, true, `S14 drain failed: ${JSON.stringify(s14)}`)
      assert.equal(s14.summary.drained, 6, `S14 drained tally: ${JSON.stringify(s14.summary)}`)
      assert.equal(s14.summary.duplicates, 0, `S14 duplicates tally: ${JSON.stringify(s14.summary)}`)

      // 14e. The persisted summary — the acked drain_log entry carries the full
      // per-record results (status, via, global_uuid): every fact record minted
      // (`via: "mint"`, decision 6), never adopted or replayed here.
      const remapS14 = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      const factKeys = [
        `${SNAP_DONE_NOTES}::${dayA}`,
        `${SNAP_DONE_NOTES}::${dayA}::note`,
        `${SNAP_CANCELLED}::${dayA}`,
        `${SNAP_DONE_BARE}::${dayA}`,
        `${SNAP_RECURRING}::${dayA}`,
        `${SNAP_RECURRING}::${dayB}`,
      ]
      const drainLogS14 = (await fsp.readFile(path.join(STORE_DIR, 'drain_log.ndjson'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
      const resultByInternal = new Map()
      for (const e of drainLogS14) {
        if (e.state !== 'acked' || !Array.isArray(e.results)) continue
        for (const r of e.results) resultByInternal.set(r.internal_uuid, r)
      }
      for (const k of factKeys) {
        const r = resultByInternal.get(k)
        assert.ok(r, `no acked drain_log result for ${k}`)
        assert.equal(r.status, 'mapped', `S14 result for ${k}: ${JSON.stringify(r)}`)
        assert.equal(r.via, 'mint', `S14 fresh facts must mint (via): ${JSON.stringify(r)}`)
        assert.match(r.global_uuid ?? '', /^soil_/, `S14 ${k} global uuid must be soil_-prefixed`)
        assert.match(remapS14[k] ?? '', /^soil_/, `remap[${k}] must be soil_-prefixed`)
      }

      // 14f. Cursor advanced past BOTH fixture days (terminal past-the-end form).
      cursorFrontier = JSON.parse(await fsp.readFile(cursorPath, 'utf8')).last_day
      assert.equal(cursorFrontier, dayC, `cursor frontier must point past ${dayB}: ${cursorFrontier}`)

      // 14g. Core assertions via the 18600 lane: every drained Event/Note fact
      // with full provenance. metadata.refs.tada + metadata.drain are written
      // by the worktree fact lane ONLY — their presence is the live-lane proof.
      const facts = (
        await mgQuery(operatorJwt, {
          op: 'query',
          target_type: 'fact',
          filters: { 'metadata.source': 'tada' },
          count: 100,
        })
      ).results ?? []
      const expectedEvents = [
        { uid: 'e2e00000-0000-4000-8000-00000000000c', day: '2026-12-13', zone: 'Asia/Singapore', at: '2026-12-13T10:00', start: null, status: 'completed', title: 'Migrated daily standup occurrence' },
        { uid: SNAP_DONE_NOTES, day: dayA, zone: 'Asia/Singapore', at: `${dayA}T10:00`, start: `${dayA}T09:00`, status: 'completed', title: 'Snapshot done with notes' },
        { uid: SNAP_CANCELLED, day: dayA, zone: 'Asia/Singapore', at: `${dayA}T11:30`, start: `${dayA}T11:00`, status: 'cancelled', title: 'Snapshot cancelled with start' },
        { uid: SNAP_DONE_BARE, day: dayA, zone: 'Asia/Singapore', at: `${dayA}T15:00`, start: `${dayA}T14:00`, status: 'completed', title: 'Snapshot done bare' },
        { uid: SNAP_RECURRING, day: dayA, zone: 'Asia/Singapore', at: `${dayA}T08:00`, start: `${dayA}T07:30`, status: 'completed', title: 'Snapshot recurring occurrence' },
        { uid: SNAP_RECURRING, day: dayB, zone: 'America/New_York', at: `${dayB}T08:00`, start: `${dayB}T07:30`, status: 'completed', title: 'Snapshot recurring occurrence' },
      ]
      for (const exp of expectedEvents) {
        const hits = facts.filter(
          (f) => f.type === 'Event' && f.data?.source_id === exp.uid && f.metadata?.day === exp.day,
        )
        assert.equal(hits.length, 1, `expected exactly 1 Event fact for ${exp.uid} on ${exp.day}, got ${hits.length}`)
        const f = hits[0]
        const resolvedAt = naiveUtc(exp.at, exp.zone)
        const startAt = exp.start ? naiveUtc(exp.start, exp.zone) : null
        const canonicalAt = exp.status === 'completed' ? resolvedAt : startAt
        assert.equal(f.data.source_id, exp.uid, 'data.source_id must be the RAW uid, not <uid>::<day>')
        assert.equal(f.data.title, exp.title)
        assert.equal(f.data.kind, 'task')
        assert.equal(f.metadata.refs.tada, `${exp.uid}::${exp.day}`, `refs.tada idempotency key: ${JSON.stringify(f.metadata)}`)
        assert.ok(f.metadata.drain && typeof f.metadata.drain === 'object', 'drain provenance block missing')
        assert.equal(f.metadata.status, exp.status)
        assert.equal(f.metadata.resolved_at, resolvedAt)
        assert.equal(f.canonical_at, canonicalAt, `canonical_at rule (${exp.status}): ${f.canonical_at}`)
        assert.ok(Array.isArray(f.metadata.scopes) && f.metadata.scopes.length >= 1, 'drained fact must carry a scope stamp')
      }

      // The Note fact (non-blank notes only), pointing at its same-batch Event.
      const noteHits = facts.filter((f) => f.type === 'Note' && f.metadata?.task_source_id === SNAP_DONE_NOTES)
      assert.equal(noteHits.length, 1, `expected exactly 1 Note fact for ${SNAP_DONE_NOTES}`)
      const nf = noteHits[0]
      assert.equal(nf.metadata.refs.tada, `${SNAP_DONE_NOTES}::${dayA}::note`)
      assert.ok(nf.metadata.drain && typeof nf.metadata.drain === 'object')
      assert.equal(nf.metadata.day, dayA)
      assert.equal(nf.data.description, 'Drained note body A')
      assert.equal(nf.canonical_at, naiveUtc(`${dayA}T10:00`, 'Asia/Singapore'))

      // 14h. The contained_by relation is a soil ROW (not a field on the fact
      // response): Note → Event, both soil uuids.
      const relRows = await soilRelationRows('contained_by')
      const noteSoil = remapS14[`${SNAP_DONE_NOTES}::${dayA}::note`]
      const eventSoil = remapS14[`${SNAP_DONE_NOTES}::${dayA}`]
      assert.ok(
        relRows.some((r) => r.source === noteSoil && r.target === eventSoil),
        `contained_by row ${noteSoil} → ${eventSoil} missing (${relRows.length} contained_by rows)`,
      )
      pass('S14', `fact-drain: 6 facts minted (5 Events + 1 Note; provenance, RAW source_id, translate canonical_at, scope stamp verified), remap + cursor advanced, contained_by soil row verified`)
    }

    // -----------------------------------------------------------------------
    // S15 — cross-lane ADOPT + kill -9 replay (mirror of S7's technique)
    // -----------------------------------------------------------------------
    {
      const cursorPath = path.join(STORE_DIR, 'app_local', 'drain-facts-cursor.json')
      const remapPath = path.join(STORE_DIR, 'remap.json')

      // 15a. Third fixture day — strictly beyond the S14-end frontier (a file
      // dated EXACTLY at the frontier would be skipped as "fully drained").
      const dayD = dayAfterOf(dayC)
      const factInternal = `${SNAP_ADOPT}::${dayD}`
      const snapD = {
        date: dayD,
        timeZone: 'Asia/Singapore',
        entries: [
          { uid: SNAP_ADOPT, kind: 'task', title: 'Snapshot adopt target', start: `${dayD}T09:00`, duration: 'PT30M', outcome: 'done', at: `${dayD}T09:45`, tags: [] },
        ],
      }
      await fsp.writeFile(path.join(STORE_DIR, 'app_local', 'snapshots', `${dayD}.json`), JSON.stringify(snapD, null, 2) + '\n')

      // 15b. Pre-seed the IMPORTER-shaped fact via the 18600 lane (JWT/admin):
      // same (metadata.source, data.source_id, metadata.day) identity the
      // feeder's payload would adopt against.
      const adoptUuid = (await mgQuery(operatorJwt, {
        op: 'add',
        type: 'Event',
        data: {
          source_id: SNAP_ADOPT,
          title: 'Importer-lane twin',
          kind: 'task',
          start_at: naiveUtc(`${dayD}T09:00`, 'Asia/Singapore'),
          ends_at: naiveUtc(`${dayD}T09:30`, 'Asia/Singapore'),
        },
        metadata: { source: 'tada', day: dayD, status: 'completed', resolved_at: naiveUtc(`${dayD}T09:45`, 'Asia/Singapore') },
        canonical_at: naiveUtc(`${dayD}T09:45`, 'Asia/Singapore'),
      })).uuid
      assert.match(adoptUuid ?? '', /^soil_/, `importer twin add must return a soil uuid`)

      // 15c. Draining the SAME (uid, day) must ADOPT — a duplicate carrying the
      // PRE-EXISTING soil uuid (a mint would carry a fresh one) — never mint.
      // The tally is fact-aware (entities were fully drained by S15's start).
      const s15 = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(s15.ok, true, `S15 adopt drain failed: ${JSON.stringify(s15)}`)
      assert.equal(s15.summary.duplicates, 1, `S15 duplicates tally: ${JSON.stringify(s15.summary)}`)
      assert.equal(s15.summary.drained, 0, `S15 drained tally: ${JSON.stringify(s15.summary)}`)

      // The persisted per-record result proves the ADOPT lane itself.
      const logS15 = (await fsp.readFile(path.join(STORE_DIR, 'drain_log.ndjson'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
      const adoptResults = logS15
        .filter((e) => e.state === 'acked' && Array.isArray(e.results))
        .flatMap((e) => e.results)
        .filter((r) => r.internal_uuid === factInternal)
      assert.equal(adoptResults.length, 1, `expected exactly 1 acked result for ${factInternal}`)
      assert.equal(adoptResults[0].status, 'duplicate', `S15 adopt result: ${JSON.stringify(adoptResults[0])}`)
      assert.equal(adoptResults[0].via, 'adopt', `S15 must resolve via the adopt lane: ${JSON.stringify(adoptResults[0])}`)
      assert.equal(adoptResults[0].global_uuid, adoptUuid, 'duplicate must carry the importer soil uuid')

      const remapS15 = JSON.parse(await fsp.readFile(remapPath, 'utf8'))
      assert.equal(remapS15[factInternal], adoptUuid, 'remap must carry the ADOPTED soil uuid')

      // 15d. Core: still exactly ONE Event for (uid, day) — the immutable
      // importer twin, unstamped (adopt must not write refs onto it).
      const dayFacts = (
        await mgQuery(operatorJwt, { op: 'query', target_type: 'fact', filters: { 'metadata.day': dayD }, count: 100 })
      ).results ?? []
      const adoptHits = dayFacts.filter((f) => f.type === 'Event' && f.data?.source_id === SNAP_ADOPT)
      assert.equal(adoptHits.length, 1, `expected exactly 1 Event for ${SNAP_ADOPT} on ${dayD}, got ${adoptHits.length}`)
      assert.equal(adoptHits[0].uuid, adoptUuid)
      assert.equal(adoptHits[0].metadata?.refs?.tada, undefined, 'adopt must not stamp refs onto the immutable importer fact')

      // 15e. Crash window (S7 technique): rewind local state to the exact
      // sent-but-not-acked moment, SIGKILL the app, relaunch against the same
      // store. Cursor rewinds to the S14-end frontier.
      const rewindToCrashWindow = async () => {
        const drainLogPath = path.join(STORE_DIR, 'drain_log.ndjson')
        const entries = (await fsp.readFile(drainLogPath, 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
        // S7's technique: find the SENT entry carrying the fact (acked entries
        // carry `results`, not `records`), then drop its `acked` counterpart.
        const sent = entries.find((e) => e.state === 'sent' && e.records?.some((r) => r.internal_uuid === factInternal))
        assert.ok(sent, 'expected a sent drain_log entry carrying the adopt fact')
        const kept = entries.filter((e) => !(e.state === 'acked' && e.batch_id === sent.batch_id))
        await fsp.writeFile(drainLogPath, kept.map((e) => JSON.stringify(e)).join('\n') + '\n')
        const remap = JSON.parse(await fsp.readFile(remapPath, 'utf8'))
        delete remap[factInternal]
        await fsp.writeFile(remapPath, JSON.stringify(remap, null, 2) + '\n')
        await fsp.writeFile(cursorPath, JSON.stringify({ last_day: cursorFrontier, boundary: {} }, null, 2) + '\n')
      }

      await rewindToCrashWindow()
      const deadPid = electronApp.process().pid
      const exitPromise = new Promise((resolve) => electronApp.process().once('exit', resolve))
      process.kill(deadPid, 'SIGKILL')
      await exitPromise
      electronApp = null

      const relaunched = await launchElectronAndAttach(audit)
      electronApp = relaunched.app
      page = relaunched.page
      const settle = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(settle.ok, true, `S15 post-crash settle drain failed: ${JSON.stringify(settle)}`)

      // 15f. Deterministic replay ON the relaunched app: rewind AGAIN (the boot
      // drain may already have re-acked the batch) — this explicit run then
      // MUST replay the unacked sent batch and MUST see the fact duplicate.
      await rewindToCrashWindow()
      const replay = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(replay.ok, true, `S15 replay drain failed: ${JSON.stringify(replay)}`)
      assert.ok(replay.summary.replayedBatches >= 1, `expected replayedBatches >= 1: ${JSON.stringify(replay.summary)}`)
      assert.ok(replay.summary.duplicates >= 1, `expected fact-aware duplicates >= 1: ${JSON.stringify(replay.summary)}`)

      // 15g. Converged final state: SAME adopt uuid re-derived, ONE Core row,
      // cursor past the adopt day, no duplicate rows anywhere.
      const remapAfter = JSON.parse(await fsp.readFile(remapPath, 'utf8'))
      assert.equal(remapAfter[factInternal], adoptUuid, 'replay must re-derive the SAME soil uuid')
      const dayFacts2 = (
        await mgQuery(operatorJwt, { op: 'query', target_type: 'fact', filters: { 'metadata.day': dayD }, count: 100 })
      ).results ?? []
      assert.equal(
        dayFacts2.filter((f) => f.type === 'Event' && f.data?.source_id === SNAP_ADOPT).length,
        1,
        'replay minted a duplicate row',
      )
      const cursorAfter = JSON.parse(await fsp.readFile(cursorPath, 'utf8'))
      assert.equal(cursorAfter.last_day, dayAfterOf(dayD), `cursor must converge past ${dayD}: ${JSON.stringify(cursorAfter)}`)
      assert.deepEqual(cursorAfter.boundary, {})
      pass('S15', `adopt carried the importer soil uuid (via=adopt, no second row); kill -9 + relaunch replay: replayedBatches=${replay.summary.replayedBatches}, duplicates=${replay.summary.duplicates}, cursor converged`)
    }

    // -----------------------------------------------------------------------
    // S16 — companion hosting + login story (slice 5.1b: webapp mode)
    // -----------------------------------------------------------------------
    {
      // 16a. Companion build (webapp mode) + package into the scratch apps root.
      const distWebapp = path.join(REPO_ROOT, 'packages', 'web', 'dist-webapp')
      if (!fs.existsSync(path.join(distWebapp, 'index.html'))) {
        await execFile('npm', ['run', 'build:webapp', '-w', '@tada/web'], { cwd: REPO_ROOT })
      }
      await execFile('node', [path.join(REPO_ROOT, 'scripts', 'package-app.mjs'), '--out', path.join(SCRATCH, 'apps')], {
        cwd: REPO_ROOT,
      })
      for (const f of ['memogarden.app.yaml', 'dist-webapp/index.html', 'dist-webapp/sw.js']) {
        assert.ok(fs.existsSync(path.join(SCRATCH, 'apps', 'tada', f)), `package missing ${f}`)
      }
      // The worker must PARSE — a `*/` inside a doc comment once ended the
      // block comment early and the script failed evaluation at registration
      // (invisible to unit tests, which never execute the worker).
      await execFile('node', ['--check', path.join(SCRATCH, 'apps', 'tada', 'dist-webapp', 'sw.js')])

      // 16b. Platform surface: shell, 308 canonical redirect, path-scoped
      // worker header, asset, unknown slug, bogus-Host 403.
      const shell = await fetch(`${PLATFORM_URL}/apps/tada/`)
      assert.equal(shell.status, 200, `GET /apps/tada/ → ${shell.status}`)
      const shellHtml = await shell.text()
      assert.ok(shellHtml.includes('/apps/tada/assets/'), 'companion shell must be app-anchored')
      const bare = await fetch(`${PLATFORM_URL}/apps/tada`, { redirect: 'manual' })
      assert.equal(bare.status, 308, `bare /apps/tada must 308, got ${bare.status}`)
      assert.equal(bare.headers.get('location'), '/apps/tada/')
      const swRes = await fetch(`${PLATFORM_URL}/apps/tada/sw.js`)
      assert.equal(swRes.status, 200, `GET /apps/tada/sw.js → ${swRes.status}`)
      assert.equal(swRes.headers.get('service-worker-allowed'), '/apps/tada/')
      assert.ok((await swRes.text()).includes("const BASE = '/apps/tada/'"), 'served sw.js must be the companion worker')
      const assetPath = shellHtml.match(/\/apps\/tada\/assets\/[^"']+/)?.[0]
      assert.ok(assetPath, 'no asset reference found in the companion shell')
      const assetRes = await fetch(`${PLATFORM_URL}${assetPath}`)
      assert.equal(assetRes.status, 200, `asset ${assetPath} → ${assetRes.status}`)
      const missing = await fetch(`${PLATFORM_URL}/apps/never-installed/`)
      assert.equal(missing.status, 404, `unknown slug must 404, got ${missing.status}`)
      assert.equal(await statusWithHost('/apps/tada/', 'hostile-host.example'), 403, 'bogus Host must 403')

      // 16c. Headless Chromium story (readly e2e-webapp.mjs pattern).
      const { chromium } = await import(PLAYWRIGHT_MJS)
      const context = await chromium.launchPersistentContext(path.join(SCRATCH, 'chrome-profile'), {
        executablePath: CHROME_BIN,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check'],
      })
      const bpage = context.pages()[0] ?? (await context.newPage())
      const browserPageErrors = []
      bpage.on('pageerror', (e) => browserPageErrors.push(String(e)))
      const appUrl = 'http://localhost:17400/apps/tada/'
      try {
        await bpage.goto(appUrl, { waitUntil: 'load', timeout: 30_000 })

        // No session → auth banner hosting the LoginPanel.
        await bpage.waitForSelector('.pick-banner.auth-banner', { timeout: 30_000 })
        await bpage.waitForSelector('[data-testid="login-panel"]', { timeout: 10_000 })

        // Path-scoped service worker installed and controlling the page.
        await bpage.waitForFunction(() => navigator.serviceWorker?.controller ?? null, undefined, {
          timeout: 30_000,
        })
        const scope = await bpage.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope ?? null)
        assert.equal(scope, appUrl, `worker scope ${scope}, want ${appUrl}`)

        // Login (the S5 scratch operator credentials, BFF password lane).
        const creds = ['e2e_admin', 'E2e-Strong-Pass-2026!']
        await fillCompanionLogin(bpage, creds[0], creds[1])
        await clickSelector(bpage, '.login-panel button[type="submit"]')
        await bpage.waitForSelector('.pick-banner.auth-banner', { state: 'detached', timeout: 30_000 })

        // The timeline renders the drained entities (entities-only v1).
        await bpage.waitForFunction(
          () => {
            const t = document.body.innerText
            return t.includes('Migrated floating task') && t.includes('Notify E2E task')
          },
          undefined,
          { timeout: 60_000 },
        )

        // Logout through the BFF lane, then a focus pull re-raises the banner.
        await bpage.evaluate(async () => {
          const csrf = /(?:^|;\s*)mg_app_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? ''
          await fetch('/auth/session', {
            method: 'DELETE',
            headers: { 'X-MG-CSRF': decodeURIComponent(csrf) },
            credentials: 'same-origin',
          })
          window.dispatchEvent(new Event('focus'))
        })
        await bpage.waitForSelector('.pick-banner.auth-banner', { timeout: 30_000 })

        // Login again — cookie persistence sanity across a reload.
        await fillCompanionLogin(bpage, creds[0], creds[1])
        await clickSelector(bpage, '.login-panel button[type="submit"]')
        await bpage.waitForSelector('.pick-banner.auth-banner', { state: 'detached', timeout: 30_000 })
        await bpage.reload({ waitUntil: 'load', timeout: 45_000 })
        await bpage.waitForSelector('.pick-banner.auth-banner', { state: 'detached', timeout: 30_000 })
        await bpage.waitForFunction(() => document.body.innerText.includes('Migrated floating task'), undefined, {
          timeout: 60_000,
        })
      } finally {
        await context.close().catch(() => {})
      }
      assert.deepEqual(browserPageErrors, [], `companion pageerrors: ${browserPageErrors.join('; ')}`)

      // Electron launches 3–4 (S14/S15 relaunches) stayed clean too.
      assert.deepEqual(audit.pageErrors, [], `Unexpected pageerror(s): ${audit.pageErrors.join('; ')}`)
      assert.deepEqual(audit.consoleErrors, [], `Unexpected console.error(s): ${audit.consoleErrors.join('; ')}`)
      assert.deepEqual(
        audit.forbiddenRequests,
        [],
        `Unexpected legacy network request(s): ${audit.forbiddenRequests.join('; ')}`,
      )
      pass('S16', `companion hosted at /apps/tada/ (308, SW-Allowed, assets, 404, hostile-Host 403); login → drained entities render → logout → re-login survives reload; SW scope ${appUrl}`)
    }

    // -----------------------------------------------------------------------
    // S17 — session-lane write path (slice 5.1c C5; §7.3 + §7.2 write lane)
    // -----------------------------------------------------------------------
    // Run order note: S17's flip of the scratch CONFIG precedes S18's flip of
    // the desktop STORE — §13.1's real cutover order is config-line → webapp
    // lane live → (S18) the desktop store flip, and the S18 gate's Core-fact
    // equality REQUIRES the desktop journal to mirror every session-lane fact
    // before it can pass (S18 seeds that mirror — the deterministic
    // <uid>::<day> convergence this slice exists to prove).
    let operatorApiKey
    let webTaskUid
    let webGlobalUuid
    let webFactDay
    let webEventSoil
    {
      // 17a. Flip the scratch platform config + restart; /-/health must
      // advertise the tada write lane; mint the operator API key the flip
      // gate's Core facts check will use (S18).
      gunicornRef = await restartPlatformWithConfig(gunicornRef, CONFIG_FLIPPED)
      const healthJson = await (await fetch(`${PLATFORM_URL}/-/health`)).json()
      assert.equal(healthJson.apps?.tada?.write_lane, true, `health must advertise write_lane: ${JSON.stringify(healthJson)}`)
      operatorApiKey = await mintOperatorApiKey(operatorJwt)
      // The scratch instance_id is per-boot (§8.1): the restart rotated it,
      // so the desktop's registry pin is stale and its next drain would fail
      // closed. Re-pin to the live health id — the same end state S9's
      // confirm flow produces, without the dialog round-trip.
      {
        const instances = JSON.parse(await fsp.readFile(INSTANCES_PATH, 'utf8'))
        if (instances.overrides?.tada) instances.overrides.tada.instance_id = healthJson.instance_id
        else if (instances.default) instances.default.instance_id = healthJson.instance_id
        else throw new Error(`unexpected instances registry shape: ${JSON.stringify(instances)}`)
        await fsp.writeFile(INSTANCES_PATH, JSON.stringify(instances, null, 2) + '\n')
      }

      // 17b. Headless-Chromium story on the SAME companion package (fresh
      // profile), with a wire recorder for the session-lane drain POSTs.
      const { chromium } = await import(PLAYWRIGHT_MJS)
      const context = await chromium.launchPersistentContext(path.join(SCRATCH, 'chrome-profile-51c'), {
        executablePath: CHROME_BIN,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check'],
      })
      const bpage = context.pages()[0] ?? (await context.newPage())
      const browserPageErrors = []
      bpage.on('pageerror', (e) => browserPageErrors.push(String(e)))
      const drainWire = []
      bpage.on('request', (req) => {
        if (req.method() !== 'POST' || !req.url().endsWith('/mg/drain')) return
        const entry = {
          referer: req.headers()['referer'] ?? '',
          body: req.postData() ?? '',
          records: [],
          finished: false,
          failed: false,
        }
        try {
          entry.records = JSON.parse(entry.body)?.records ?? []
        } catch {
          /* keep raw body */
        }
        drainWire.push(entry)
        req.on('requestfinished', () => {
          entry.finished = true
        })
        req.on('requestfailed', () => {
          entry.failed = true
        })
      })

      const CREATE_TITLE = 'Session-lane E2E task'
      const EDIT_TITLE = 'Session-lane E2E task (edited)'
      const creds = ['e2e_admin', 'E2e-Strong-Pass-2026!']
      try {
        await bpage.goto(`${PLATFORM_LOCAL}/apps/tada/`, { waitUntil: 'load', timeout: 30_000 })
        await bpage.waitForSelector('.pick-banner.auth-banner', { timeout: 30_000 })
        await fillCompanionLogin(bpage, creds[0], creds[1])
        await clickSelector(bpage, '.login-panel button[type="submit"]')
        await bpage.waitForSelector('.pick-banner.auth-banner', { state: 'detached', timeout: 30_000 })

        // The advertised flip flag goes live reactively — the C4 capture
        // surfaces (the per-day add buttons) render only when the lane is on.
        await bpage.waitForSelector('.tl-day.is-today .tl-dayadd', { timeout: 30_000 })
        assert.ok((await countCaptureSurfaces(bpage)) >= 1, 'capture surfaces must be live under the advertised lane')

        // 17c. CREATE via the day-add quick-add form (00:00 keeps the later
        // done un-gated); the outbox flush replays through the session lane.
        await clickSelector(bpage, '.tl-day.is-today .tl-dayadd')
        await fillSelector(bpage, '.tl-addform [aria-label="time"]', '00:00')
        await fillSelector(bpage, '.tl-addform [aria-label="item title"]', CREATE_TITLE)
        await clickButtonByText(bpage, '.tl-addform', 'add')
        await bpage.waitForFunction((t) => document.body.innerText.includes(t), CREATE_TITLE, undefined, { timeout: 30_000 })

        const allTasks = () => mgQuery(operatorJwt, { op: 'query', target_type: 'entity', type: 'Task', count: 100 })
        const created = await pollUntil(
          'session-lane create to reach Core',
          async () => ((await allTasks()).results ?? []).filter((e) => e.data?.title === CREATE_TITLE),
          (hits) => hits.length === 1,
        )
        webTaskUid = created[0].data.refs.tada
        webGlobalUuid = created[0].uuid
        assert.match(webTaskUid ?? '', /^[\da-f]{8}-/, `refs.tada must carry the client internal uuid: ${JSON.stringify(created[0].data)}`)
        assert.equal(created[0].data.source_id, webTaskUid, 'source_id must mirror the client uuid')
        assert.equal(created[0].data.drain?.lane, 'session', `P13 lane stamp: ${JSON.stringify(created[0].data.drain)}`)
        assert.equal(created[0].data.drain?.actor, 'e2e_admin', `P13 actor stamp: ${JSON.stringify(created[0].data.drain)}`)
        // The wire: the flush POST went to /mg/drain, Referer-bound to the
        // app page tree, carrying the create record under the client uuid.
        const createPost = drainWire.find((p) => p.records.some((r) => r.internal_uuid === webTaskUid))
        assert.ok(createPost, 'no drain POST carried the create record')
        assert.match(createPost.referer, /\/apps\/tada\//, `session-lane Referer binding: ${createPost.referer}`)
        assert.equal(createPost.records.find((r) => r.internal_uuid === webTaskUid)?.op, 'create')

        // 17d. EDIT through the detail card (title) — the full-mirror amend
        // goes out refs-preferred (C3 addressing choice). (Notes are NOT
        // typed here: the web lane has no durable notes carrier — the
        // full-mirror payload drops them and the post-flush full-replace
        // converges the local item to the note-less Core truth — so a
        // note-gated Note fact twin cannot come from a webapp-authored
        // note. Slice caveat; the Event/Note PAIR + contained_by row is
        // proven on the desktop feeder lane in S14.)
        await bpage.evaluate((title) => {
          const el = [...document.querySelectorAll('.ui-card-title')].find((n) => n.textContent.trim() === title)
          if (!el) throw new Error(`no card title "${title}"`)
          el.click()
        }, CREATE_TITLE)
        await bpage.waitForSelector('[aria-label="item detail"]', { timeout: 20_000 })
        await clickSelector(bpage, '[aria-label="item detail"] [aria-label="edit title and notes"]')
        await fillSelector(bpage, '[aria-label="edit title"]', EDIT_TITLE)
        await clickButtonByText(bpage, '[aria-label="item detail"]', 'save')
        const edited = await pollUntil(
          'session-lane amend to reach Core',
          async () => ((await allTasks()).results ?? []).filter((e) => e.uuid === webGlobalUuid),
          (hits) => hits.length === 1 && hits[0].data?.title === EDIT_TITLE,
        )
        assert.equal(edited[0].data.drain?.lane, 'session', `amend re-asserts the lane stamp: ${JSON.stringify(edited[0].data.drain)}`)
        assert.equal(edited[0].data.refs?.tada, webTaskUid, 'refs.tada untouched by the amend')
        const amendPost = [...drainWire].reverse().find((p) => p.records.some((r) => r.internal_uuid === webTaskUid && r.op === 'amend'))
        assert.ok(amendPost, 'no amend record hit the session lane')
        assert.equal(
          amendPost.records.find((r) => r.op === 'amend')?.internal_uuid,
          webTaskUid,
          'the client amended refs-replay style (recovered internal uuid wins)',
        )

        // 17e. COMPLETE via the detail card — the outbox flush applies the
        // amend + the completion Event fact through the session lane
        // (note-gated: no Note twin without durable notes — see 17d).
        await clickSelector(bpage, '[aria-label="item detail"] [aria-label="mark done"]')
        const tadaFacts = () =>
          mgQuery(operatorJwt, { op: 'query', target_type: 'fact', filters: { 'metadata.source': 'tada' }, count: 100 })
        const factsAfterDone = await pollUntil(
          'session-lane completion fact in Core',
          async () => (await tadaFacts()).results ?? [],
          (rows) => rows.some((f) => f.type === 'Event' && f.data?.source_id === webTaskUid),
        )
        const webEvent = factsAfterDone.find((f) => f.type === 'Event' && f.data?.source_id === webTaskUid)
        webFactDay = webEvent.metadata.day
        assert.match(webFactDay ?? '', /^\d{4}-\d{2}-\d{2}$/, `fact day: ${JSON.stringify(webEvent.metadata)}`)
        assert.equal(webEvent.metadata.refs.tada, `${webTaskUid}::${webFactDay}`, `deterministic fact key: ${JSON.stringify(webEvent.metadata.refs)}`)
        assert.equal(webEvent.metadata.drain?.lane, 'session', `fact lane stamp: ${JSON.stringify(webEvent.metadata.drain)}`)
        assert.equal(webEvent.metadata.status, 'completed')
        webEventSoil = webEvent.uuid
        assert.match(webEventSoil ?? '', /^soil_/)
        // The note-gate holds: no Note fact exists for a note-less completion.
        assert.equal(
          factsAfterDone.some((f) => f.type === 'Note' && f.metadata?.task_source_id === webTaskUid),
          false,
          'a note-less completion must not mint a Note fact',
        )

        // REPLAY (second pass, §7.5): the done batch's EXACT bytes re-POST
        // through the session lane (the crash-after-apply window's replay —
        // the journal-side windows are C3-unit-pinned; this pins the WIRE
        // contract). Every fact record must come back `duplicate`, the amend
        // idempotently `mapped`, and NO new rows may appear.
        const factsBeforeReplay = ((await tadaFacts()).results ?? []).length
        const donePost = drainWire[drainWire.length - 1]
        assert.ok(donePost && donePost.records.length >= 2, 'no done-flush body captured for the replay')
        const replayReport = await sessionDrain(await loginBffSession(creds[0], creds[1]), JSON.parse(donePost.body))
        const resultByUuid = new Map(replayReport.results.map((r) => [r.internal_uuid, r]))
        for (const rec of donePost.records) {
          const r = resultByUuid.get(rec.internal_uuid)
          assert.ok(r, `replay report missing ${rec.internal_uuid}`)
          if (rec.type === 'Event' || rec.type === 'Note') {
            assert.equal(r.status, 'duplicate', `replayed ${rec.type} must be a duplicate: ${JSON.stringify(r)}`)
            assert.match(r.global_uuid ?? '', /^soil_/, 'duplicate must carry the existing soil uuid')
          } else {
            assert.equal(r.status, 'mapped', `replayed ${rec.type} amend must map idempotently: ${JSON.stringify(r)}`)
          }
        }
        const factsAfterReplay = (await tadaFacts()).results ?? []
        assert.equal(factsAfterReplay.length, factsBeforeReplay, 'the replay minted rows — idempotency broken')
        assert.equal(
          factsAfterReplay.filter((f) => f.type === 'Event' && f.data?.source_id === webTaskUid).length,
          1,
          'duplicate Event after replay',
        )

        // 17f. Logout (BFF lane) → login persists: the replica re-hydrates
        // from Core and the written task renders; no further drain traffic.
        const drainCountBeforeRelogin = drainWire.length
        await bpage.evaluate(async () => {
          const csrf = /(?:^|;\s*)mg_app_csrf=([^;]+)/.exec(document.cookie)?.[1] ?? ''
          await fetch('/auth/session', {
            method: 'DELETE',
            headers: { 'X-MG-CSRF': decodeURIComponent(csrf) },
            credentials: 'same-origin',
          })
          window.dispatchEvent(new Event('focus'))
        })
        await bpage.waitForSelector('.pick-banner.auth-banner', { timeout: 30_000 })
        await fillCompanionLogin(bpage, creds[0], creds[1])
        await clickSelector(bpage, '.login-panel button[type="submit"]')
        await bpage.waitForSelector('.pick-banner.auth-banner', { state: 'detached', timeout: 30_000 })
        await bpage.waitForFunction((t) => document.body.innerText.includes(t), EDIT_TITLE, undefined, { timeout: 60_000 })
        await sleep(1_500)
        assert.equal(drainWire.length, drainCountBeforeRelogin, 'reads must not drain (empty outbox stays silent)')
      } finally {
        await context.close().catch(() => {})
      }
      assert.deepEqual(browserPageErrors, [], `companion pageerrors: ${browserPageErrors.join('; ')}`)
      pass(
        'S17',
        `session-lane write path: health advertises write_lane → capture surfaces live → create/edit/complete through POST /mg/drain (lane=session, actor=e2e_admin, refs-replay amend, completion Event fact at the deterministic <uid>::<day> key; the web lane has no durable notes carrier so no Note twin) → second-pass replay of the exact done batch: facts duplicate, amend idempotent, no new rows → logout/login persists`,
      )
    }

    // -----------------------------------------------------------------------
    // S18 — flip gate + desktop post-flip (slice 5.1c C5; §7.2 + §15 item 10)
    // -----------------------------------------------------------------------
    {
      const flipOpts = { storeRoot: STORE_DIR, coreUrl: PLATFORM_URL, apiKey: operatorApiKey }

      // 18a. The S15 ADOPT day retires from the journal (bytes preserved
      // beside it): the adopted twin was hand-minted in the IMPORTER-era
      // shape (no metadata.refs.tada — adopt never stamps), so the gate's
      // Core-fact equality would count `<uid>::<day>` MISSING forever. The
      // cursor is converged past that day and its fact lives in Core, so
      // retiring the journal's claim is operationally lossless. Documented
      // as a tooling caveat in the slice report: real stores with
      // importer-era adopted completions see the same MISSING evidence.
      const adoptDayPath = path.join(STORE_DIR, 'app_local', 'snapshots', `${dayAfterOf(dayC)}.json`)
      const adoptDayRetired = `${adoptDayPath}.retired-adopt-exercise`
      assert.equal(fs.existsSync(adoptDayPath), true, `expected the S15 adopt day file at ${adoptDayPath}`)
      await fsp.rename(adoptDayPath, adoptDayRetired)

      // 18b. Mirror the webapp's completion into the desktop snapshot journal:
      // the SAME deterministic fact keys the session lane minted (§7.2
      // convergence — the flip gate's Core-fact equality holds only because
      // the two lanes derive identical keys). The day sits BELOW the feeder
      // cursor frontier (fixture days from S14/S15 are in the fake future),
      // so the feeder itself never re-drains it.
      const mirrorPath = path.join(STORE_DIR, 'app_local', 'snapshots', `${webFactDay}.json`)
      const resolvedNaive = DateTime.fromISO(
        (await mgQuery(operatorJwt, { op: 'query', target_type: 'fact', filters: { 'metadata.source': 'tada' }, count: 100 })).results.find(
          (f) => f.uuid === webEventSoil,
        ).metadata.resolved_at,
      )
        .setZone('Asia/Singapore')
        .toISO({ suppressMilliseconds: true })
        .slice(0, 16)
      const mirrorEntry = {
        uid: webTaskUid,
        kind: 'task',
        title: 'Session-lane E2E task (edited)',
        start: `${webFactDay}T00:00`,
        outcome: 'done',
        at: resolvedNaive,
        tags: [],
      }
      // The webapp completion happened on the REAL calendar day, which can be
      // one of S14/S15's cursor-derived fixture days (both derive from the
      // same clock) — MERGE into the existing journal day when so (one journal
      // day holds every completion of that day from both lanes; the expected
      // fact set then equals Core exactly because both lanes minted with the
      // same deterministic keys).
      const mirrorSnap = fs.existsSync(mirrorPath)
        ? JSON.parse(await fsp.readFile(mirrorPath, 'utf8'))
        : { date: webFactDay, timeZone: 'Asia/Singapore', entries: [] }
      assert.equal(mirrorSnap.date, webFactDay, `mirror day file date: ${JSON.stringify(mirrorSnap)}`)
      if (!mirrorSnap.entries.some((e) => e.uid === webTaskUid)) mirrorSnap.entries.push(mirrorEntry)
      await fsp.writeFile(mirrorPath, JSON.stringify(mirrorSnap, null, 2) + '\n')

      // 18c. PENDING state: a fresh entity not yet in remap → --verify FAILS
      // with the pending>0 evidence (the other halves already green).
      const addPending = await page.evaluate(() =>
        window.memogardenAppkit.app.invoke('tada.cmd', {
          op: 'add',
          args: { title: 'Flip-gate pending task' },
          opId: 'e2e-op-flip-pending-1',
        }),
      )
      assert.equal(addPending.ok, true, `pending seed failed: ${JSON.stringify(addPending)}`)
      const pendingUid = addPending.result.item.uid
      const gate1 = await verifyFlipGate(flipOpts)
      console.log(`${renderEvidence(gate1)}\n`)
      assert.equal(gate1.ok, false, 'the gate must FAIL while an entity is pending')
      assert.equal(gate1.evidence.checks.pending.ok, false, 'the failing half must be pending')
      assert.ok(gate1.evidence.checks.pending.count >= 1, `pending>0 evidence: ${JSON.stringify(gate1.evidence.checks.pending)}`)

      // 18d. Complete the drain (the live desktop app) → gate PASSES with the
      // full evidence: pending==0, deferred==0, frontier past the final day,
      // Core fact set == the expected deterministic set.
      const drainGate = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(drainGate.ok, true, `gate drain failed: ${JSON.stringify(drainGate)}`)
      const remapGate = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      assert.match(remapGate[pendingUid] ?? '', /^core_/, 'pending entity must be remapped after the drain')
      const gate2 = await verifyFlipGate(flipOpts)
      console.log(`${renderEvidence(gate2)}\n`)
      assert.equal(gate2.ok, true, `the gate must PASS on the fully drained store: ${JSON.stringify(gate2.evidence?.checks)}`)
      assert.equal(gate2.evidence.checks.pending.count, 0)
      assert.equal(gate2.evidence.checks.deferred.count, 0)
      assert.equal(gate2.evidence.checks.coreFacts.missing, 0)
      assert.equal(gate2.evidence.checks.coreFacts.extra, 0)

      // 18e. Refusal triad on a MINIMAL fixture store: an UNACKED drain batch
      // in drain_log.ndjson refuses the gate (drain plausibly in flight).
      // The refusal fires BEFORE the gate math (pending is never evaluated —
      // count stays null), which is itself the pinned ordering.
      const fixtureRoot = path.join(SCRATCH, 'flip-fixture-store')
      const fixtureUid = '00000000-0000-4000-8000-00000000f1a0'
      await fsp.mkdir(path.join(fixtureRoot, 'entities', 'Task'), { recursive: true })
      await fsp.mkdir(path.join(fixtureRoot, 'app_local'), { recursive: true })
      await fsp.writeFile(path.join(fixtureRoot, 'store.json'), JSON.stringify({ app_slug: 'tada', schema_version: 2 }, null, 2) + '\n')
      await fsp.writeFile(path.join(fixtureRoot, 'remap.json'), JSON.stringify({ [fixtureUid]: 'core_fixtureuuid0000000000000000000000000000' }, null, 2) + '\n')
      await fsp.writeFile(path.join(fixtureRoot, 'entities', 'Task', `${fixtureUid}.json`), '{}\n')
      await fsp.writeFile(
        path.join(fixtureRoot, 'drain_log.ndjson'),
        JSON.stringify({ state: 'sent', batch_id: 'fixture-batch-1', records: [] }) + '\n',
      )
      const gateFixture = await verifyFlipGate({ ...flipOpts, storeRoot: fixtureRoot })
      assert.equal(gateFixture.ok, false, 'the gate must refuse an unacked drain batch')
      assert.match(gateFixture.error ?? '', /unacked drain batch/i, `refusal reason: ${gateFixture.error}`)
      assert.equal(gateFixture.evidence.checks.pending.count, null, 'the refusal must precede the gate math')

      // 18f. THE FLIP (scratch fixture store ONLY): executeFlip re-verifies
      // inside the call, then writes app_local/flip.json.
      const flipped = await executeFlip(flipOpts)
      assert.equal(flipped.ok, true, `executeFlip refused: ${JSON.stringify(flipped.verified?.error ?? flipped.verified?.evidence?.checks)}`)
      const flipState = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'app_local', 'flip.json'), 'utf8'))
      assert.ok(flipState.flipped_at, 'flip.json must carry flipped_at')
      assert.match(String(flipState.tool_version ?? ''), /^flip-tada\//, 'flip.json must carry the tool version')
      assert.equal(flipState.gate.pending, 0)
      assert.equal(flipState.gate.deferred, 0)

      // 18g. One-way: a second gate run against the flipped store REFUSES.
      const gate3 = await verifyFlipGate(flipOpts)
      assert.equal(gate3.ok, false, 'the gate must refuse an already-flipped store')
      assert.match(gate3.error ?? '', /ONE-WAY|already exists/i, `refusal reason: ${gate3.error}`)

      // 18h. Core-side reset through the harness SESSION lane (C2's
      // amend-by-global-uuid): the desktop's local copy now DIVERGES from
      // Core — the post-flip cache-refresh re-pull at boot must converge it.
      const remapPre = JSON.parse(await fsp.readFile(path.join(STORE_DIR, 'remap.json'), 'utf8'))
      const offlineGlobal = remapPre[offlineTaskUid]
      assert.match(offlineGlobal ?? '', /^core_/, 'offlineTaskUid must carry its drain mapping')
      assert.equal(
        (await mgQuery(operatorJwt, { op: 'get', target: offlineGlobal })).data?.title,
        'Edited online in Core',
        'pre-reset Core title (S8 value)',
      )
      const bffSession = await loginBffSession('e2e_admin', 'E2e-Strong-Pass-2026!')
      const reset = await sessionDrain(bffSession, {
        app_id: 'tada',
        batch_id: `e2e-flip-reset-${Date.now()}`,
        records: [
          { internal_uuid: offlineGlobal, type: 'Task', op: 'amend', payload: { title: 'Core-side edit pre-boot' } },
        ],
      })
      assert.equal(reset.results?.[0]?.status, 'mapped', `global-uuid amend reset: ${JSON.stringify(reset.results)}`)
      assert.equal(
        (await mgQuery(operatorJwt, { op: 'get', target: offlineGlobal })).data?.title,
        'Core-side edit pre-boot',
      )

      // 18i. Close the pre-flip app cleanly, then boot POST-FLIP: the banner
      // rides the main-process log; the cache-refresh re-pull runs at launch
      // and adopts the Core-side title into the §6 copy.
      {
        const exitPromise = new Promise((resolve) => electronApp.process().once('exit', resolve))
        try {
          await page.evaluate(() => window.memogardenAppkit.app.invoke('tada.window.close'))
        } catch {
          /* the window is destroyed synchronously */
        }
        await exitPromise
        electronApp = null
      }
      {
        const relaunched = await launchElectronAndAttach(audit)
        electronApp = relaunched.app
        page = relaunched.page
      }
      // The POST-FLIP MODE banner rides boot-time stdout, which Playwright's
      // launch can flush before its harness resolves — NOT reliably
      // observable from here (best-effort log only). The behavioral proof of
      // post-flip mode is the cache-refresh re-pull below: the Core-side
      // reset title can ONLY reach the local copy through the post-flip
      // launch re-pull.
      if (audit.mainStderr.join('').includes('POST-FLIP MODE')) {
        console.log('[info] POST-FLIP MODE banner captured in the main log')
      }
      const entityPathFlip = path.join(STORE_DIR, 'entities', 'Task', `${offlineTaskUid}.json`)
      await pollUntil(
        'cache-refresh re-pull to adopt the Core-side title at boot',
        async () => JSON.parse(await fsp.readFile(entityPathFlip, 'utf8')),
        (j) => j.payload?.title === 'Core-side edit pre-boot',
      )

      // 18j. POST-FLIP edit: optimistic local apply + queued redrain amend;
      // Core is NOT touched until the next drain.
      const editFlip = await page.evaluate(
        (uid) => window.memogardenAppkit.app.invoke('tada.cmd', { op: 'edit', args: { ref: uid, title: 'Post-flip local edit' } }),
        offlineTaskUid,
      )
      assert.equal(editFlip.ok, true, `post-flip edit failed: ${JSON.stringify(editFlip)}`)
      assert.equal(
        JSON.parse(await fsp.readFile(entityPathFlip, 'utf8')).payload?.title,
        'Post-flip local edit',
        'the post-flip edit must apply optimistically to the local copy',
      )
      const queuePath = path.join(STORE_DIR, 'app_local', 'redrain-amends.json')
      const queued = JSON.parse(await fsp.readFile(queuePath, 'utf8'))
      assert.equal(queued.length, 1, `redrain queue must hold the amend: ${JSON.stringify(queued)}`)
      assert.equal(queued[0].internal_uuid, offlineTaskUid)
      assert.equal(
        (await mgQuery(operatorJwt, { op: 'get', target: offlineGlobal })).data?.title,
        'Core-side edit pre-boot',
        'Core must be untouched by the optimistic edit',
      )

      // 18k. drainNow redrains the queued amend through the app-key lane →
      // Core shows the amended field, freshly lane-stamped.
      const redrain = await page.evaluate(() => window.memogardenAppkit.appkit.drainNow())
      assert.equal(redrain.ok, true, `redrain failed: ${JSON.stringify(redrain)}`)
      const amendedCore = await mgQuery(operatorJwt, { op: 'get', target: offlineGlobal })
      assert.equal(amendedCore.data?.title, 'Post-flip local edit', `redrain must amend Core: ${JSON.stringify(amendedCore.data)}`)
      assert.equal(amendedCore.data?.drain?.lane, 'app_key', `the redrain rides the app-key lane: ${JSON.stringify(amendedCore.data?.drain)}`)

      // 18l. Clean close (S12 discipline) — the platform stays up for S19.
      {
        const exitPromise = new Promise((resolve) => electronApp.process().once('exit', resolve))
        try {
          await page.evaluate(() => window.memogardenAppkit.app.invoke('tada.window.close'))
        } catch {
          /* destroyed synchronously */
        }
        await exitPromise
        electronApp = null
      }
      pass(
        'S18',
        `flip gate: FAIL on pending>0 → drain → PASS (pending 0, deferred 0, Core fact set == expected 9/9, webapp mirror converged) → refusal triad (unacked fixture / one-way second run) → flip.json written → POST-FLIP boot (cache-refresh re-pull adopted the Core-side reset) → optimistic edit + queued amend → redrain amended Core on the app-key lane`,
      )
    }

    // -----------------------------------------------------------------------
    // S19 — viewer-before-flip regression (slice 5.1c C5; §7.2 absent flag)
    // -----------------------------------------------------------------------
    {
      // 19a. Strip the config line + restart; /-/health must OMIT the apps
      // key entirely (the pre-C4 payload, byte-identical).
      gunicornRef = await restartPlatformWithConfig(gunicornRef, CONFIG_BASE)
      const healthJson = await (await fetch(`${PLATFORM_URL}/-/health`)).json()
      assert.equal('apps' in healthJson, false, `un-flipped health must omit apps: ${JSON.stringify(healthJson)}`)

      // 19b. Fresh-profile Chromium story on the SAME package: viewer-only
      // posture, and the /mg write attempt path ABSENT (zero drain POSTs).
      const { chromium } = await import(PLAYWRIGHT_MJS)
      const context = await chromium.launchPersistentContext(path.join(SCRATCH, 'chrome-profile-viewer'), {
        executablePath: CHROME_BIN,
        headless: true,
        args: ['--no-first-run', '--no-default-browser-check'],
      })
      const bpage = context.pages()[0] ?? (await context.newPage())
      const browserPageErrors = []
      bpage.on('pageerror', (e) => browserPageErrors.push(String(e)))
      let viewerDrainPosts = 0
      bpage.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith('/mg/drain')) viewerDrainPosts += 1
      })
      try {
        await bpage.goto(`${PLATFORM_LOCAL}/apps/tada/`, { waitUntil: 'load', timeout: 30_000 })
        await bpage.waitForSelector('.pick-banner.auth-banner', { timeout: 30_000 })
        await fillCompanionLogin(bpage, 'e2e_admin', 'E2e-Strong-Pass-2026!')
        await clickSelector(bpage, '.login-panel button[type="submit"]')
        await bpage.waitForSelector('.pick-banner.auth-banner', { state: 'detached', timeout: 30_000 })

        // The 5.1b viewer timeline renders the drained entities…
        await bpage.waitForFunction(() => document.body.innerText.includes('Migrated floating task'), undefined, {
          timeout: 60_000,
        })
        // …with NO capture surfaces (the day-add buttons are lane-gated).
        await sleep(1_000)
        assert.equal(await countCaptureSurfaces(bpage), 0, 'capture surfaces must be hidden without the advertised flag')

        // The detail card's mutations are INERT in viewer mode (C4): the done
        // check answers with the read-only toast, the item stays open, and
        // nothing reaches the wire.
        await bpage.evaluate(() => {
          const el = [...document.querySelectorAll('.ui-card-title')].find((n) => n.textContent.trim() === 'Migrated floating task')
          if (!el) throw new Error('no viewer card to open')
          el.click()
        })
        await bpage.waitForSelector('[aria-label="item detail"]', { timeout: 20_000 })
        await clickSelector(bpage, '[aria-label="item detail"] [aria-label="mark done"]')
        await bpage.waitForFunction(() => document.body.innerText.includes('read-only viewer'), undefined, { timeout: 10_000 })
        assert.equal(
          await bpage.evaluate(() => Boolean(document.querySelector('[aria-label="item detail"] [aria-label="close"]'))),
          true,
          'detail card stays open after the inert done attempt',
        )

        // Comeback triggers (focus → pull) run the VIEWER pull: still zero
        // drain POSTs across every interaction in this story.
        await bpage.evaluate(() => window.dispatchEvent(new Event('focus')))
        await sleep(1_500)
        await bpage.waitForFunction(() => document.body.innerText.includes('Migrated floating task'), undefined, { timeout: 30_000 })
        assert.equal(viewerDrainPosts, 0, `the write attempt path must be absent: ${viewerDrainPosts} drain POSTs fired`)
      } finally {
        await context.close().catch(() => {})
      }
      assert.deepEqual(browserPageErrors, [], `viewer pageerrors: ${browserPageErrors.join('; ')}`)
      pass('S19', `viewer-before-flip: health omits apps → viewer-only posture (no capture surfaces, inert detail mutations via the read-only toast) → 0 POST /mg/drain across login, render, detail done-attempt, focus`)
    }

    console.log(`\nALL 19 STEPS PASSED in ${elapsed()}`)
  } finally {
    if (electronApp) {
      try {
        await electronApp.close()
      } catch {
        /* ignore */
      }
    }
    await stopGunicorn(gunicornRef)
    if (!KEEP_SCRATCH && SCRATCH.startsWith(CACHE_ROOT + path.sep)) {
      await fsp.rm(SCRATCH, { recursive: true, force: true })
    }
  }
}

main().catch((err) => {
  console.error('\n[FAIL]', err)
  process.exit(1)
})
