/** Service-worker registration on the platform origin (client-platform spec
 *  §11.2) — the companion webapp's registration lane (readly port). The
 *  worker is path-scoped to the app prefix and MUST NOT be registered above
 *  it.
 *
 *  One-origin hygiene: registrations that are BOTH broader-scoped than ours
 *  AND carry OUR worker script (exactly a legacy root sw.js, or anything
 *  under the app prefix) are unregistered before ours is (re)registered —
 *  a stale broader worker's navigation race could keep serving an old shell.
 *  The script-URL gate matters: a future platform-level root worker would
 *  ALSO be broader-scoped, and evicting it on every load would take every
 *  sibling app's offline shell down with it — scope alone cannot tell those
 *  apart. A registration with no script URL yet, or a foreign script, is
 *  never eligible. Sibling apps' workers (/apps/<other-slug>/) are not
 *  broader and are left alone either way.
 *
 *  Only the webapp build calls registerServiceWorker (main.tsx gates on the
 *  APP_BASE build flag); the PWA build keeps its legacy '/sw.js' lane. */
import { SW_SCOPE, SW_URL } from './base.js'

/** True when `scope` covers our prefix without being exactly it — such a
 *  worker intercepts the app's requests from above. Both arguments are
 *  absolute scope URLs. Other origins never count. */
export function isBroaderScope(scope: string, ourScope: string): boolean {
  let theirs: URL
  let ours: URL
  try {
    theirs = new URL(scope)
    ours = new URL(ourScope)
  } catch {
    return false
  }
  if (theirs.origin !== ours.origin) return false
  return ours.href.startsWith(theirs.href) && theirs.href !== ours.href
}

/** True when a registration's worker script is OURS: exactly a legacy root
 *  worker (`<origin>/sw.js`) or anything under the app prefix — on our
 *  origin only. `ourScope` supplies the app origin. A script-less
 *  registration (no worker instance yet) or a foreign script (e.g. a
 *  hypothetical platform-level root worker) is never ours: eviction must
 *  leave it alone. */
export function isOurWorkerScript(scriptUrl: string | null | undefined, ourScope: string): boolean {
  if (!scriptUrl) return false
  let url: URL
  let ours: URL
  try {
    url = new URL(scriptUrl)
    ours = new URL(ourScope)
  } catch {
    return false
  }
  if (url.origin !== ours.origin) return false
  return url.href === `${ours.origin}/sw.js` || url.href.startsWith(ours.href)
}

/** The script URL of whichever worker instance the registration currently
 *  holds, or null when it has none yet. */
function workerScriptUrl(reg: ServiceWorkerRegistration): string | null {
  return reg.active?.scriptURL ?? reg.waiting?.scriptURL ?? reg.installing?.scriptURL ?? null
}

/** Unregister every registration that is both broader than `ourScope` and
 *  carries OUR worker script. Resolves with how many were removed; one that
 *  fails to unregister is left for the next boot rather than blocking our
 *  own registration. */
export async function unregisterBroaderWorkers(
  regs: readonly ServiceWorkerRegistration[],
  ourScope: string,
): Promise<number> {
  let removed = 0
  for (const reg of regs) {
    if (!isBroaderScope(reg.scope, ourScope)) continue
    if (!isOurWorkerScript(workerScriptUrl(reg), ourScope)) continue
    try {
      if (await reg.unregister()) removed += 1
    } catch {
      /* still registered — the next boot retries */
    }
  }
  return removed
}

/** Register the app worker at `${APP_BASE}sw.js` with scope `${APP_BASE}`.
 *  Never throws: without a worker (unsupported or insecure context, blocked
 *  script) the app still works online — offline caching simply never
 *  engages. */
export async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) return
  try {
    try {
      const regs = await navigator.serviceWorker.getRegistrations()
      await unregisterBroaderWorkers(regs, new URL(SW_SCOPE, window.location.origin).href)
    } catch {
      /* registrations unreadable — nothing to migrate */
    }
    await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE })
  } catch {
    /* see the doc comment — the app stays usable online */
  }
}
