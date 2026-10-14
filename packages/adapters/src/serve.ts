import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CommandError,
  defaultZone,
  dispatch,
  nowNaive,
  type Command as TadaCommand,
  type Ctx,
} from '@tada/core'
import { FileStore } from './file-store.js'
import { CachedStore } from './cached-store.js'
import {
  ensureVapid,
  listSubscriptions,
  subscribe,
  sweepReminders,
  unsubscribe,
} from './notify.js'
import { VERSION } from './version.js'

/** Default port for `tada serve`; the CLI's single-writer probe uses it too. */
export const DEFAULT_PORT = 7427

/** Reminder sweep cadence (PRD §6.1): minute-granularity starts, well under it. */
const SWEEP_INTERVAL_MS = 20_000

const MAX_BODY_BYTES = 1_000_000

/** The dispatcher's switch is exhaustive over Command, but the wire is not —
 *  reject unknown ops at the bridge with a 400 instead of dispatching undefined. */
const KNOWN_OPS = new Set([
  'add', 'list', 'show', 'done', 'cancel', 'schedule', 'unschedule', 'defer', 'focus', 'notify', 'tag', 'link', 'review', 'search',
])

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

/**
 * tada serve (PRD §9.3) — a dumb bridge: static hosting for the built web
 * bundle plus the generic command endpoint over the dispatcher. No state, no
 * logic; the server process is the single writer while it runs.
 */
export async function startServe(opts: ServeOptions = {}): Promise<ServeHandle> {
  const fileStore = await FileStore.open()
  const store = CachedStore.over(fileStore)
  // Ensured before listen so /push/vapid can never race its own key file.
  const vapid = await ensureVapid(fileStore.root)
  const webDist =
    opts.webDist ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, { ok: true, tada: true, version: VERSION, root: fileStore.root, zone: defaultZone() })
      }

      // Out-of-band store changes (e.g. scripts/sync-ticktick.mjs) drop the
      // read cache so the next dispatch sees fresh files. Local-only bind.
      if (req.method === 'POST' && url.pathname === '/reload') {
        store.invalidateAll()
        return json(res, 200, { ok: true, reloaded: true })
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

      if (req.method === 'POST' && url.pathname === '/cmd') {
        let cmd: TadaCommand
        try {
          const parsed = JSON.parse(await readBody(req))
          if (typeof parsed !== 'object' || parsed === null || typeof (parsed as TadaCommand).op !== 'string') {
            throw new CommandError('body must be {"op": "...", "args": {...}}')
          }
          if (!KNOWN_OPS.has((parsed as TadaCommand).op)) {
            throw new CommandError(`unknown op "${(parsed as TadaCommand).op}"`)
          }
          cmd = parsed
        } catch (e) {
          if (e instanceof CommandError) return json(res, 400, { ok: false, error: e.message, code: e.code })
          return json(res, 400, { ok: false, error: `invalid JSON body: ${(e as Error).message}`, code: 'validation' })
        }
        const zone = defaultZone()
        const ctx: Ctx = { zone, now: nowNaive(zone) }
        try {
          const result = await dispatch(store, cmd, ctx)
          return json(res, 200, { ok: true, result })
        } catch (e) {
          const status = statusForError(e)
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })

  // Reminder sweep: fire Web Pushes for starts reached since the last pass.
  // The timer is unref'd and overlap-guarded; sweep errors are logged, never fatal.
  let sweeping = false
  const sweepTimer = setInterval(() => {
    if (sweeping) return
    sweeping = true
    sweepReminders(store, { root: fileStore.root, now: nowNaive(defaultZone()) })
      .then((r) => {
        if (r.fired || r.droppedSubscriptions || r.errors.length) {
          console.error(`notify: fired=${r.fired} dropped=${r.droppedSubscriptions}`, r.errors)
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
