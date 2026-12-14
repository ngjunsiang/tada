import { ApiError } from './api-error.js'
import { isWebappMode } from './base.js'
import { isElectronRuntime } from './electron-bridge.js'

export interface SessionExpiredHandlers {
  /** Register the UI hook; App uses it to raise the non-blocking re-auth banner. */
  setSessionExpiredHandler(h: (() => void) | null): void
}

let handler: (() => void) | null = null

export function setSessionExpiredHandler(h: (() => void) | null): void {
  handler = h
}

export function resetSessionWatch(): void {
  handler = null
  probing = null
  bffProbing = null
  cachedCsrf = null
}

/** The auth-redirect signature (§10.36): with redirect:'manual', an edge 302
 *  to the cross-origin Access login surfaces as an opaque redirect. */
export function looksLikeAuthRedirect(status: number, type: string): boolean {
  return status === 0 || type === 'opaqueredirect'
}

/** Cloudflare Access login for the PWA deployment: the APP-domain login page
 *  (§10.52 re-bake), which renders credentialless — the edge's 302 target,
 *  now also directly bakeable since the login UI serves on this origin and
 *  the edge fills the short-lived meta param itself. Going here DIRECTLY
 *  never touches the service worker, so it works even when the SW can't
 *  pass a dead navigation through. Keep in sync with ACCESS_LOGIN in
 *  packages/web/public/sw.js. PWA-mode only — the companion webapp never
 *  navigates to it (the platform BFF session is its only lane). */
export const ACCESS_LOGIN_URL =
  'https://tada.ngjunsiang.me/cdn-cgi/access/login/tada.ngjunsiang.me?kid=edb6ade6b38445bd647a37195751e57ae70b8a88b6739e1c9eae0747eeca9f3c&redirect_url=%2F'

/* ===========================================================================
 * Platform BFF session lane (companion webapp build only — slice 5.1b
 * decision 16, readly pattern). The webapp rides the platform's
 * `/auth/session` cookie session at the ORIGIN ROOT (never prefixed by the
 * app base): an HttpOnly `mg_app_session` cookie JS never sees, plus a
 * JS-readable `mg_app_csrf` cookie double-submitted in X-MG-CSRF on unsafe
 * calls. Same policy as the PWA lane: a dead session NEVER yanks the user
 * off the app — the non-blocking banner hosts the LoginPanel, cached data
 * stays readable, and re-auth on reconnect is the app layer's job.
 * =========================================================================== */

/** The JS-readable CSRF cookie (double-submit): every POST /mg must echo it
 *  in X-MG-CSRF. The session cookie itself is HttpOnly and never touches JS. */
export const CSRF_COOKIE = 'mg_app_csrf'

/** The BFF session surface (cookie lane, platform origin root — never
 *  prefixed by the app base). */
export const AUTH_SESSION_PATH = '/auth/session'

/** The session introspection payload (web_session.py session_introspect). */
export interface BffSession {
  user: { id: string; username: string; is_admin?: boolean; created_at?: string }
  csrf_token: string
}

/** Cached csrf token for when the cookie is briefly absent (renewal races).
 *  The cookie wins whenever present — the server rolls it with the session,
 *  so it is always the freshest value. Nothing else about the session is
 *  ever stored in JS. */
let cachedCsrf: string | null = null

/** Parse `mg_app_csrf` out of a cookie header. Exact-name match (so
 *  `other_mg_app_csrf` never matches), best-effort percent-decoding, null
 *  when absent, empty, or malformed. */
export function readCsrfCookie(cookieHeader: string = document.cookie): string | null {
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (name !== CSRF_COOKIE) continue
    const raw = part.slice(eq + 1).trim()
    if (!raw) return null
    try {
      return decodeURIComponent(raw)
    } catch {
      return null // malformed escape — treat as absent
    }
  }
  return null
}

export function setCachedCsrfToken(token: string | null): void {
  cachedCsrf = token
}

/** The double-submit value to send: the live cookie, else the cached token. */
export function cachedCsrfToken(): string | null {
  return readCsrfCookie() ?? cachedCsrf
}

/** One shared probe — N failing queries must not fire N probes. */
let probing: Promise<boolean> | null = null
let bffProbing: Promise<boolean> | null = null

/** The BFF probe: 401 ⇒ true — the platform answered and says the session is
 *  dead (show login). A network TypeError ⇒ false (outage — keep the offline
 *  pause, never demand a login). Anything else — 200, 403, 5xx, or an
 *  opaque/redirected answer such as an edge login wall — is not a platform
 *  session verdict: false. */
