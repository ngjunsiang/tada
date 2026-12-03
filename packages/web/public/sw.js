/* tada service worker — app-shell caching + reminder push + offline outbox.
 *
 * /cmd, /health, /reload, /events always hit the network untouched: the server
 * is the single writer, so cached command results would be lies. Static assets
 * are content-hashed (assets/*) or effectively immutable (icons, manifest), so
 * they serve cache-first with a background refresh. Navigations race fresh
 * network against the cached shell so launches paint immediately while picking
 * up deploys.
 *
 * v2 added the dead-session escape (§10.36): behind Cloudflare Access an
 * expired session makes the edge 302 navigations to the cross-origin login
 * page, which a service-worker fetch can neither follow nor display — that
 * used to land users on the cached shell with every query failing. v2 tried
 * to detect that and let the navigation THROW paired with
 * passThroughOnException() — but Chromium ignores the pass-through and shows
 * a bare net::ERR_FAILED page instead of navigating (verified 2026-10-22
 * against a mock Access edge; the probe/classification itself was correct).
 *
 * v3 keeps the probe but answers the auth signature with a SYNTHETIC
 * redirect: respondWith(Response.redirect(ACCESS_LOGIN, 302)) is followed by
 * the browser like any 302, landing the user on the Access login page. The
 * login URL is baked below — the edge's Location header is unreadable on an
 * opaque redirect, but the URL is stable per Access application (team +
 * kid; verify with `curl -sI https://tada.ngjunsiang.me/health`). Keep it in
 * sync with ACCESS_LOGIN_URL in packages/web/src/lib/session.ts.
 *
 * Bump VERSION when the shell strategy changes; activate clears old caches.
 * Built assets' hashed names make stale runtime entries harmless.
 *
 * v4 fixes a cache-ordering bug with real consequences (§10.39 launcher
 * saga): cacheFirst matched via caches.match(), which searches caches in
 * creation order — so the install-day SHELL precache entry kept winning
 * over the background-refreshed RUNTIME copy, and a site whose manifest
 * changed after first visit (tada's, when the shortcut was added) was
 * served its stale manifest to the page indefinitely. v4 matches the
 * RUNTIME cache first and refreshes into it; the VERSION bump clears the
 * poisoned precache.
 *
 * v5 rides the share target (§10.43): the manifest gained `share_target`,
 * and per Rule 2 any manifest change ships with a VERSION bump so installed
 * profiles clear the old precache on activate and the WebAPK pipeline's
 * next check consumes the fresh manifest.
 *
 * v6 rides night mode (§7.6): the shell HTML gained the no-flash theme
 * bootstrap (inline script setting data-theme pre-paint). Navigations are
 * network-first so `/` refreshes anyway, but the precache IS shell content
 * — per Rule 2, shell changes ship with a VERSION bump so installed
 * profiles start from a clean precache on activate.
 *
 * v7 rides §10.48: the reminder body-tap lands on the item. Every reminder
 * toast already carries `ref` (uid, or the <uid>@<start> series form the
 * server computes for the Done action) — the click turns it into /i/<ref>,
 * navigated in place on an open window or opened cold, resolving into the
 * item card through launch.ts. Focus-only stays as the fallback (toasts
 * without a ref; a rejected in-place navigate). VERSION bump so installed
 * profiles drop the old tap-opens-timeline behavior.
 *
 * v8 fixes the first natural Access expiry under v3+ (2026-10-29/30, found
 * live as ERR_TOO_MANY_REDIRECTS in Chrome): a completed login does not
 * return the user straight to / — Access first bounces to an APP-domain
 * endpoint, /cdn-cgi/access/set_authorized, which Set-Cookies the fresh
 * session and 302s on. That hop is a navigation inside this worker's scope,
 * and answering it through the SW turned its redirect into an opaqueredirect
 * — indistinguishable from the dead-session signature — so the worker
 * re-bounced to the login, the login (SSO session still valid) bounced
 * right back, and the chain looped until Chrome gave up. Worse, Set-Cookie
 * on a SW-intercepted opaqueredirect is dropped, so even one bounce could
 * never stick. /cdn-cgi/* now falls through untouched: Access's own
 * endpoints are never app content, and the auth round-trip must run
 * natively. VERSION bump so installed profiles drop the looping handler.
 *
 * v9 re-bakes the login URL itself (§10.52, 2026-11-03 — the loop came back
 * on the DESKTOP, with v8 installed, so the v8 handler was innocent):
 * Cloudflare moved the Access login flow out from under the baked URL. The
 * kid-only TEAM-domain form — stable since v3, verified to render the login
 * page — now answers `302 → https://tada.ngjunsiang.me/` (curl-verified),
 * so the dead-session synthetic redirect looped / → login → / → … until
 * Chrome gave up; the loop lives entirely inside the baked redirect target,
 * which the /cdn-cgi/* pass-through cannot see. The meta JWT that still
 * renders the team form is a 5-minute token — unbakeable. The login UI now
 * serves from the APP domain: /cdn-cgi/access/login/<host> renders 200
 * credentialless (the edge fills meta itself there), same-origin, inside
 * the pass-through — the synthetic redirect lands on a real page and the
 * round-trip completes natively. (The completion hop also moved:
 * /cdn-cgi/access/set_authorized now 404s, /cdn-cgi/access/authorized
 * exists — the prefix pass-through covers either.) VERSION bump so
 * installed profiles drop the looping URL.
 *
 * v10 fixes the notification small icon (§10.64, 2026-11-27): Android
 * renders the small icon through its alpha channel only, tinted white —
 * and the only icons the manifest shipped were opaque color squares, whose
 * alpha silhouette is a blank rounded rectangle (the white box on every
 * reminder toast). The manifest gains purpose:"monochrome" entries (the
 * check glyph, white on transparent — icons/monochrome-*.png), which the
 * WebAPK mint bakes as the notification/status-bar small icon; the push
 * badge now points at the monochrome glyph too. Precache carries the new
 * icons per Rule 2; VERSION bump so installed profiles re-read the
 * manifest.
 *
 * v11 adds the SSE live-sync stream to the pass-through (§10.68,
 * 2026-11-29): GET /events is a long-lived text/event-stream from the serve
 * — the page's EventSource must talk to the network directly, never the
 * cache, or a stale worker could swallow/buffer the stream. No strategy or
 * shell change otherwise; VERSION bump so every installed profile picks up
 * the new pass-through.
 *
 * v12 races navigations against the cached shell (§10.70, 2026-11-30): the
 * launcher's /add cold start paid the full tunnel round trip before any
 * HTML — the entry bar sat 1-2s away, most of it network wait. Now the
 * cached shell answers after NAV_RACE_MS whenever the edge hasn't: same
 * bytes as the previous launch, §10.44's focus/visibility check still
 * catches a mid-deploy build for the banner, and a dead Access session
 * still classifies to the synthetic login redirect when the signature
 * arrives inside the window. When it doesn't (slow edge), the page's
 * watchForAuthDeath — §10.52's baked login — owns the bounce. The
 * not-yet-cached first run keeps the plain network-first path.
 *
 * v13 brings true offline-first PWA support:
 *  - On install, fetches `/precache-manifest.json` (`cache: 'no-store'`) and
 *    precaches every built chunk/CSS asset (including lazy panels like
 *    ItemDetail and TimelineView) into SHELL_CACHE, falling back gracefully
 *    to the static SHELL list if unavailable.
 *  - Keeps all CF Access navigation/probe logic untouched.
 *  - When a reminder notification's Done action fails offline, enqueues the
 *    `done` command (with generated `opId`) directly into the shared
 *    IndexedDB `tada-offline` `outbox` store so it replays automatically when
 *    connectivity returns.
 *  - isLoginPageOrRedirect (M4): the §10.52 app-origin login form answers
 *    HTTP 200, so a dead-session fetch can return ok:true login HTML — no
 *    strategy (navigationRace, networkFirstNavigation, cacheFirst) ever
 *    caches a redirected, cross-origin, or /cdn-cgi/* response; navigations
 *    classify it as the dead-session signature and bounce to the login.
 *  - doneFromNotification (M6) confirms ONLY a non-redirected, non-login 200
 *    with JSON {ok:true}; 5xx, non-JSON, redirects and network failures all
 *    enqueue the op — a parseable 4xx {ok:false} is a definite server answer
 *    (already done/gone) and closes the toast without queueing. */
