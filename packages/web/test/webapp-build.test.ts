/** Layer 1 statics for the companion webapp build (slice 5.1b phase 3): the
 *  path-scoped worker's offline machinery, its in-step agreement with the
 *  APP_BASE source of truth, and the webapp manifest's install posture. The
 *  REAL build artifacts (dist-webapp/precache-manifest.json + stamped sw.js)
 *  are additionally checked by scripts/package-app.mjs's preconditions and
 *  the packaging smoke run. */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { APP_BASE, SW_SCOPE, SW_URL, WEBAPP_APP_BASE } from '../src/lib/base.js'
import { isBroaderScope, isOurWorkerScript } from '../src/lib/sw-register.js'

const WEB_ROOT = path.join(import.meta.dirname, '..')
const SW_SOURCE = readFileSync(path.join(WEB_ROOT, 'public', 'webapp', 'sw.js'), 'utf8')
const MANIFEST = JSON.parse(readFileSync(path.join(WEB_ROOT, 'public', 'webapp', 'manifest.webmanifest'), 'utf8')) as {
  start_url: string
  scope: string
  id: string
  icons: Array<{ src: string }>
  share_target?: unknown
  shortcuts?: unknown
}

/** Non-comment source lines — where real code (and code-drift) lives. */
function codeLines(source: string): string[] {
  return source.split('\n').filter((l) => {
    const t = l.trim()
    return t !== '' && !t.startsWith('*') && !t.startsWith('/*') && !t.startsWith('//')
  })
}

describe('base.ts — the single anchor source', () => {
  it('the webapp anchor is exactly /apps/tada/ (spec §11.2)', () => {
    expect(WEBAPP_APP_BASE).toBe('/apps/tada/')
  })

  it('this (test/default) build is root-anchored — the PWA/Electron lane', () => {
    expect(APP_BASE).toBe('/')
    expect(SW_URL).toBe('/sw.js')
    expect(SW_SCOPE).toBe('/')
  })

  it('the webapp build derives its worker coordinates from the anchor', () => {
    // SW_URL/SW_SCOPE are template-literals over APP_BASE, so the webapp
    // build (APP_BASE = WEBAPP_APP_BASE) registers exactly these; this
    // (default) build keeps the legacy PWA values.
    expect(`${WEBAPP_APP_BASE}sw.js`).toBe('/apps/tada/sw.js')
    expect(WEBAPP_APP_BASE.endsWith('/')).toBe(true)
    expect(SW_URL).toBe(`${APP_BASE}sw.js`)
    expect(SW_SCOPE).toBe(APP_BASE)
  })
})

describe('public/webapp/sw.js — the path-scoped companion worker', () => {
  it('anchors BASE to WEBAPP_APP_BASE — no drift between the worker and the app', () => {
    const declared = SW_SOURCE.match(/const BASE = '([^']+)'/)
    expect(declared).not.toBeNull()
    expect(declared?.[1]).toBe(WEBAPP_APP_BASE)
    expect(SW_SOURCE).toContain("const VERSION = 'v1'")
    expect(SW_SOURCE).toContain('const SHELL_URL = BASE')
    expect(SW_SOURCE).toContain('tada-companion-shell-${VERSION}')
    expect(SW_SOURCE).toContain('tada-companion-runtime-${VERSION}')
  })

  it('pass-through is exactly the precache manifest under BASE; nothing else', () => {
    expect(SW_SOURCE).toContain('const PASS_EXACT = new Set([`${BASE}precache-manifest.json`])')
    expect(SW_SOURCE).toContain('const PASS_PREFIX = []')
    expect(SW_SOURCE).toContain('PASS_EXACT.has(url.pathname)')
  })

  it('anchors the fallback shell and cacheFirst prefixes under BASE', () => {
    expect(SW_SOURCE).toContain('`${BASE}manifest.webmanifest`')
    expect(SW_SOURCE).toContain('`${BASE}icons/icon-192.png`')
    expect(SW_SOURCE).toContain('`${BASE}icons/maskable-512.png`')
    expect(SW_SOURCE).toContain('`${BASE}assets/`')
    expect(SW_SOURCE).toContain('`${BASE}icons/`')
  })

  it('precache feeds from the tada plugin manifest shape (assets list)', () => {
    expect(SW_SOURCE).toContain('`${BASE}precache-manifest.json`')
    expect(SW_SOURCE).toContain('body.assets')
    expect(SW_SOURCE).toContain('Promise.allSettled')
    expect(SW_SOURCE).toContain("cache: 'no-store'")
  })

  it('races navigations against the cached shell (300ms) and a non-OK answer never wins', () => {
    expect(SW_SOURCE).toContain('const NAV_RACE_MS = 300')
    expect(SW_SOURCE).toContain('navigationRace')
    expect(SW_SOURCE).toContain('if (!res.ok) return null')
    expect(SW_SOURCE).toContain("winner === 'timeout' || winner === null")
    expect(SW_SOURCE).toContain('if (fresh && fresh.ok)')
  })

  it('keeps the 503 text fallback when there is no cached shell and the network fails', () => {
    expect(SW_SOURCE).toContain('tada companion is offline and has no cached shell')
    expect(SW_SOURCE).toContain('status: 503')
  })

  it('retires every Cloudflare Access artifact (plain cache + re-auth, spec §11.2)', () => {
    for (const absent of ['ACCESS_LOGIN', 'loginRedirect', 'isAuthRedirect', 'cdn-cgi', 'ngjunsiang', 'redirect: \'manual\'']) {
      expect(SW_SOURCE).not.toContain(absent)
    }
    // the legacy backend's routes are unreachable from this scope and carry
    // no pass-through entries
    for (const absent of ['/cmd', '/health', '/reload', '/events', '/cdn-cgi/']) {
      expect(SW_SOURCE).not.toContain(`'${absent}'`)
    }
  })

  it('is a viewer worker: no push, no notifications, no share target, no outbox', () => {
    for (const absent of ["addEventListener('push'", 'notificationclick', 'showNotification', 'share_target', 'outbox']) {
      expect(SW_SOURCE).not.toContain(absent)
    }
    // the legacy PWA worker keeps all of that (same repo, other build)
    const legacy = readFileSync(path.join(WEB_ROOT, 'public', 'sw.js'), 'utf8')
    expect(legacy).toContain("addEventListener('push'")
    expect(legacy).toContain('PASS_THROUGH = new Set([\'/cmd\', \'/health\', \'/reload\', \'/events\'])')
  })

  it('funnels every cache write through the guarded GET-only choke point', () => {
    const putCallLines = codeLines(SW_SOURCE).filter((l) => /\b(?:cache|runtime)\w*\.put\(/.test(l))
    expect(putCallLines).toHaveLength(1)
    expect(putCallLines[0]).toContain('cache.put(request, res)')
    expect(SW_SOURCE).toContain("request.method !== 'GET' || !isCacheable(res)")
    expect(SW_SOURCE).toContain("res.ok && res.type === 'basic' && !res.redirected")
    expect(SW_SOURCE).toContain("req.method !== 'GET' && req.method !== 'HEAD'")
  })

  it('manages only its own tada-companion-* caches by explicit name', () => {
    expect(SW_SOURCE).toContain(
      ".filter((k) => k.startsWith('tada-companion-') && k !== SHELL_CACHE && k !== RUNTIME_CACHE)",
    )
    const matchLines = codeLines(SW_SOURCE).filter((l) => l.includes('caches.match('))
    expect(matchLines.length).toBeGreaterThan(0)
    for (const l of matchLines) expect(l).toContain('cacheName')
  })
})

