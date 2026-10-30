// Mock Cloudflare Access edge — e2e rig for the dead-session behavior (§10.36).
//
// Stands in for the Access gate so the service worker's login redirect can be
// exercised for real, on localhost, without a (un)reachable production
// session. Run `node scripts/mock-access-edge.mjs` (keep tada serve running on
// 7427), then drive Chromium (Playwright MCP or a script):
//
//   1. add cookie  auth=ok  for http://127.0.0.1:8443   (the "SSO session")
//   2. goto http://127.0.0.1:8443/  → app loads; wait for the SW to control
//      (`caches.keys()` includes `tada-shell-v<current>` + a controller)
//   3. clearCookies  →  page.reload()
//   4. EXPECT: the browser lands on the real baked Access login URL
//      (super-mud-1079.cloudflareaccess.com/cdn-cgi/access/login/…). Intercept
//      it with a route if you don't want to leave localhost:
//      page.context().route('**/cdn-cgi/access/login/**', route => route.fulfill(…))
//   5. Pre-v3 regression to watch for: the reload erroring `net::ERR_FAILED`
//      (passThroughOnException ignored) or serving the cached shell.
//
//   Full round-trip (the v8 regression, found at the 2026-10-29 natural
//   expiry): real Access completes a login by bouncing back to an APP-domain
//   endpoint — /cdn-cgi/access/set_authorized?next=… — which Set-Cookies the
//   session and 302s on. That hop is a navigation INSIDE the SW's scope: a
//   SW that intercepts it turns the 302 into an opaqueredirect, reads it as
//   the dead-session signature, and bounces back to the login — an
//   ERR_TOO_MANY_REDIRECTS loop that a fresh login cannot escape. To e2e it,
//   intercept the login URL with a REDIRECT to the mock's set_authorized:
//
//   page.context().route('**/cdn-cgi/access/login/**', route =>
//     route.fulfill({ status: 302, headers: { location:
//       'http://127.0.0.1:8443/cdn-cgi/access/set_authorized?next=%2F' } }))
//
//   then clearCookies + reload. EXPECT: land back on / authed, app rendered.
//   A SW without the /cdn-cgi/ pass-through loops instead — that is the
//   regression.
//
//   :8443 — the "gated app origin". With the session cookie it reverse-proxies
//           the real serve (TADA_ORIGIN, default :7427 — point it at any
//           origin serving the dist under test, e.g. `vite preview`) so the
//           SHIPPED dist/sw.js is what runs; without it every request 302s
//           cross-origin to :8444 — a different port = different origin, same
//           signature as the real edge. /cdn-cgi/access/set_authorized and
//           /__login are answered by the mock itself, before the proxy.
//   :8444 — the "cloudflareaccess.com" login host: a static page.
//
// /__login on :8443 sets the cookie and returns to /, standing in for a
// completed SSO round-trip (works only while the SW is NOT yet controlling —
// a controlled navigation answers /__login through the SW and the Set-Cookie
// on the opaque redirect is dropped; set the cookie via CDP/context instead).
// /cdn-cgi/access/set_authorized is the REAL Access completion hop's shape
// (Set-Cookie + 302 to the `next` param) and — post-v8 — exactly what the SW
// must NOT answer, so the browser completes the chain natively.
import http from 'node:http'

const [host, port] = (process.env.TADA_ORIGIN ?? '127.0.0.1:7427').split(':')
const ORIGIN = { host, port: Number(port) }
const LOGIN_HOST = 'http://127.0.0.1:8444'
const SET_AUTHORIZED = /^\/cdn-cgi\/access\/set_authorized/

http
  .createServer((req, res) => {
    console.log('[8443]', req.method, req.url)
    if (req.url === '/__login') {
      res.setHeader('set-cookie', 'auth=ok; Path=/')
      res.writeHead(302, { location: '/' })
      return res.end()
    }
    if (SET_AUTHORIZED.test(req.url ?? '')) {
      const next = new URL(req.url ?? '/', 'http://x').searchParams.get('next') ?? '/'
      res.setHeader('set-cookie', 'auth=ok; Path=/')
      res.writeHead(302, { location: next })
      return res.end()
    }
    const authed = /(^|;\s*)auth=ok(;|$)/.test(req.headers.cookie ?? '')
    if (!authed) {
      res.writeHead(302, {
        location: `${LOGIN_HOST}/login?next=${encodeURIComponent(req.url ?? '/')}`,
      })
      return res.end()
    }
    const proxy = http.request(
      { ...ORIGIN, path: req.url, method: req.method, headers: { ...req.headers, host: ORIGIN.host } },
      (pr) => {
        res.writeHead(pr.statusCode ?? 502, pr.headers)
        pr.pipe(res)
      },
    )
    proxy.on('error', () => {
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('mock-access-edge: origin unreachable')
    })
    req.pipe(proxy)
  })
  .listen(8443, '127.0.0.1', () => console.log(`mock gated origin :8443 -> ${ORIGIN.host}:${ORIGIN.port}`))

http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<!doctype html><html><head><title>FAKE ACCESS LOGIN</title></head><body><h1 id="fake-login">FAKE ACCESS LOGIN</h1></body></html>',
    )
  })
  .listen(8444, '127.0.0.1', () => console.log('fake login host :8444'))