const VERSION = 'v13'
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
  '/icons/monochrome-192.png',
  '/icons/monochrome-512.png',
]
const PASS_THROUGH = new Set(['/cmd', '/health', '/reload', '/events'])

/** Shared IndexedDB database coordinates (keep in sync with offline-db.ts). */
const OFFLINE_DB_NAME = 'tada-offline'
const OFFLINE_DB_VERSION = 1

/** Cloudflare Access login for this deployment (§10.36; §10.52 re-bake).
 *  APP-domain form: /cdn-cgi/access/login/<host> renders the login page
 *  credentialless — the edge fills in the short-lived meta JWT itself
 *  there. (The team-domain kid-only form this replaces began 302-ing
 *  straight back to the app root on 2026-11-03 — the loop.) Same-origin,
 *  so it also rides the /cdn-cgi/* pass-through. Keep in sync with
 *  session.ts ACCESS_LOGIN_URL. */
const ACCESS_LOGIN =
  'https://tada.ngjunsiang.me/cdn-cgi/access/login/tada.ngjunsiang.me?kid=edb6ade6b38445bd647a37195751e57ae70b8a88b6739e1c9eae0747eeca9f3c&redirect_url=%2F'

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE)
  let urls = SHELL
  try {
    const res = await fetch('/precache-manifest.json', { cache: 'no-store' })
    if (res.ok) {
      const manifest = await res.json()
      if (Array.isArray(manifest?.assets) && manifest.assets.length > 0) {
        urls = [...new Set([...SHELL, ...manifest.assets])]
      }
    }
  } catch {
    // Fall back gracefully to the static SHELL list if manifest is unavailable.
  }
  await cache.addAll(urls)
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()))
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
  if (url.pathname.startsWith('/cdn-cgi/')) return // Access's own app-domain hops (§10.36 v8) — see header
  if (req.mode === 'navigate') {
    // Safety net for unexpected handler rejections (cache errors, bugs). NOT
    // the dead-session path anymore — Chromium ignores pass-through and shows
    // net::ERR_FAILED; v3 answers the auth signature with a synthetic
    // redirect instead (§10.36).
    if (event.passThroughOnException) event.passThroughOnException()
    event.respondWith(navigationRace(req))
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

/** The login-page signature (M4): a response that is — or came via — the CF
 *  Access login instead of app content. With the §10.52 re-bake the login UI
 *  serves from the APP origin (/cdn-cgi/access/login/<host>, HTTP 200), so a
 *  dead-session fetch can follow the edge's 302 and answer ok:true — caching
 *  that HTML into SHELL/RUNTIME would poison every later offline launch with
 *  a login page that renders nothing offline. Redirects (opaque or followed),
 *  cross-origin responses, and anything under /cdn-cgi/ are never app
 *  content. An unreadable url is only reachable for synthetic responses —
 *  real opaque responses already carry status 0 — so it is not login. */
function isLoginPageOrRedirect(res) {
  if (res.type === 'opaqueredirect' || res.status === 0 || res.redirected) return true
  try {
    const url = new URL(res.url)
    if (url.origin !== self.location.origin) return true
    if (url.pathname.startsWith('/cdn-cgi/')) return true
  } catch {
    return false
  }
  return false
}

/** Send the browser to the Access login (§10.36 v3): unlike a rejected
 *  respondWith, the browser follows a synthetic 302 out of the SW natively.
 *  redirect_url sends the user back to the path they were opening. */
function loginRedirect(req) {
  const url = new URL(req.url)
  const back = url.pathname + url.search === '/' ? '%2F' : encodeURIComponent(url.pathname + url.search)
  return Response.redirect(ACCESS_LOGIN.replace('redirect_url=%2F', 'redirect_url=' + back), 302)
}

/** Deploy-fresh navigations; the cached shell answers only when offline —
 *  never when the Access session is dead (that answer would hide the login
 *  page forever, §10.36). A 200 that is actually the login page (§10.52's
 *  app-origin login form) or arrived via a redirect is treated exactly like
 *  the dead-session signature — never cached (M4). */
async function networkFirstNavigation(req) {
  try {
    const fresh = await fetch(req)
    if (fresh.ok && !isLoginPageOrRedirect(fresh)) {
      // Every navigation renders the same SPA, so keep the shell entry current.
      const cache = await caches.open(SHELL_CACHE)
      await cache.put(SHELL_URL, fresh.clone())
      return fresh
    }
    if (!isLoginPageOrRedirect(fresh)) return fresh
    // opaque navigation response or same-origin login HTML — dead-session
    // signature; probe below
  } catch {
    // network error — either offline or the auth redirect; probe below
  }
  // Classify the failure: a manual-redirect probe that comes back opaque
  // means the edge is bouncing us to the login → answer with the synthetic
  // login redirect (§10.36 v3). A probe that fails outright means genuinely
  // offline → cached shell as always.
  try {
    const probe = await fetch(req, { redirect: 'manual', cache: 'no-store' })
    if (isAuthRedirect(probe)) return loginRedirect(req)
  } catch {
    /* offline — cached shell below */
  }
  const cached = (await caches.open(SHELL_CACHE).then((c) => c.match(SHELL_URL))) ?? (await caches.match(SHELL_URL))
  if (cached) return cached
  return new Response('tada is offline and has no cached shell', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

/** §10.70 navigations: race the fresh shell against the cached one (the
 *  launcher's /add cold start paid the full tunnel round trip before any
 *  HTML). Inside NAV_RACE_MS this is exactly network-first: fresh shell
 *  served and cached, dead sessions classify to the synthetic login
 *  redirect. Past the window the cached shell paints immediately while the
 *  fresh fetch still maintains the cache in the background; a dead session
 *  that classified too late is owned by the page's watchForAuthDeath
 *  (§10.52's baked login). */
const NAV_RACE_MS = 300

async function navigationRace(req) {
  const cache = await caches.open(SHELL_CACHE)
  const cached = (await cache.match(SHELL_URL)) ?? (await caches.match(SHELL_URL))
  if (!cached) return networkFirstNavigation(req)
  const fresh = fetch(req).catch(() => null)
  const verdict = await Promise.race([
    fresh.then((res) => (res ? 'fresh' : 'failed')),
    new Promise((resolve) => setTimeout(() => resolve('slow'), NAV_RACE_MS)),
  ])
  if (verdict === 'slow') {
    // slow edge / offline: paint the cached shell now; the fresh copy still
    // maintains the cache for the next launch — unless it is the login page
    // or a redirect (M4): that must never enter SHELL_CACHE.
    void fresh
      .then(async (res) => {
        if (res && res.ok && !isLoginPageOrRedirect(res)) await cache.put(SHELL_URL, res.clone())
      })
      .catch(() => {})
    return cached
  }
  const res = await fresh
  if (res && res.ok && !isLoginPageOrRedirect(res)) {
    await cache.put(SHELL_URL, res.clone())
    return res
  }
  if (!res) return cached // network error inside the window — cached now, no probe needed
  if (!isLoginPageOrRedirect(res)) return res
  // dead-session signature (or the 200 login HTML) inside the window: keep
  // the clean login bounce (§10.36 v3, M4)
  try {
    const probe = await fetch(req, { redirect: 'manual', cache: 'no-store' })
    if (isAuthRedirect(probe)) return loginRedirect(req)
  } catch {
    /* offline — cached shell below */
  }
  return cached
}

/** Cache-first with a background refresh so updates land on the next load.
 *  The RUNTIME cache is matched first: the refresh writes there, so fresh
 *  content wins over an aging precache entry (v3 kept answering with the
 *  install-day shell copy forever — see the v4 note in the header). Login
 *  pages / redirects are never cached (M4) — an asset fetch that answers with
 *  the Access login HTML is served through uncached, so the browser shows it,
 *  but the poisoned copy never lands in the cache. */
async function cacheFirst(req) {
  const runtime = await caches.open(RUNTIME_CACHE)
  const cached = (await runtime.match(req)) ?? (await caches.match(req))
  if (cached) {
    fetch(req)
      .then(async (res) => {
        if (res && res.ok && !isLoginPageOrRedirect(res)) {
          await runtime.put(req, res)
        }
      })
      .catch(() => {})
    return cached
  }
  try {
    const res = await fetch(req)
    if (res.ok && !isLoginPageOrRedirect(res)) {
      await runtime.put(req, res.clone())
    }
    return res
  } catch {
    return new Response('', { status: 504 })
  }
}

/* --- shared IndexedDB outbox writer for offline SW actions --- */

function openOfflineDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'uid' })
      if (!db.objectStoreNames.contains('series')) db.createObjectStore('series', { keyPath: 'uid' })
      if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots', { keyPath: 'date' })
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' })
      if (!db.objectStoreNames.contains('outbox')) {
        const outbox = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
        outbox.createIndex('by_opId', 'opId', { unique: true })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function makeOpId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `sw-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

async function enqueueOutboxOp(op, args, opId) {
  const db = await openOfflineDb()
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('outbox', 'readwrite')
      tx.objectStore('outbox').add({
        opId,
        op,
        args,
        createdAt: new Date().toISOString(),
        status: 'pending',
      })
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error ?? new Error('outbox transaction aborted'))
    })
  } finally {
    db.close()
  }
  // Notify any open window tabs so they pick up the queued op immediately.
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of clients) {
      client.postMessage({ type: 'tada-outbox-enqueued', opId, op, args })
    }
  } catch {
    /* best-effort broadcast */
  }
}

/* --- reminders (PRD §6.1): the server pushes when a notified item starts,
 *     and pushes a silent retract when that item finishes afterwards.
 *     Reminders carry one action button, Done (§6.5): tapping it completes
 *     the item server-side from right here in the worker. Safari doesn't
 *     render actions at all — the toast degrades to tap-to-open, which is
 *     why the body tap always keeps working. --- */

/** Done is an identifier, not code: the platform renders the label and hands
 *  it back as event.action on notificationclick. Two is the platform cap; we
 *  ship one (Defer was considered and deferred — decide on a live case). */
const DONE_ACTION = [{ action: 'done', title: 'Done' }]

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
      badge: '/icons/monochrome-192.png',
      actions: data.ref ? DONE_ACTION : undefined,
      data: { url: '/', ref: data.ref },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  if (event.action === 'done') {
    event.waitUntil(doneFromNotification(event.notification))
    return
  }
  event.notification.close()
  const ref = event.notification.data?.ref
  event.waitUntil(ref ? openItem(ref) : openOrFocusApp())
})

/** Body tap (§10.48): the toast names one item, so land on it — the ref
 *  becomes /i/<ref> (uid, or the <uid>@<start> occurrence form; the ref slot
 *  stays raw, same as launch.ts's itemPath). An open window navigates in
 *  place; none, open one straight there. navigate() can only reject in the
 *  rare frames where it's disallowed — fall back to plain focus, the
 *  pre-§10.48 behavior. */
async function openItem(ref) {
  const url = new URL(`/i/${ref}`, self.location.origin).href
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const client of clients) {
    if ('focus' in client) {
      await client.focus()
      try {
        return await client.navigate(url)
      } catch {
        return client
      }
    }
  }
  return self.clients.openWindow(url)
}

/** Focus an already-open tada window, else open one. Used by the body tap
 *  when a toast carries no ref, and the Done fallback path. */
async function openOrFocusApp() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  for (const client of clients) {
    if ('focus' in client) return client.focus()
  }
  return self.clients.openWindow('/')
}

/** Done from the toast: replay the app's own /cmd bridge — the same-origin
 *  POST carries the session cookie, and a "<uid>@<start>" ref materializes a
 *  series occurrence before completing it. The tap is CONFIRMED only by a
 *  non-redirected, non-login 200 whose JSON body says {ok:true} (M6): a 200
 *  that is actually the Access login HTML, a 5xx, a non-JSON answer, or a
 *  network failure all enqueue the `done` op (same `opId`) into the shared
 *  IndexedDB outbox so it replays when connectivity returns — never silently
 *  dropped. A parseable 4xx {ok:false} body IS a definite server answer
 *  (404/409: already finished or gone — stale exactly as the server's retract
 *  sweep exists for); it closes the toast without queueing. If queueing
 *  itself fails, keep the toast open and focus/open the app. */
async function doneFromNotification(notification) {
  const ref = notification.data?.ref
  if (!ref) return openOrFocusApp()
  const opId = makeOpId()
  try {
    const res = await fetch('/cmd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'done', args: { ref }, opId }),
    })
    if (isAuthRedirect(res) || isLoginPageOrRedirect(res) || res.redirected) {
      throw new TypeError('auth redirect / login page')
    }
    const body = await res.json().catch(() => null)
    if (body !== null && typeof body.ok === 'boolean') {
      if (res.ok && body.ok === true) {
        // confirmed done — close the toast
        notification.close()
        return { ok: true, opId }
      }
      if (res.status >= 400 && res.status < 500) {
        // definite server rejection (already done / gone) — the server SAW
        // the tap; queueing would only replay a guaranteed quarantine
        notification.close()
        return { ok: false, status: res.status, opId }
      }
    }
    // 5xx with JSON, non-JSON body, anything unexpected — queue it (M6)
    throw new TypeError(`done not confirmed (${res.status})`)
  } catch {
    try {
      await enqueueOutboxOp('done', { ref }, opId)
      notification.close()
      return { queued: true, opId }
    } catch {
      return openOrFocusApp()
    }
  }
}
