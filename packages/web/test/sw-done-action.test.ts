import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { outboxAll, outboxClear } from '../src/lib/offline-db.js'

/** Source-level stand-ins for the reminder Done action (PRD §6.5) + the v13
 *  offline-first SW invariants, backed by BEHAVIORAL tests that evaluate the
 *  real sw.js in a sandbox (fake-indexeddb for the shared outbox, stubbed
 *  fetch/caches) — the M4 cache-poisoning guard and the M6 done-confirmation
 *  contract are exercised as code, not prose. What the sandbox can't prove is
 *  the platform actually rendering buttons or delivering clicks — browser
 *  e2e owns that; verify there when the handlers change. */
const swPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js')
const sw = readFileSync(swPath, 'utf8')

describe('reminder Done action (§6.5)', () => {
  it('reminders carry a Done action only when the payload has a ref', () => {
    expect(sw).toContain("const DONE_ACTION = [{ action: 'done', title: 'Done' }]")
    expect(sw).toContain('actions: data.ref ? DONE_ACTION : undefined')
    // the ref rides in notification data so the click handler can replay it
    expect(sw).toContain("data: { url: '/', ref: data.ref }")
  })

  it('notificationclick routes the done action to the worker-side done path', () => {
    expect(sw).toContain("if (event.action === 'done')")
    expect(sw).toContain('doneFromNotification(event.notification)')
  })

  it('done replays the app bridge with an opId: POST /cmd {"op":"done","args":{ref},"opId"}', () => {
    expect(sw).toContain("fetch('/cmd'")
    expect(sw).toContain("JSON.stringify({ op: 'done', args: { ref }, opId })")
    expect(sw).toContain('const opId = makeOpId()')
  })

  it('failure paths enqueue the done op into the shared IndexedDB outbox', () => {
    // v13 offline-first: network-level failure, the §10.36 dead-session 302,
    // the §10.52 login HTML (M6), 5xx and non-JSON answers all queue the
    // command with its opId so it replays when connectivity returns
    const handler = sw.slice(sw.indexOf('async function doneFromNotification'))
    const fetchAt = handler.indexOf("await fetch('/cmd'")
    const catchAt = handler.indexOf('} catch {')
    const enqueueAt = handler.indexOf("enqueueOutboxOp('done', { ref }, opId)")
    const closeAfterEnqueueAt = handler.indexOf('notification.close()', enqueueAt)
    expect(fetchAt).toBeGreaterThan(-1)
    expect(catchAt).toBeGreaterThan(fetchAt)
    expect(enqueueAt).toBeGreaterThan(catchAt)
    // the toast closes only after the op is safely queued
    expect(closeAfterEnqueueAt).toBeGreaterThan(enqueueAt)
    // only when queueing ITSELF fails does the toast stay + app open
    expect(handler.slice(handler.indexOf('} catch {', enqueueAt))).toContain('openOrFocusApp()')
    // M6: confirmation requires res.ok && !redirected && !isLoginPageOrRedirect && body.ok === true
    expect(handler).toContain('isLoginPageOrRedirect(res)')
    expect(handler).toContain('body.ok === true')
  })

  it('the outbox writer targets the shared tada-offline database (page + SW agree)', () => {
    expect(sw).toContain("const OFFLINE_DB_NAME = 'tada-offline'")
    expect(sw).toContain('const OFFLINE_DB_VERSION = 1')
    expect(sw).toContain("outbox.createIndex('by_opId', 'opId', { unique: true })")
    // the SW announces queued ops to open windows so they flush immediately
    expect(sw).toContain("'tada-outbox-enqueued'")
  })
})

describe('offline-first precache shell (v13)', () => {
  it('install precaches the manifest-driven asset list with a graceful fallback', () => {
    expect(sw).toContain("fetch('/precache-manifest.json', { cache: 'no-store' })")
    expect(sw).toContain('async function precacheShell')
    expect(sw).toContain('urls = [...new Set([...SHELL, ...manifest.assets])]')
    // the static SHELL list remains the fallback when the manifest is unreachable
    expect(sw).toContain('// Fall back gracefully to the static SHELL list if manifest is unavailable.')
  })

  it('all CF Access logic survived the v13 rework untouched', () => {
    expect(sw).toContain('const NAV_RACE_MS = 300')
    expect(sw).toContain("const PASS_THROUGH = new Set(['/cmd', '/health', '/reload', '/events'])")
    expect(sw).toContain("startsWith('/cdn-cgi/')")
    expect(sw).toContain("redirect: 'manual'")
    expect(sw).toContain('Response.redirect(ACCESS_LOGIN')
  })
})

