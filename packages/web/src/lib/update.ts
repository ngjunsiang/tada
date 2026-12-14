/** "A newer build is live" detection (§10.44): ordinary deploys change only
 *  the hashed bundle — never sw.js — so the service worker gives no hint and
 *  an open page runs old code silently. Two triggers close that: a
 *  focus/visibility poll fetches `/` (no-store) and compares the served
 *  shell's hashed /assets/ refs against the running document's, and a
 *  service-worker controllerchange (only meaningful on a page that already
 *  had a controller — the first claim is not an update) catches
 *  shell-strategy deploys. The banner is the user's to act on: reload is a
 *  tap, never automatic (drafts live in open panels). Once notified about a
 *  build, that build stays notified (dismissal sticks); a different served
 *  build re-notifies.
 *
 *  Electron runtime: a clean no-op (§12.2) — updates ride the package
 *  manager, the app origin is app://tada, and the page never fetches '/'. */
import { isElectronRuntime } from './electron-bridge.js'
import { isWebappMode } from './base.js'

type UpdateHandler = () => void

let handler: UpdateHandler | null = null
let notifiedBuild: string | null = null

export function setUpdateHandler(h: UpdateHandler | null): void {
  handler = h
}

/** Test reset: forget the notified build (module state is session-wide). */
export function resetUpdateWatch(): void {
  notifiedBuild = null
}

/** The banner's reload button — a full reload is the switch, since the HTML
 *  (and with it the new bundle reference) arrives network-first. */
export function reloadIntoUpdate(): void {
  window.location.reload()
}

/** Hashed /assets/ URLs a document pulls — the build's fingerprint. Empty
 *  for anything that isn't the app shell (the dead-session login page, the
 *  dev server), which is exactly what we want to stay silent about. */
function assetRefs(doc: Document): string[] {
  return [...doc.querySelectorAll('script[src], link[rel="stylesheet"]')]
    .map((el) => (el.getAttribute('src') ?? el.getAttribute('href')) ?? '')
    .filter((ref) => ref.startsWith('/assets/'))
    .sort()
}

async function checkServedBuild(): Promise<void> {
  try {
    const res = await fetch('/', { cache: 'no-store' })
    if (!res.ok) return
    const served = new DOMParser().parseFromString(await res.text(), 'text/html')
    const build = assetRefs(served).join('|')
    if (build === '' || build === assetRefs(document).join('|') || build === notifiedBuild) return
    notifiedBuild = build
    handler?.()
  } catch {
    /* offline — nothing to compare against */
  }
}

/** Register the triggers; returns the cleanup (App effect convention).
 *  Companion webapp: no shell-poll update watch — the path-scoped worker's
 *  build-hash reinstall owns deploy pickup there (and '/' is the platform
 *  root on that origin, not the app shell). */
export function watchForAppUpdates(): () => void {
  if (isElectronRuntime()) return () => {}
  if (isWebappMode()) return () => {}
  const onVisible = () => {
    if (document.visibilityState === 'visible') void checkServedBuild()
  }
  const onFocus = () => void checkServedBuild()
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onFocus)
  const sw = navigator.serviceWorker
  let onController: (() => void) | undefined
  if (sw) {
    const hadController = Boolean(sw.controller)
    onController = () => {
      if (hadController) handler?.()
    }
    sw.addEventListener('controllerchange', onController)
  }
  return () => {
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onFocus)
    if (sw && onController) sw.removeEventListener('controllerchange', onController)
  }
}
