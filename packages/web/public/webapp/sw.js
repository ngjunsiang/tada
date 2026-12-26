/* tada companion service worker — offline app shell on the MemoGarden
 * platform origin (client-platform spec §11.2). v1, written for the
 * one-origin model (slice 5.1b phase 3): the app lives at /apps/tada/
 * alongside sibling apps, so the worker is PATH-SCOPED (registered at
 * /apps/tada/sw.js, scope /apps/tada/ — the platform answers with
 * Service-Worker-Allowed: /apps/tada/) and owns only its own caches.
 *
 * Scope facts (a path-scoped worker):
 * - Only ever sees fetch events for URLs under /apps/tada/ — the platform's
 *   own paths (/mg, /auth/session, at the origin root) can never be
 *   intercepted, so they need no pass-through entries.
 * - The legacy PWA backend's command-bridge routes do not exist on this
 *   origin (they belonged to tada.service) — nothing passes them through,
 *   so they carry no pass-through entries.
 * - NO Cloudflare Access anything: the old PWA worker's Access-bake
 *   (synthetic login redirect) has no analogue here. The offline posture is
 *   plain cache + re-auth on reconnect (spec §11.2), and re-auth is the app
 *   layer's job (the BFF /auth/session cookie lane), never this worker's.
 * - NO push, NO share target, NO notification handlers: reminders live in
 *   the desktop Electron app, and the legacy PWA worker keeps the push
 *   machinery for the old deployment host. The "read-only viewer" posture
 *   (§5.3) is retired: since the Core-era write-lane flip (§7.2) the
 *   companion is the offline shell + write lane — capture and edits queue
 *   in the page (the session journal) and DRAIN over the session lane
 *   (/mg + /mg/drain), with the SSE stream and the wake lanes below acting
 *   purely as TRIGGERS for that pull/flush. This worker itself never syncs.
 *
 * Durable invariants (carried from the readly pattern this worker ports):
 * - PASS answers always hit the network untouched — the deploy-fresh
 *   precache manifest must never come from a cache (a cached manifest would
 *   defeat build-hash installs).
 * - Install fetches /apps/tada/precache-manifest.json (no-store; the tada
 *   precache plugin's {version, assets} shape) and precaches every listed
 *   asset through Promise.allSettled — one missing icon must not kill the
 *   shell. Static FALLBACK_SHELL covers a manifest-less first boot.
 * - Navigations race the cached shell against the network (NAV_RACE_MS
 *   300): the shell paints fast on flaky/offline cold starts, fresh deploys
 *   still win when the network answers quickly, and the background
 *   continuation refreshes the cached shell. A non-OK network answer
 *   (tunnel 502/503 mid-deploy) NEVER wins the race or the network-first
 *   path while a valid cached shell exists.
 * - THE CACHE GUARD: a response enters a cache only if it is clean —
 *   res.ok && type 'basic' && !redirected — and only for GET requests.
 *   Redirected / opaque / cross-origin / error responses are returned to
 *   the page but NEVER cached. Every cache write funnels through
 *   cachePut().
 * - Static assets (content-hashed assets/, icons, manifest) are cache-first
 *   with a guarded background refresh into the RUNTIME cache, matched FIRST
 *   so a refreshed copy wins over the install-day precache.
 * - One origin hosts several apps sharing one CacheStorage: this worker
 *   manages ONLY `tada-companion-*` caches. activate() deletes cache names
 *   that start with `tada-companion-` and are not the current pair and
 *   never touches another app's or the platform's caches. All cache reads
 *   and writes name their cache explicitly — no unscoped caches.match(req).
 *
 * BASE below must equal WEBAPP_APP_BASE in src/lib/base.ts — this file
 * ships unbundled and cannot import it; test/webapp-build.test.ts asserts
 * the two agree.
 *
 * The build appends `// build: <hash12>` of precache-manifest.json below —
 * byte-different worker on every content change → guaranteed re-install and
 * re-precache of the new hashed chunks.
 */