describe('public/webapp/manifest.webmanifest — install posture', () => {
  it('is anchored entirely at the app base (start_url, scope, id)', () => {
    expect(MANIFEST.start_url).toBe(WEBAPP_APP_BASE)
    expect(MANIFEST.scope).toBe(WEBAPP_APP_BASE)
    expect(MANIFEST.id).toBe(WEBAPP_APP_BASE)
  })

  it('every icon rides the app prefix; the files exist on disk', () => {
    expect(MANIFEST.icons.length).toBeGreaterThan(0)
    for (const icon of MANIFEST.icons) {
      expect(icon.src.startsWith(WEBAPP_APP_BASE)).toBe(true)
      const rel = icon.src.slice(WEBAPP_APP_BASE.length)
      expect(readFileSync(path.join(WEB_ROOT, 'public', rel)).byteLength).toBeGreaterThan(200)
    }
  })

  it('carries no capture surfaces: no share_target, no shortcuts (viewer-only v1)', () => {
    expect(MANIFEST.share_target).toBeUndefined()
    expect(MANIFEST.shortcuts).toBeUndefined()
    // the legacy PWA manifest keeps its share target for the phone
    const legacy = JSON.parse(readFileSync(path.join(WEB_ROOT, 'public', 'manifest.webmanifest'), 'utf8')) as {
      share_target?: unknown
    }
    expect(legacy.share_target).toBeDefined()
  })
})

describe('sw-register — one-origin hygiene helpers', () => {
  const ORIGIN = 'https://memogarden.example'
  const ourScope = `${ORIGIN}/apps/tada/`

  it('a broader scope covers our prefix without being exactly it', () => {
    expect(isBroaderScope(`${ORIGIN}/`, ourScope)).toBe(true)
    expect(isBroaderScope(ourScope, ourScope)).toBe(false)
    expect(isBroaderScope(`${ORIGIN}/apps/tada/sub/`, ourScope)).toBe(false)
    expect(isBroaderScope('https://other.example/', ourScope)).toBe(false)
    expect(isBroaderScope('garbage', ourScope)).toBe(false)
  })

  it('eviction eligibility carries OUR script, never a foreign one', () => {
    expect(isOurWorkerScript(`${ORIGIN}/sw.js`, ourScope)).toBe(true) // legacy root
    expect(isOurWorkerScript(`${ORIGIN}/apps/tada/sw.js`, ourScope)).toBe(true)
    expect(isOurWorkerScript(`${ORIGIN}/apps/readly/sw.js`, ourScope)).toBe(false)
    expect(isOurWorkerScript(`${ORIGIN}/platform-worker.js`, ourScope)).toBe(false)
    expect(isOurWorkerScript(null, ourScope)).toBe(false)
  })
})