describe('M4: the login page never enters the caches', () => {
  it('every caching strategy consults isLoginPageOrRedirect', () => {
    // the helper exists with the full signature surface
    expect(sw).toContain('function isLoginPageOrRedirect(res)')
    expect(sw).toContain("url.pathname.startsWith('/cdn-cgi/')")
    // navigationRace (both the in-window and slow-edge paths),
    // networkFirstNavigation, and cacheFirst all guard their cache.put calls
    for (const fn of ['async function navigationRace', 'async function networkFirstNavigation', 'async function cacheFirst']) {
      const body = sw.slice(sw.indexOf(fn))
      const nextFn = body.slice(1).search(/\nasync function |\nfunction /)
      const scope = nextFn === -1 ? body : body.slice(0, nextFn + 1)
      expect(scope).toContain('isLoginPageOrRedirect')
    }
  })

  it('navigationRace never caches the login HTML and bounces to the Access login', async () => {
    const { listeners, cachesStub } = await loadSw()
    // pre-warm the shell cache so navigationRace takes the race path
    const shell = await cachesStub.open('tada-shell-v13')
    await shell.put('/', makeSwResponse('<html>cached shell</html>', { url: 'https://tada.test/' }))

    // the dead session's answer: 200 ok but it IS the app-origin login page
    fetchMock.mockImplementationOnce(async () =>
      makeSwResponse('<html>Access login</html>', { url: 'https://tada.test/cdn-cgi/access/login/tada.test', redirected: true }),
    )
    // the dead-session probe: opaque redirect signature
    fetchMock.mockImplementationOnce(async () => makeSwResponse('', { status: 0, type: 'opaqueredirect' }))

    const responded = await runFetchHandler(listeners, 'https://tada.test/')
    expect(responded?.status).toBe(302) // the synthetic Access login redirect
    // the poisoned HTML never entered the shell cache
    expect(await shell.match('/')).toBeTruthy() // still the cached shell…
    expect((await (await shell.match('/'))!.text()).includes('Access login')).toBe(false)
  })

  it('navigationRace caches a real fresh shell; the slow-edge background refresh skips login HTML', async () => {
    const { listeners, cachesStub } = await loadSw()
    const shell = await cachesStub.open('tada-shell-v13')
    await shell.put('/', makeSwResponse('<html>cached shell</html>', { url: 'https://tada.test/' }))

    // fast real shell → cached and served
    fetchMock.mockImplementationOnce(async () => makeSwResponse('<html>fresh shell v2</html>', { url: 'https://tada.test/' }))
    let responded = await runFetchHandler(listeners, 'https://tada.test/')
    expect(responded?.ok).toBe(true)
    expect((await (await shell.match('/'))!.text())).toContain('fresh shell v2')

    // slow edge → the current cached shell paints immediately; the late
    // answer IS the login page — the background refresh must not poison the
    // cache with it
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(makeSwResponse('<html>Access login</html>', { url: 'https://tada.test/cdn-cgi/access/login/tada.test', redirected: true })), 450),
        ),
    )
    responded = await runFetchHandler(listeners, 'https://tada.test/')
    expect((await responded!.text())).toContain('fresh shell v2')
    await new Promise((r) => setTimeout(r, 550)) // let the background refresh land
    expect((await (await shell.match('/'))!.text())).toContain('fresh shell v2')
    expect((await (await shell.match('/'))!.text()).includes('Access login')).toBe(false)
  })

  it('cacheFirst serves a login-HTML asset answer through but never caches it', async () => {
    const { listeners, cachesStub } = await loadSw()
    fetchMock.mockImplementationOnce(async () =>
      makeSwResponse('<html>Access login</html>', { url: 'https://tada.test/cdn-cgi/access/login/tada.test', redirected: true }),
    )
    const responded = await runFetchHandler(listeners, 'https://tada.test/assets/index-abc.js', 'same-origin')
    expect(responded?.ok).toBe(true) // served through (browser renders the login)
    const runtime = await cachesStub.open('tada-runtime-v13')
    expect(await runtime.match('https://tada.test/assets/index-abc.js')).toBeUndefined()

    // a REAL asset answer is cached as usual
    fetchMock.mockImplementationOnce(async () => makeSwResponse('console.log(1)', { url: 'https://tada.test/assets/index-abc.js' }))
    await runFetchHandler(listeners, 'https://tada.test/assets/index-abc.js', 'same-origin')
    expect((await (await runtime.match('https://tada.test/assets/index-abc.js'))?.text() ?? '')).toContain('console.log(1)')
  })
})

