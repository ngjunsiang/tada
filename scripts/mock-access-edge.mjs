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
//   :8443 — the "gated app origin". With the session cookie it reverse-proxies
//           the real serve on :7427 (so the SHIPPED dist/sw.js is what runs);
//           without it every request 302s cross-origin to :8444 — a different
//           port = different origin, same signature as the real edge.
//   :8444 — the "cloudflareaccess.com" login host: a static page.
//
// /__login on :8443 sets the cookie and returns to /, standing in for a
// completed SSO round-trip (works only while the SW is NOT yet controlling —
// a controlled navigation answers /__login through the SW and the Set-Cookie
// on the opaque redirect is dropped; set the cookie via CDP/context instead).
import http from 'node:http'

const ORIGIN = { host: '127.0.0.1', port: 7427 }
const LOGIN_HOST = 'http://127.0.0.1:8444'

http
  .createServer((req, res) => {
    if (req.url === '/__login') {
      res.setHeader('set-cookie', 'auth=ok; Path=/')
      res.writeHead(302, { location: '/' })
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
      { ...ORIGIN, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:7427' } },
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
  .listen(8443, '127.0.0.1', () => console.log('mock gated origin :8443 -> :7427'))

http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      '<!doctype html><html><head><title>FAKE ACCESS LOGIN</title></head><body><h1 id="fake-login">FAKE ACCESS LOGIN</h1></body></html>',
    )
  })
  .listen(8444, '127.0.0.1', () => console.log('fake login host :8444'))
