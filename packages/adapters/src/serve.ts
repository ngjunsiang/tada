import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CommandError,
  defaultZone,
  dispatch,
  nowNaive,
  rolloverSweep,
  type Command as TadaCommand,
  type Ctx,
  type SyncPullArgs,
} from '@tada/core'
import { AppliedOpsLog } from './applied-ops.js'
import { FileStore } from './file-store.js'
import { DrainTrigger } from './trigger.js'
import { CachedStore } from './cached-store.js'
import {
  ensureVapid,
  heartbeat,
  listSubscriptions,
  staleTrayTags,
  subscribe,
  sweepReminders,
  unsubscribe,
} from './notify.js'
import { VERSION } from './version.js'

/** Default port for `tada serve`; the CLI's single-writer probe uses it too. */
export const DEFAULT_PORT = 7427

/** Reminder sweep cadence (PRD §6.1): minute-granularity starts, well under it. */
const SWEEP_INTERVAL_MS = 20_000

/** SSE live-sync keepalive (§10.68): a comment ping per open stream — well
 *  under Cloudflare's ~100s idle timeout, so tunnel streams never stall. */
const SSE_HEARTBEAT_MS = 30_000

const MAX_BODY_BYTES = 1_000_000

/**
 * Manual-sync trigger ceiling: scripts/sync-ticktick.mjs is a chain of
 * `ticktick` CLI round-trips; well over a minute means something is wedged.
 */
const SYNC_TIMEOUT_MS = 120_000

/** The script's final `sync pushed:N …` summary line, parsed into counts. */
export interface SyncCounts {
  pushed: number
  completedNew: number
  completedTransition: number
  deduped: number
  added: number
  updated: number
  removed: number
}

/** The dispatcher's switch is exhaustive over Command, but the wire is not —
 *  reject unknown ops at the bridge with a 400 instead of dispatching undefined. */
const KNOWN_OPS = new Set([
  'add', 'list', 'show', 'done', 'cancel', 'edit', 'schedule', 'unschedule', 'defer', 'focus', 'notify', 'tag', 'link', 'review', 'search', 'chains', 'tags', 'followon', 'inventory', 'sync.pull',
])

// Ops that mutate memogarden-mirrored state (items + templates) — a
// successful one schedules the drain trigger. Queries are excluded (the
// rollover sweep's incidental float-mutations ride the next real mutation
// or the hourly heartbeat).
const MUTATING_OPS = new Set([
  'add', 'done', 'cancel', 'edit', 'schedule', 'unschedule', 'defer', 'focus', 'notify', 'tag', 'link', 'followon',
])

// Phase-2 drain trigger (RFC-013 register D-2): memogarden's tada provider
// pokes THIS server for its drain; after a mutating command we poke BACK
// for a near-instant drain instead of waiting for the hourly heartbeat.
// Best-effort: failures are logged, the heartbeat remains the guarantee.
const DEFAULT_DRAIN_URL = 'http://127.0.0.1:8600'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}

export interface ServeHandle {
  port: number
  close(): Promise<void>
}

export interface ServeOptions {
  port?: number
  /** Built web bundle; defaults to the sibling @tada/web dist. */
  webDist?: string
  /** scripts/sync-ticktick.mjs for POST /sync/ticktick; defaults to the repo checkout three levels up from this file. */
  syncScript?: string
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(data)
}