describe('M6: the Done tap is never silently dropped', () => {
  beforeEach(async () => {
    await outboxClear()
  })

  afterEach(async () => {
    await outboxClear()
  })

  async function tapDone(fetchImpl: () => Promise<unknown>) {
    const { listeners } = await loadSw()
    fetchMock.mockImplementationOnce(fetchImpl)
    let until: Promise<unknown> | null = null
    const notification = {
      data: { ref: 'abcd1234-4d5a-4e6f-8000-000000000001' },
      close: vi.fn(),
    }
    const event = {
      action: 'done',
      notification,
      waitUntil: (p: Promise<unknown>) => {
        until = p
      },
    }
    for (const fn of listeners.get('notificationclick') ?? []) fn(event)
    await until
    return notification
  }

  it('a confirmed 200 {ok:true} closes the toast WITHOUT queueing', async () => {
    const notification = await tapDone(async () =>
      makeSwResponse(JSON.stringify({ ok: true, result: { type: 'done', item: {}, snapshotDate: '2026-12-04', alreadyDone: false, materialized: false } }), {
        url: 'https://tada.test/cmd',
      }),
    )
    expect(notification.close).toHaveBeenCalled()
    expect(await outboxAll()).toHaveLength(0)
  })

  it('a 500 error enqueues the done op with its opId', async () => {
    const notification = await tapDone(async () =>
      makeSwResponse(JSON.stringify({ ok: false, error: 'boom' }), { status: 500, url: 'https://tada.test/cmd' }),
    )
    expect(notification.close).toHaveBeenCalled()
    const ops = await outboxAll()
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe('done')
    expect(ops[0].args).toEqual({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001' })
    expect(typeof ops[0].opId).toBe('string')
  })

  it('a 200 that is actually the redirected Access login HTML enqueues the done op', async () => {
    const notification = await tapDone(async () =>
      makeSwResponse('<html>Access login</html>', {
        status: 200,
        url: 'https://tada.test/cdn-cgi/access/login/tada.test',
        redirected: true,
        contentType: 'text/html',
      }),
    )
    expect(notification.close).toHaveBeenCalled()
    const ops = await outboxAll()
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe('done')
    expect(typeof ops[0].opId).toBe('string')
  })

  it('a network-level failure (offline) enqueues the done op', async () => {
    const notification = await tapDone(async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(notification.close).toHaveBeenCalled()
    expect(await outboxAll()).toHaveLength(1)
  })

  it('a parseable 4xx {ok:false} answer (already done/gone) closes WITHOUT queueing', async () => {
    const notification = await tapDone(async () =>
      makeSwResponse(JSON.stringify({ ok: false, error: 'no item matches' }), { status: 404, url: 'https://tada.test/cmd' }),
    )
    expect(notification.close).toHaveBeenCalled()
    expect(await outboxAll()).toHaveLength(0)
  })

  it('a non-JSON 200 (proxy garbage) enqueues the done op', async () => {
    const notification = await tapDone(async () =>
      makeSwResponse('<html>gateway noise</html>', { url: 'https://tada.test/cmd', contentType: 'text/html' }),
    )
    expect(notification.close).toHaveBeenCalled()
    expect(await outboxAll()).toHaveLength(1)
  })
})

describe('M5: every build stamps a fresh hash into dist/sw.js', () => {
  it('the vite config hashes the precache manifest into the emitted sw.js', () => {
    const viteConfig = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vite.config.ts'),
      'utf8',
    )
    expect(viteConfig).toContain('createHash')
    expect(viteConfig).toContain('precache-manifest.json')
    expect(viteConfig).toContain('appendFileSync')
    expect(viteConfig).toContain('build.outDir')
  })

  it('a built dist/sw.js ends with a hash matching sha256(dist/precache-manifest.json)', () => {
    const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
    let swBuilt: string
    let manifest: Buffer
    try {
      swBuilt = readFileSync(path.join(dist, 'sw.js'), 'utf8')
      manifest = readFileSync(path.join(dist, 'precache-manifest.json'))
    } catch {
      throw new Error('dist/sw.js or dist/precache-manifest.json missing — run `npm run build -w @tada/web` first')
    }
    const expected = `// build: ${createHash('sha256').update(manifest).digest('hex').slice(0, 12)}`
    expect(swBuilt.trimEnd().endsWith(expected)).toBe(true)
  })
})

/* ---------------- sandbox: evaluate the REAL sw.js ---------------- */

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<unknown>>()

/** A duck-typed Response the sw code can consume (clone/text/json/ok/status/
 *  type/url/redirected) — Response.url/redirected cannot be fabricated on a
 *  real Response instance, so the sandbox speaks the same shape. */
function makeSwResponse(
  body: string,
  opts: { status?: number; type?: string; url?: string; redirected?: boolean; contentType?: string } = {},
) {
  const status = opts.status ?? 200
  const contentType = opts.contentType ?? 'application/json'
  const res: Record<string, unknown> = {
    ok: status >= 200 && status < 300,
    status,
    type: opts.type ?? 'basic',
    url: opts.url ?? '',
    redirected: opts.redirected ?? false,
    bodyText: body,
    clone() {
      return res
    },
    async text() {
      return body
    },
    async json() {
      return JSON.parse(body)
    },
  }
  res.headers = { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) }
  return res
}

/** Minimal CacheStorage + Cache over Maps, enough for navigationRace /
 *  networkFirstNavigation / cacheFirst. */
function makeCachesStub() {
  const stores = new Map<string, Map<string, ReturnType<typeof makeSwResponse>>>()
  const keyOf = (req: RequestInfo | URL | string): string => {
    if (typeof req === 'string') return req
    if (typeof URL !== 'undefined' && req instanceof URL) return req.href
    const maybeUrl = (req as { url?: unknown }).url
    return typeof maybeUrl === 'string' ? maybeUrl : String(req)
  }
  const open = async (name: string) => {
    let m = stores.get(name)
    if (!m) {
      m = new Map()
      stores.set(name, m)
    }
    const cache = {
      match: async (req: RequestInfo | URL | string) => m!.get(keyOf(req)),
      put: async (req: RequestInfo | URL | string, res: ReturnType<typeof makeSwResponse>) => {
        m!.set(keyOf(req), res)
      },
      keys: async () => [...m!.keys()],
    }
    return cache
  }
  return {
    stores,
    open,
    match: async (req: RequestInfo | URL | string) => {
      for (const m of stores.values()) {
        const hit = m.get(keyOf(req))
        if (hit) return hit
      }
      return undefined
    },
  }
}

type SwSandbox = {
  listeners: Map<string, ((event: unknown) => unknown)[]>
  cachesStub: ReturnType<typeof makeCachesStub>
}

/** Evaluate public/sw.js against a fake worker global. jsdom's
 *  fake-indexeddb supplies the shared `indexedDB` the outbox writer uses. */
async function loadSw(): Promise<SwSandbox> {
  const listeners = new Map<string, ((event: unknown) => unknown)[]>()
  const selfObj = {
    location: { origin: 'https://tada.test' },
    addEventListener: (type: string, fn: (event: unknown) => unknown) => {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    registration: { getNotifications: async () => [], showNotification: async () => {} },
    skipWaiting: async () => {},
    clients: { matchAll: async () => [] },
  }
  const cachesStub = makeCachesStub()
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const run = new Function('self', 'caches', 'fetch', sw)
  run(selfObj, cachesStub, fetchMock)
  return { listeners, cachesStub }
}

/** Drive the SW fetch listener with a duck-typed navigate/asset request. */
async function runFetchHandler(listeners: Map<string, ((event: unknown) => unknown)[]>, url: string, mode = 'navigate') {
  let responded: unknown = undefined
  const event = {
    request: { method: 'GET', url, mode },
    respondWith: (p: Promise<unknown> | unknown) => {
      responded = p
    },
    passThroughOnException: () => {},
    waitUntil: () => {},
  }
  for (const fn of listeners.get('fetch') ?? []) fn(event)
  return await (responded as Promise<unknown> | undefined)
}

beforeEach(() => {
  fetchMock.mockReset()
})

afterEach(() => {
  fetchMock.mockReset()
})

describe('reminder body-tap opens the item (§10.48)', () => {
  it('the body tap routes to the item when the toast carries a ref', () => {
    expect(sw).toContain('const ref = event.notification.data?.ref')
    expect(sw).toContain('event.waitUntil(ref ? openItem(ref) : openOrFocusApp())')
  })

  it('openItem builds /i/<ref> with the ref slot raw (occurrence form survives)', () => {
    // no encodeURIComponent on the ref — the <uid>@<start> form must survive
    // the round-trip, exactly like launch.ts's itemPath
    expect(sw).toContain('new URL(`/i/${ref}`, self.location.origin).href')
    expect(sw.slice(sw.indexOf('async function openItem'))).not.toContain('encodeURIComponent')
  })

  it('an open window navigates in place; focus-only is the rejection fallback', () => {
    const fn = sw.slice(sw.indexOf('async function openItem'), sw.indexOf('async function doneFromNotification'))
    expect(fn).toContain('await client.focus()')
    const focusAt = fn.indexOf('await client.focus()')
    const navigateAt = fn.indexOf('await client.navigate(url)')
    expect(navigateAt).toBeGreaterThan(focusAt)
    const catchAt = fn.indexOf('} catch {')
    expect(fn.slice(catchAt)).toContain('return client')
    // no window at all → open one straight at the item
    expect(fn).toContain('self.clients.openWindow(url)')
  })
})
