/* tada service worker — app-shell caching + reminder push.
 *
 * /cmd, /health, /reload always hit the network untouched: the server is the
 * single writer, so cached command results would be lies. Static assets are
 * content-hashed (assets/*) or effectively immutable (icons, manifest), so
 * they serve cache-first with a background refresh. Navigations are
 * network-first — deploys are picked up immediately — falling back to the
 * cached shell only when offline.
 *
 * v2 adds the dead-session escape (§10.36): behind Cloudflare Access an
 * expired session makes the edge 302 navigations to the cross-origin login
 * page, which a service-worker fetch can neither follow nor display — that
 * used to land users on the cached shell with every query failing. Now the
 * navigation handler classifies failures with a redirect:'manual' probe (an
 * opaqueredirect is the auth signature) and lets the request THROW, paired
 * with passThroughOnException(): the browser then handles the navigation
 * natively and follows the 302 to the login page like a SW-less load.
 *
 * Bump VERSION when the shell strategy changes; activate clears old caches.
 * Built assets' hashed names make stale runtime entries harmless.
 */
const VERSION = 'v2'
const SHELL_CACHE = `tada-shell-${VERSION}`
const RUNTIME_CACHE = `tada-runtime-${VERSION}`
const SHELL_URL = '/'
const SHELL = [
  SHELL_URL,
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
  '/icons/maskable-512.png',
]
const PASS_THROUGH = new Set(['/cmd', '/health', '/reload'])

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET' && req.method !== 'HEAD') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (PASS_THROUGH.has(url.pathname)) return // network only — never cached
  if (req.mode === 'navigate') {
    // If the nav handler throws (dead Access session, §10.36), hand the
    // navigation back to the browser — natively it follows the edge's 302 to
    // the Access login page, which a SW fetch can neither follow nor show.
    if (event.passThroughOnException) event.passThroughOnException()
    event.respondWith(networkFirstNavigation(req))
    return
  }
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname.endsWith('.svg')
  ) {
    event.respondWith(cacheFirst(req))
  }
  // anything else (none today) falls through to the network
})

/** The auth-redirect signature: with redirect:'manual' an edge 302 to the
 *  cross-origin Access login surfaces as an opaque redirect (status 0). */
function isAuthRedirect(res) {
  return res.type === 'opaqueredirect' || res.status === 0
}

/** Deploy-fresh navigations; the cached shell answers only when offline —
 *  never when the Access session is dead (that answer would hide the login
 *  page forever, §10.36). */
async function networkFirstNavigation(req) {
  try {
    const fresh = await fetch(req)
    // Every navigation renders the same SPA, so keep the shell entry current.
    if (fresh.ok) {
      const cache = await caches.open(SHELL_CACHE)
      await cache.put(SHELL_URL, fresh.clone())
      return fresh
    }
    if (fresh.type !== 'opaque' && fresh.type !== 'opaqueredirect' && fresh.status !== 0) return fresh
    // opaque navigation response — same dead-session signature; probe below
  } catch {
    // network error — either offline or the auth redirect; probe below
  }
  // Classify the failure: a manual-redirect probe that comes back opaque
  // means the edge is bouncing us to the login → throw into
  // passThroughOnException() so the browser navigates natively. A probe that
  // fails outright means genuinely offline → cached shell as always.
  try {
    const probe = await fetch(req, { redirect: 'manual', cache: 'no-store' })
    if (isAuthRedirect(probe)) {
      throw new Error('auth-required')
    }
  } catch (e) {
    if (e && e.message === 'auth-required') throw e
  }
  const cached = (await caches.open(SHELL_CACHE).then((c) => c.match(SHELL_URL))) ?? (await caches.match(SHELL_URL))
  if (cached) return cached
  return new Response('tada is offline and has no cached shell', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

/** Cache-first with a background refresh so updates land on the next load. */
async function cacheFirst(req) {
  const cached = await caches.match(req)
  if (cached) {
    fetch(req)
      .then(async (res) => {
        if (res && res.ok) {
          const cache = await caches.open(RUNTIME_CACHE)
          await cache.put(req, res)
        }
      })
      .catch(() => {})
    return cached
  }
  try {
    const res = await fetch(req)
    if (res.ok) {
      const cache = await caches.open(RUNTIME_CACHE)
      await cache.put(req, res.clone())
    }
    return res
  } catch {
    return new Response('', { status: 504 })
  }
}

/* --- reminders (PRD §6.1): the server pushes when a notified item starts,
 *     and pushes a silent retract when that item finishes afterwards --- */

self.addEventListener('push', (event) => {
  let data = {}
  try {
    data = event.data?.json() ?? {}
  } catch {
    data = { body: event.data?.text() }
  }
  if (data.type === 'retract') {
    const gone = new Set(Array.isArray(data.tags) ? data.tags : [])
    event.waitUntil(
      self.registration.getNotifications().then((list) => {
        for (const n of list) if (gone.has(n.tag)) n.close()
      }),
    )
    return
  }
  event.waitUntil(
    self.registration.showNotification(data.title ?? 'tada', {
      body: data.body ?? '',
      tag: data.tag,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: '/' },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of clients) {
        if ('focus' in client) return client.focus()
      }
      return self.clients.openWindow('/')
    })(),
  )
})

