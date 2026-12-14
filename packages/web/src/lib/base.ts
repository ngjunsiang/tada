/** Where the app is anchored (client-platform spec §11.2): one origin, one
 *  reserved prefix per app. The companion webapp build is served by the
 *  MemoGarden platform at /apps/tada/; the default (PWA/Electron) build stays
 *  root-anchored exactly as before.
 *
 *  Dual build (slice 5.1b decision 16): vite.config.ts picks the anchor per
 *  build — default `build` defines __APP_BASE__ = '/', `build:webapp`
 *  defines it as WEBAPP_APP_BASE below — and uses it as the vite `base`, so
 *  every app-anchored URL (the shell, the precache manifest, icons, the PWA
 *  identity, the service worker and its scope) derives from this one module.
 *  The platform's own paths (`/mg`, `/auth/session`) sit at the origin root
 *  and are NEVER prefixed.
 *
 *  public/webapp/sw.js ships unbundled and cannot import (nor receive the
 *  define) — it hardcodes WEBAPP_APP_BASE, and test/webapp-build.test.ts
 *  asserts the two stay in step (readly pattern).
 *
 *  `typeof` guard: tooling that evaluates this module outside vite
 *  (vite.config.ts itself, at config time) has no define — `typeof` on an
 *  undeclared global never throws and falls back to the default anchor. */

/** The platform anchor of the webapp build: THE literal, hardcoded equally
 *  in public/webapp/sw.js (in-step test) and used by vite.config.ts as the
 *  webapp build's base / outDir selector. */
export const WEBAPP_APP_BASE = '/apps/tada/'

declare const __APP_BASE__: unknown

/** This build's anchor: '/' for the default (PWA/Electron) build,
 *  WEBAPP_APP_BASE for the webapp build. */
export const APP_BASE: string = typeof __APP_BASE__ === 'string' ? __APP_BASE__ : '/'

/** Webapp runtime gate. Test hook: base.ts is a build-time constant, so
 *  tests flip this override instead (same pattern as localStore.setTestCtx).
 *  Never call from app code. */
let webappModeOverride: boolean | null = null

/** For tests only — pin the webapp-mode gate (null = back to build truth). */
export function setWebappModeForTests(v: boolean | null): void {
  webappModeOverride = v
}

/** True when this bundle is the platform-served companion webapp (BFF cookie
 *  lane, /mg data source, no /cmd, no writes). */
export function isWebappMode(): boolean {
  if (webappModeOverride !== null) return webappModeOverride
  return APP_BASE !== '/'
}

/** The worker and its scope: path-scoped under the app prefix, never
 *  registered above it (spec §11.2). Only the webapp build registers a
 *  worker through these; the PWA build keeps its legacy '/sw.js'. */
export const SW_URL = `${APP_BASE}sw.js`
export const SW_SCOPE = APP_BASE
