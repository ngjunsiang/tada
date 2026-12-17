/** "A newer build is live" detection (§10.44): ordinary deploys change only
 *  the hashed bundle — never sw.js — so the service worker gives no hint and
 *  an open page runs old code silently. Two triggers close that, in both web
 *  runtimes (PWA and the platform-served companion webapp alike): a
 *  focus/visibility poll fetches the app shell's own directory (no-store —
 *  `/` on the root-anchored build, the app's path directory on the platform
 *  origin, never the platform root that owns `/` there) and compares the
 *  served shell's hashed /assets/ refs against the running document's, and
 *  a service-worker controllerchange (only meaningful on a page that
 *  already had a controller — the first claim is not an update) catches
 *  SW-reinstalling deploys (the webapp worker carries the build hash, so a
 *  reinstalled worker means a new build). The webapp lane used to be a
 *  deliberate no-op here: its path-scoped worker's build-hash reinstall was
 *  trusted to own deploy pickup — but that pickup only lands on a cold
 *  restart, so long-lived tabs (the operator's desktop + phone, observed
 *  twice, 2026-12-17) sat on stale bundles for half a day while fresh
 *  deploys shipped. The banner is the user's to act on: reload is a tap,
 *  never automatic (drafts live in open panels). Once notified about a
 *  build, that build stays notified (dismissal sticks); a different served
 *  build re-notifies.
 *
 *  Electron runtime: a clean no-op (§12.2) — updates ride the package
 *  manager, the app origin is app://tada, and the page never fetches the
 *  shell directory. */
import { isElectronRuntime } from './electron-bridge.js'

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

/** The RUNNING document's build fingerprint — the same anchor-agnostic
 *  asset-ref join the served-shell poll compares against. Empty for a page
 *  that isn't the app shell (the dead-session login page, the dev server);
 *  sessionPull's build-stamp gate treats empty as "unknown, skip the check"
 *  (never force-walk on a fingerprintless page). */
export function runningBuildFingerprint(): string {
  return assetRefs(document).join('|')
}

/** Hashed /assets/ URLs a document pulls — the build's fingerprint. The
 *  match is anchor-agnostic (any `…/assets/…` ref): the root-anchored build
 *  emits `/assets/…`, the webapp build `/apps/tada/assets/…`. Empty for
 *  anything that isn't the app shell (the dead-session login page, the dev
 *  server), which is exactly what we want to stay silent about. */
function assetRefs(doc: Document): string[] {
  return [...doc.querySelectorAll('script[src], link[rel="stylesheet"]')]
    .map((el) => (el.getAttribute('src') ?? el.getAttribute('href')) ?? '')
    .filter((ref) => ref.includes('/assets/'))
    .sort()
}

async function checkServedBuild(): Promise<void> {
  try {
    // The app's own directory — the document URL's parent path. Root-
    // anchored build: `/`. Companion webapp: `/apps/tada/` (the platform
    // root owns `/` on that origin). The platform serves the shell
    // per-request, so the no-store fetch sees the CURRENT build.
    const res = await fetch(new URL('.', document.baseURI), { cache: 'no-store' })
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
 *  Both web runtimes get both triggers (the shell poll + controllerchange);
 *  Electron stays a no-op. */
export function watchForAppUpdates(): () => void {
  if (isElectronRuntime()) return () => {}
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