function statusForError(e: unknown): number {
  if (e instanceof CommandError) {
    if (e.code === 'not_found') return 404
    if (e.code === 'conflict') return 409
    return 400
  }
  return 500
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new CommandError('request body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Log tail sent back to the client — enough to diagnose, not enough to flood. */
const SYNC_LOG_TAIL = 16_000

function parseSyncCounts(stdout: string): SyncCounts | null {
  const line = stdout.split('\n').find((l) => l.startsWith('sync '))
  if (!line) return null
  const raw: Record<string, number> = {}
  for (const m of line.matchAll(/(\w+):(\d+)/g)) raw[m[1]] = Number(m[2])
  const pick = (k: string) => raw[k] ?? 0
  return {
    pushed: pick('pushed'),
    completedNew: pick('completedNew'),
    completedTransition: pick('completedTransition'),
    deduped: pick('deduped'),
    added: pick('added'),
    updated: pick('updated'),
    removed: pick('removed'),
  }
}

/**
 * Spawn the sync script and answer the request with its outcome. The script
 * refreshes this server's read cache itself via POST /reload at the end —
 * TADA_SERVER_URL is pinned to the bound port so that works on any port.
 *
 * Each run journals one line — the manual lane's only trace of when a pull
 * landed; until 2026-11-07 forensics could pin it only via the template's
 * updatedAt.
 */
async function runTickTickSync(res: ServerResponse, script: string, serverPort: number, drainTrigger: DrainTrigger): Promise<void> {
  const t0 = Date.now()
  const child = spawn(process.execPath, [script], {
    cwd: path.dirname(script),
    env: { ...process.env, TADA_SERVER_URL: `http://127.0.0.1:${serverPort}` },
    signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (c: Buffer) => { out += c })
  child.stderr.on('data', (c: Buffer) => { err += c })
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    if (code !== 0) {
      const name = err.trim() || `exit code ${code}`
      console.error(`ticktick-sync 500 ${Date.now() - t0}ms — sync failed: ${name}`)
      return json(res, 500, { ok: false, error: `sync failed: ${name}`, log: `${out}${err}`.slice(-SYNC_LOG_TAIL) })
    }
    const counts = parseSyncCounts(out)
    const changed = counts
      ? Object.entries(counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(' ') || '(no changes)'
      : '(no summary line)'
    console.log(`ticktick-sync 200 ${Date.now() - t0}ms ${changed}`)
    const warnings = out
      .split('\n')
      .filter((l) => l.startsWith('warning: '))
      .map((l) => l.slice('warning: '.length).trim())
    // A pull mutates mirrored state (completions, dedupes, new items) —
    // schedule the drain so memogarden sees TickTick-side changes without
    // waiting for the hourly heartbeat.
    drainTrigger.schedule()
    return json(res, 200, {
      ok: true,
      counts,
      warnings,
      log: out.trim().slice(-SYNC_LOG_TAIL),
    })
  } catch (e) {
    const timedOut = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError'
    const message = timedOut ? `sync timed out after ${SYNC_TIMEOUT_MS / 1000}s and was killed` : (e as Error).message
    console.error(`ticktick-sync 500 ${Date.now() - t0}ms — ${message}`)
    return json(res, 500, { ok: false, error: message })
  }
}

/**
 * tada serve (PRD §9.3) — a dumb bridge: static hosting for the built web
 * bundle plus the generic command endpoint over the dispatcher. No state, no
 * logic; the server process is the single writer while it runs.
 */
export async function startServe(opts: ServeOptions = {}): Promise<ServeHandle> {
  const fileStore = await FileStore.open()
  const store = CachedStore.over(fileStore)
  const appliedOps = await AppliedOpsLog.open(fileStore.root)
  // Ensured before listen so /push/vapid can never race its own key file.
  const vapid = await ensureVapid(fileStore.root)
  const webDist =
    opts.webDist ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')
  const syncScript =
    opts.syncScript ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'sync-ticktick.mjs')

  const drainTrigger = new DrainTrigger(
    process.env.MEMOGARDEN_URL ?? DEFAULT_DRAIN_URL,
    process.env.MEMOGARDEN_TRIGGER_KEY,
    30_000,
    process.env.MEMOGARDEN_APP_ID, // undefined → trigger's "tada" default
    (line) => console.log(line),
  )

  // --- SSE live-sync (§10.68): connected pages hear every store write ---
  // The stream carries revision lines, not payloads — the page answers a bump
  // with its own invalidate+refetch, so there is nothing to replay and no auth
  // beyond Access's cookie (same as every route here). A 30s comment ping
  // keeps the Cloudflare tunnel from idling the stream out (~100s limit).
  const sseClients = new Set<ServerResponse>()
  let lastBroadcastRev = -1
  const broadcastRev = () => {
    lastBroadcastRev = store.writes
    for (const client of sseClients) {
      try {
        client.write(`data: ${lastBroadcastRev}\n\n`)
      } catch {
        sseClients.delete(client)
      }
    }
  }
  // Compare-then-broadcast after each request — reads never bump the counter,
  // so only request paths that actually wrote produce an event.
  const maybeBroadcast = () => {
    if (store.writes !== lastBroadcastRev) broadcastRev()
  }
  const sseHeartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n')
      } catch {
        sseClients.delete(client)
      }
    }
  }, SSE_HEARTBEAT_MS)
  sseHeartbeat.unref()

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, { ok: true, tada: true, version: VERSION, root: fileStore.root, zone: defaultZone() })
      }

      // SSE live-sync stream (§10.68): one line per store-write wave. The
      // current revision rides the initial bytes so a fresh subscriber is
      // anchored immediately; the request-close handler drops the client.
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write('retry: 3000\n\n')
        res.write(`data: ${store.writes}\n\n`)
        sseClients.add(res)
        res.on('close', () => sseClients.delete(res))
        return
      }

      // Out-of-band store changes (e.g. scripts/sync-ticktick.mjs) drop the
      // read cache so the next dispatch sees fresh files. Local-only bind.
      if (req.method === 'POST' && url.pathname === '/reload') {
        store.invalidateAll()
        maybeBroadcast()
        return json(res, 200, { ok: true, reloaded: true })
      }

      // Manual TickTick sync: serve only triggers the same script the daily
      // run uses — one sync implementation. One at a time; the script ends by
      // POSTing /reload here (TADA_SERVER_URL is pinned to the bound port).
      if (req.method === 'POST' && url.pathname === '/sync/ticktick') {
        if (syncRunning) {
          return json(res, 409, { ok: false, error: 'a ticktick sync is already running', code: 'conflict' })
        }
        const stat = await fs.stat(syncScript).catch(() => null)
        if (!stat?.isFile()) {
          return json(res, 503, {
            ok: false,
            error: `sync script not found at ${syncScript} — pass ServeOptions.syncScript`,
            code: 'unavailable',
          })
        }
        syncRunning = true
        const bound = (server.address() as { port: number }).port
        runTickTickSync(res, syncScript, bound, drainTrigger)
          .catch(() => json(res, 500, { ok: false, error: 'sync runner crashed', code: 'internal' }))
          .finally(() => {
            syncRunning = false
          })
        return
      }

      // --- push notification device routes (PRD §9.3) ---
      // Device state lives server-side under <root>/notify/ — deliberately not
      // dispatcher commands, which are about items, not browsers.
      if (req.method === 'GET' && url.pathname === '/push/vapid') {
        return json(res, 200, { ok: true, publicKey: vapid.publicKey })
      }

      if (req.method === 'POST' && url.pathname === '/push/subscribe') {
        try {
          const body = JSON.parse(await readBody(req))
          await subscribe(fileStore.root, body)
          return json(res, 200, { ok: true, subscribed: true })
        } catch (e) {
          return json(res, 400, { ok: false, error: (e as Error).message, code: 'validation' })
        }
      }

      if (req.method === 'POST' && url.pathname === '/push/unsubscribe') {
        try {
          const body = JSON.parse(await readBody(req))
          const removed = await unsubscribe(fileStore.root, String(body?.endpoint ?? ''))
          return json(res, 200, { ok: true, removed })
        } catch (e) {
          return json(res, 400, { ok: false, error: (e as Error).message, code: 'validation' })
        }
      }

      if (req.method === 'POST' && url.pathname === '/push/heartbeat') {
        try {
          const body = JSON.parse(await readBody(req))
          const { known } = await heartbeat(fileStore.root, String(body?.endpoint ?? ''))
          return json(res, 200, { ok: true, known })
        } catch (e) {
          return json(res, 400, { ok: false, error: (e as Error).message, code: 'validation' })
        }
      }

      // Foreground tray reconciliation (§10.50): the page enumerates its
      // toasts and asks which tags no longer name a live reminder — the
      // fallback when retract pushes never land (battery-managed devices).
      // Read-only, answer-only; the sweep owns every state write. The one
      // journal line per call (§10.51) is the lane's only trace — the 11
      // silent push retries of 2026-11-02 were invisible here — and since
      // the ask went unconditional, the client's diag (registration,
      // enumeration size, enumeration error) rides the same line.
      if (req.method === 'POST' && url.pathname === '/notify/stale') {
        try {
          const body = JSON.parse(await readBody(req))
          const stale = await staleTrayTags(fileStore.root, store, nowNaive(defaultZone()), body?.tags)
          const asked = Array.isArray(body?.tags) ? body.tags.length : 0
          const d = body?.diag as { reg?: unknown; notes?: unknown; error?: unknown } | undefined
          const diag = d
            ? ` (reg=${d.reg ? 'y' : 'n'} notes=${typeof d.notes === 'number' ? d.notes : '?'}${
                typeof d.error === 'string' && d.error ? ` — ${d.error}` : ''
              })`
            : ''
          console.log(`notify/stale ${asked} tags → ${stale.length} stale${diag}`)
          return json(res, 200, { ok: true, stale })
        } catch (e) {
          return json(res, 400, { ok: false, error: (e as Error).message, code: 'validation' })
        }
      }

      if (req.method === 'POST' && url.pathname === '/cmd') {
        let rawOp: string
        let rawArgs: Record<string, unknown>
        let opId: string | undefined
        try {
          const parsed = JSON.parse(await readBody(req)) as { op?: unknown; args?: unknown; opId?: unknown } | null
          if (typeof parsed !== 'object' || parsed === null || typeof parsed.op !== 'string') {
            throw new CommandError('body must be {"op": "...", "args": {...}}')
          }
          if (!KNOWN_OPS.has(parsed.op)) {
            throw new CommandError(`unknown op "${parsed.op}"`)
          }
          if (parsed.opId !== undefined) {
            if (typeof parsed.opId !== 'string' || parsed.opId.trim().length === 0 || parsed.opId.length > 128) {
              throw new CommandError('opId must be a non-empty string (max 128 chars)')
            }
            opId = parsed.opId
          }
          rawOp = parsed.op
          rawArgs = (parsed.args && typeof parsed.args === 'object' ? parsed.args : {}) as Record<string, unknown>
        } catch (e) {
          if (e instanceof CommandError) return json(res, 400, { ok: false, error: e.message, code: e.code })
          return json(res, 400, { ok: false, error: `invalid JSON body: ${(e as Error).message}`, code: 'validation' })
        }
        const zone = defaultZone()
        const ctx: Ctx = { zone, now: nowNaive(zone) }
        // One line per command — the journal is the only telemetry this has,
        // and "op status duration" is what diagnoses lag reports later.
        const t0 = Date.now()
        try {
          if (rawOp === 'sync.pull') {
            await rolloverSweep(store, ctx)
            maybeBroadcast()
            const result = await store.pullSync(rawArgs as SyncPullArgs, zone)
            console.log(
              `cmd sync.pull 200 ${Date.now() - t0}ms full=${result.full} items=${result.items.length} series=${result.series.length} snaps=${result.snapshots.length} hasMore=${result.hasMore}`,
            )
            return json(res, 200, { ok: true, result })
          }
          const cmd = { op: rawOp, args: rawArgs } as TadaCommand
          if (opId !== undefined && MUTATING_OPS.has(rawOp)) {
            const { result, replayed } = await appliedOps.run(opId, () => dispatch(store, cmd, ctx))
            console.log(`cmd ${rawOp} 200 ${Date.now() - t0}ms${replayed ? ' (idempotent-replay)' : ''}`)
            if (!replayed) {
              drainTrigger.schedule()
              maybeBroadcast()
            }
            return json(res, 200, { ok: true, result })
          }
          const result = await dispatch(store, cmd, ctx)
          console.log(`cmd ${rawOp} 200 ${Date.now() - t0}ms`)
          if (MUTATING_OPS.has(rawOp)) drainTrigger.schedule()
          maybeBroadcast()
          return json(res, 200, { ok: true, result })
        } catch (e) {
          const status = statusForError(e)
          console.error(`cmd ${rawOp} ${status} ${Date.now() - t0}ms — ${(e as Error).message}`)
          if (status === 500) console.error(e)
          return json(res, status, { ok: false, error: (e as Error).message, code: e instanceof CommandError ? e.code : 'internal' })
        }
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        return await serveStatic(res, webDist, url.pathname)
      }

      res.writeHead(405, { allow: 'GET, HEAD, POST' })
      res.end()
    } catch (e) {
      json(res, 500, { ok: false, error: (e as Error).message, code: 'internal' })
    }
  })

  const port = opts.port ?? DEFAULT_PORT
  // Set false by the /sync/ticktick runner in .finally() — a crashed child
  // must not brick the endpoint for the lifetime of the process.
  let syncRunning = false
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })

  // Reminder sweep: fire Web Pushes for starts reached since the last pass,
  // retract delivered ones whose item finished since. The timer is unref'd and
  // overlap-guarded; sweep errors are logged, never fatal.
  let sweeping = false
  const sweepTimer = setInterval(() => {
    if (sweeping) return
    sweeping = true
    sweepReminders(store, { root: fileStore.root, now: nowNaive(defaultZone()) })
      .then((r) => {
        if (r.fired || r.retracted || r.droppedSubscriptions || r.expired || r.errors.length) {
          console.error(
            `notify: fired=${r.fired} retracted=${r.retracted} dropped=${r.droppedSubscriptions} expired=${r.expired}`,
            r.errors,
          )
        }
      })
      .catch((e) => console.error('notify sweep failed:', (e as Error).message))
      .finally(() => {
        sweeping = false
      })
  }, SWEEP_INTERVAL_MS)
  sweepTimer.unref()

  return {
    port: (server.address() as { port: number }).port,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

async function serveStatic(res: ServerResponse, webDist: string, pathname: string): Promise<void> {
  let webDistStat
  try {
    webDistStat = await fs.stat(webDist)
  } catch {
    return json(res, 503, {
      ok: false,
      error: `web bundle not found at ${webDist} — build it with: npm run build -w @tada/web`,
    })
  }
  if (!webDistStat.isDirectory()) {
    return json(res, 503, { ok: false, error: `web bundle path is not a directory: ${webDist}` })
  }

  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '')
  let file = path.resolve(webDist, rel)
  if (!file.startsWith(webDist + path.sep) && file !== webDist) {
    return json(res, 403, { ok: false, error: 'forbidden' })
  }

  let stat = await fs.stat(file).catch(() => null)
  if (!stat || (stat.isDirectory() && !(stat = await fs.stat(path.join(file, 'index.html')).catch(() => null)))) {
    // SPA fallback for navigation-shaped paths only; a missing asset stays a 404.
    const hasExtension = path.extname(rel) !== ''
    if (hasExtension) return json(res, 404, { ok: false, error: `no such file: ${pathname}` })
    file = path.join(webDist, 'index.html')
    stat = await fs.stat(file).catch(() => null)
    if (!stat) return json(res, 404, { ok: false, error: `no such file: ${pathname}` })
  }
  const data = await fs.readFile(file)
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  })
  res.end(data)
}
