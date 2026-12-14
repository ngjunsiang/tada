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
}

/** The auth-redirect signature (§10.36): with redirect:'manual', an edge 302
 *  to the cross-origin Access login surfaces as an opaque redirect. */
export function looksLikeAuthRedirect(status: number, type: string): boolean {
  return status === 0 || type === 'opaqueredirect'
}

/** Cloudflare Access login for this deployment: the APP-domain login page
 *  (§10.52 re-bake), which renders credentialless — the edge's 302 target,
 *  now also directly bakeable since the login UI serves on this origin and
 *  the edge fills the short-lived meta param itself. Going here DIRECTLY
 *  never touches the service worker, so it works even when the SW can't
 *  pass a dead navigation through. Keep in sync with ACCESS_LOGIN in
 *  packages/web/public/sw.js. */
export const ACCESS_LOGIN_URL =
  'https://tada.ngjunsiang.me/cdn-cgi/access/login/tada.ngjunsiang.me?kid=edb6ade6b38445bd647a37195751e57ae70b8a88b6739e1c9eae0747eeca9f3c&redirect_url=%2F'

/** One shared probe — N failing queries must not fire N probes. */
let probing: Promise<boolean> | null = null

/** Behind Cloudflare Access a dead session makes every same-origin fetch die
 *  as "Failed to fetch" (the 302 to the login host trips CORS). Probe /health
 *  with redirect:'manual': an opaque redirect ⇒ session dead; anything else
 *  (server answer, network error) is a real outage and not ours to fix. */
export async function authSessionDead(): Promise<boolean> {
  // Electron runtime: no Cloudflare Access, no same-origin session to lose —
  // never probes /health (the answer is always "alive").
  if (isElectronRuntime()) return false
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
 *  raises the non-blocking "Session expired — Sign in to sync" banner and
 *  pauses background sync while local offline reads + queued writes keep
 *  working from IndexedDB. */
export function watchForAuthDeath(err: unknown): void {
  if (isElectronRuntime()) return // no CF Access session in the Electron shell
  if (!(err instanceof TypeError)) return // fetch never left the app layer
  void authSessionDead().then((dead) => {
    if (!dead) return
    handler?.()
  })
}

/** Explicit user intent: navigate straight to the Access login (the only
 *  writer of the banner's Sign in button). */
export function signInToSync(): void {
  window.location.assign(ACCESS_LOGIN_URL)
}
