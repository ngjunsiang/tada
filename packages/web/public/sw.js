/* tada service worker — app-shell caching + reminder push.
 *
 * /cmd, /health, /reload always hit the network untouched: the server is the
 * single writer, so cached command results would be lies. Static assets are
 * content-hashed (assets/*) or effectively immutable (icons, manifest), so
 * they serve cache-first with a background refresh. Navigations are
 * network-first — deploys are picked up immediately — falling back to the
 * cached shell only when offline.
 *
 * Bump VERSION when the shell strategy changes; activate clears old caches.
 * Built assets' hashed names make stale runtime entries harmless.
 */
const VERSION = 'v1'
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

/** Deploy-fresh navigations; the cached shell answers only when offline. */
async function networkFirstNavigation(req) {
  try {
    const fresh = await fetch(req)
    // Every navigation renders the same SPA, so keep the shell entry current.
    if (fresh.ok) {
      const cache = await caches.open(SHELL_CACHE)
      await cache.put(SHELL_URL, fresh.clone())
    }
    return fresh
  } catch {
    const cached = (await caches.open(SHELL_CACHE).then((c) => c.match(SHELL_URL))) ?? (await caches.match(SHELL_URL))
    if (cached) return cached
    return new Response('tada is offline and has no cached shell', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })
  }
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