const BASE = '/apps/tada/' // keep in sync with WEBAPP_APP_BASE (src/lib/base.ts)
const VERSION = 'v1'
const SHELL_CACHE = `tada-companion-shell-${VERSION}`
const RUNTIME_CACHE = `tada-companion-runtime-${VERSION}`
const SHELL_URL = BASE

/** Network-only, never cached. Platform paths (/mg, /auth) are out of scope
 *  by construction and need no entry. */
const PASS_EXACT = new Set([`${BASE}precache-manifest.json`])
const PASS_PREFIX = []

/** Static fallback when the precache manifest can't be fetched (first boot on
 *  a dead network). The real bundle rides the manifest on every normal boot. */
const FALLBACK_SHELL = [
  SHELL_URL,
  `${BASE}manifest.webmanifest`,
  `${BASE}icons/icon-192.png`,
  `${BASE}icons/maskable-512.png`,
]

const NAV_RACE_MS = 300

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()))
})

/** Manifest-driven precache (static fallback when unfetchable); every asset
 *  settles independently — partial precache beats a poisoned or empty shell. */
async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE)
  let urls = FALLBACK_SHELL
  try {
    const res = await fetch(`${BASE}precache-manifest.json`, { cache: 'no-store' })
    if (res.ok) {
      const body = await res.json()
      if (Array.isArray(body && body.assets) && body.assets.length > 0) urls = body.assets
    }
  } catch {
    /* manifest unreachable — FALLBACK_SHELL below */
  }
  await Promise.allSettled(
    urls.map(async (u) => {
      try {
        const res = await fetch(u, { cache: 'no-store' })
        await cachePut(cache, new Request(u), res)
      } catch {
        /* asset skipped — cacheFirst fetches it on demand */
      }
    }),
  )
}

/** One-origin hygiene: clear THIS app's stale caches (the tada-companion-
 *  prefix) and nothing else; sibling apps and the platform share this
 *  CacheStorage. The legacy PWA worker's tada-shell / tada-runtime caches
 *  belong to a different origin (the old deployment host) and can never be
 *  seen here. */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('tada-companion-') && k !== SHELL_CACHE && k !== RUNTIME_CACHE)
            .map((k) => caches.delete(k)),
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
  if (PASS_EXACT.has(url.pathname) || PASS_PREFIX.some((p) => url.pathname.startsWith(p))) return
  if (req.mode === 'navigate') {
    if (event.passThroughOnException) event.passThroughOnException()
    event.respondWith(navigationRace(req))
    return
  }
  if (
    url.pathname.startsWith(`${BASE}assets/`) ||
    url.pathname.startsWith(`${BASE}icons/`) ||
    url.pathname === `${BASE}manifest.webmanifest` ||
    url.pathname.endsWith('.svg')
  ) {
    event.respondWith(cacheFirst(req))
  }
  // anything else falls through to the network
})

// ---------------------------------------------------------------------------
// Background-sync wake lanes (UX-P8 slice B). The worker NEVER syncs itself:
// it holds no credentials (the BFF cookie is not touched from the worker)
// and no IndexedDB access — both lanes only WAKE the app, which then runs
// its own normal pull/flush through the page's session lane.
//
// - `periodicsync` ('tada-pull'): periodic background sync, registered by
//   the page only for the installed-PWA context (Chrome, permission-gated,
//   browser-chosen min interval ≥ the requested 12 h). The browser wakes
//   the worker when network + battery conditions allow; the worker signals
//   every window client, and the page decides what the pull costs (its own
//   probe gate + freshness stamp apply unchanged).
// - `sync` ('tada-flush'): one-off background sync — the browser grants a
//   small window when connectivity returns; the page's queued offline
//   writes get replayed through its own lane even if no tab ever refocuses.
// Both events are feature-detected BY EXISTENCE (a browser without them
// never fires them) and unknown tags are ignored. postMessage payloads are
// `{ tada: 'pull' | 'flush' }` — the page's message lane in companion.ts
// routes them.
// ---------------------------------------------------------------------------