export async function bffSessionDead(): Promise<boolean> {
  bffProbing ??= (async () => {
    try {
      const res = await fetch(AUTH_SESSION_PATH, { credentials: 'same-origin', cache: 'no-store' })
      if (looksLikeAuthRedirect(res.status, res.type)) return false // edge wall — not ours to judge
      return res.status === 401
    } catch {
      return false // platform genuinely unreachable — not a session problem
    }
  })()
  const dead = await bffProbing
  bffProbing = null
  return dead
}

/** Who am I — also the session probe and the csrf refresher for the /mg
 *  lane's stale-token retry. 401 (dead/absent session) throws the ApiError;
 *  network failures propagate as TypeError for watchForAuthDeath. */
export async function bffIntrospect(): Promise<BffSession> {
  const res = await fetch(AUTH_SESSION_PATH, { credentials: 'same-origin', cache: 'no-store' })
  if (!res.ok) {
    throw new ApiError(`${res.status} ${res.statusText}`, res.status, res.status === 401 ? 'session_dead' : 'http')
  }
  const info = (await res.json().catch(() => null)) as BffSession | null
  if (!info || typeof info !== 'object' || !info.user || typeof info.user !== 'object') {
    throw new ApiError('malformed session answer', res.status, 'http')
  }
  setCachedCsrfToken(typeof info.csrf_token === 'string' && info.csrf_token ? info.csrf_token : null)
  return info
}

/** BFF password login (identity=none daily lane): credentials go straight to
 *  POST /auth/session and are never persisted — the only thing kept is the
 *  rolling csrf token cache. LoginPanel is the only caller; there is NEVER
 *  an auto-redirect into a login page. */
export async function bffLogin(username: string, password: string): Promise<BffSession> {
  const res = await fetch(AUTH_SESSION_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify({ username, password }),
  })
  if (res.status === 401) {
    throw new ApiError('Invalid username or password.', 401, 'session_dead')
  }
  const info = res.ok ? ((await res.json().catch(() => null)) as BffSession | null) : null
  if (!res.ok || !info || typeof info !== 'object' || !info.user || typeof info.user !== 'object') {
    throw new ApiError("Couldn't reach MemoGarden, try again.", res.status, 'http')
  }
  setCachedCsrfToken(typeof info.csrf_token === 'string' && info.csrf_token ? info.csrf_token : null)
  return info
}

/** Probe the session, lane-aware: Electron (no session to lose) and PWA
 *  (Cloudflare Access /health posture) keep their existing semantics
 *  byte-identical; the companion webapp probes /auth/session (401 = dead). */
export async function authSessionDead(): Promise<boolean> {
  // Electron runtime: no Cloudflare Access, no same-origin session to lose —
  // never probes /health (the answer is always "alive").
  if (isElectronRuntime()) return false
  if (isWebappMode()) return bffSessionDead()
  probing ??= (async () => {
    try {
      const res = await fetch('/health', { redirect: 'manual', cache: 'no-store' })
      return looksLikeAuthRedirect(res.status, res.type)
    } catch {
      return false // server/tunnel genuinely unreachable — not a session problem
    }
  })()
  const dead = await probing
  probing = null
  return dead
}

/** Called from the API/sync layer when a fetch died at the network level.
 *  Offline-first (Layer 5): a dead session NO LONGER auto-redirects. It
 *  raises the non-blocking banner (PWA: "Session expired — sign in to sync";
 *  webapp: the banner hosting the LoginPanel) and pauses background sync
 *  while cached reads keep working. */
export function watchForAuthDeath(err: unknown): void {
  if (isElectronRuntime()) return // no CF Access session in the Electron shell
  if (!(err instanceof TypeError)) return // fetch never left the app layer
  void authSessionDead().then((dead) => {
    if (!dead) return
    handler?.()
  })
}

/** For an explicit 401 the /mg lane just received — the platform itself said
 *  the session is dead, no probe needed. (Webapp lane only; the PWA's Access
 *  edge never answers same-origin fetches with 401.) */
export function raiseSessionDead(): void {
  handler?.()
}

/** Explicit user intent. PWA: navigate straight to the Access login (the
 *  only writer of the banner's Sign in button). Webapp: the login surface is
 *  the in-app LoginPanel — raise it; NEVER navigate away. */
export function signInToSync(): void {
  if (isWebappMode()) {
    handler?.()
    return
  }
  window.location.assign(ACCESS_LOGIN_URL)
}