self.addEventListener('periodicsync', (event) => {
  if (event.tag !== 'tada-pull') return
  event.waitUntil(signalClients('pull'))
})

self.addEventListener('sync', (event) => {
  if (event.tag !== 'tada-flush') return
  event.waitUntil(signalClients('flush'))
})

/** Wake every window client (controlled or not — a just-navigating tab must
 *  still hear the wake). Fire-and-forget postMessage; a closed client's
 *  rejected promise is swallowed (the other clients still get signaled). */
async function signalClients(kind) {
  const payload = { tada: kind }
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  await Promise.allSettled(clients.map((client) => client.postMessage(payload)))
}

/** THE CACHE GUARD — cacheable only if it is a successful, same-origin
 *  ('basic'), un-redirected answer. Anything else (redirects, opaque or
 *  cross-origin responses, errors) is returned to the page but never
 *  cached. */
function isCacheable(res) {
  return res.ok && res.type === 'basic' && !res.redirected
}

/** The only path a response takes into a cache — every cache write in this
 *  file funnels through here. GET only: a HEAD cache.put() throws (request/
 *  response method mismatch) and would surface as a synthetic 504. */
async function cachePut(cache, request, res) {
  if (request.method !== 'GET' || !isCacheable(res)) return
  await cache.put(request, res)
}

/** Cached shell vs network, 300ms: snappy offline/flaky cold starts without
 *  hiding fresh deploys. The network continuation refreshes the shell in the
 *  background even when the cached paint wins; a dead platform session is
 *  invisible here — the app layer re-auths on reconnect (spec §11.2). */
async function navigationRace(req) {
  const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE })
  if (!cached) return networkFirstNavigation(req)

  // Navigations are always GET. A non-OK answer (deploy 502/503 or any
  // platform error) is no better than the cached shell — lose the race so
  // the cached app paints instead.
  const network = fetch(req)
    .then(async (res) => {
      if (!res.ok) return null
      await cachePut(await caches.open(SHELL_CACHE), req, res.clone())
      return { res }
    })
    .catch(() => null)

  const winner = await Promise.race([network, new Promise((r) => setTimeout(r, NAV_RACE_MS)).then(() => 'timeout')])
  if (winner === 'timeout' || winner === null) return cached
  return winner.res
}

/** No cached shell (first install mid-flight): network-first. Only a 200
 *  wins; a non-OK answer (tunnel 502/503 mid-deploy) falls through to the
 *  cached shell / the 503 instead of being painted. */
async function networkFirstNavigation(req) {
  let fresh = null
  try {
    fresh = await fetch(req)
  } catch {
    fresh = null
  }
  if (fresh && fresh.ok) {
    await cachePut(await caches.open(SHELL_CACHE), req, fresh.clone())
    return fresh
  }
  const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE })
  if (cached) return cached
  return new Response('tada companion is offline and has no cached shell', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

/** Cache-first with guarded background refresh; RUNTIME cache matched first
 *  so a refreshed copy beats an aging precache entry (which lives in the
 *  SHELL cache — both looked up by explicit name, never unscoped). */
async function cacheFirst(req) {
  const runtime = await caches.open(RUNTIME_CACHE)
  const cached = (await runtime.match(req)) ?? (await caches.match(req, { cacheName: SHELL_CACHE }))
  if (cached) {
    fetch(req)
      .then(async (res) => {
        await cachePut(runtime, req, res)
      })
      .catch(() => {})
    return cached
  }
  try {
    const res = await fetch(req)
    await cachePut(runtime, req, res.clone())
    return res
  } catch {
    return new Response('', { status: 504 })
  }
}

// build: stamped by the tada-webapp-runtime vite plugin with the manifest hash
