import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACCESS_LOGIN_URL,
  authSessionDead,
  looksLikeAuthRedirect,
  resetSessionWatch,
  setSessionExpiredHandler,
  watchForAuthDeath,
} from '../src/lib/session.js'
import { api } from '../src/lib/api.js'

/** A dead-Access-session probe answer: status 0 + opaqueredirect type. The
 *  real Response can't be constructed with status 0, so the stub fakes the
 *  two fields the probe reads. */
const opaqueProbe = { status: 0, type: 'opaqueredirect' } as unknown as Response
const healthyProbe = {
  status: 200,
  type: 'default',
  ok: true,
  json: async () => ({ ok: true, result: { type: 'floating', date: '2026-10-21', items: [] } }),
} as unknown as Response

function stubFetch(health: unknown, cmdThrows = true) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/cmd' && (init?.method ?? '') === 'POST') {
      if (cmdThrows) throw new TypeError('Failed to fetch')
      return healthyProbe as unknown as Response
    }
    if (url === '/health') return health as unknown as Response
    throw new TypeError('unexpected fetch ' + url)
  })
}

beforeEach(() => {
  resetSessionWatch()
  sessionStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetSessionWatch()
})

describe('looksLikeAuthRedirect', () => {
  it('the opaque-redirect signature is the auth redirect; real answers are not', () => {
    expect(looksLikeAuthRedirect(0, 'opaqueredirect')).toBe(true)
    expect(looksLikeAuthRedirect(0, 'cors')).toBe(true)
    expect(looksLikeAuthRedirect(200, 'default')).toBe(false)
    expect(looksLikeAuthRedirect(401, 'default')).toBe(false)
  })
})

describe('ACCESS_LOGIN_URL (§10.36 v3)', () => {
  // Source-level stand-in (same approach as topbar.test.tsx): the real
  // dead-session navigation was e2e-verified 2026-10-22 against a mock Access
  // edge; these guard the invariants that rig isn't running in CI.
  const sw = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js'),
    'utf8',
  )

  it('is baked into the service worker byte-for-byte (keep in sync)', () => {
    expect(sw).toContain(ACCESS_LOGIN_URL)
  })

  it('targets the APP-domain Access login (kid + redirect back) — the team form loops since 2026-11-03', () => {
    // §10.52: the kid-only TEAM-domain login began 302-ing straight back to
    // the app root, looping the synthetic redirect (ERR_TOO_MANY_REDIRECTS).
    // The app-domain form renders credentialless and rides the /cdn-cgi/*
    // pass-through — pin its exact shape.
    expect(ACCESS_LOGIN_URL).toMatch(
      /^https:\/\/tada\.ngjunsiang\.me\/cdn-cgi\/access\/login\/tada\.ngjunsiang\.me\?kid=[0-9a-f]{64}&redirect_url=%2F$/,
    )
  })

  it('sw answers the auth signature with a synthetic redirect, not a throw', () => {
    expect(sw).toMatch(/const VERSION = 'v10'/)
    expect(sw).toContain('Response.redirect(ACCESS_LOGIN')
    expect(sw).not.toContain("throw new Error('auth-required')")
  })

  it('sw lets /cdn-cgi/* through BEFORE intercepting navigations (the login round-trip)', () => {
    // Access completes a login on the app domain (/cdn-cgi/access/*, Set-Cookie
    // + 302 — set_authorized through the v8 era, authorized after Cloudflare's
    // 2026-11-03 flow move; the prefix pass-through covers either).
    // Intercepting that hop misreads its redirect as the dead-session
    // signature and re-bounces to the login — the 2026-10-30
    // ERR_TOO_MANY_REDIRECTS loop. The pass-through must exist and must be
    // consulted before the navigate branch answers anything.
    const pass = sw.indexOf("startsWith('/cdn-cgi/')")
    expect(pass).toBeGreaterThan(-1)
    expect(pass).toBeLessThan(sw.indexOf("req.mode === 'navigate'"))
  })
})

describe('manifest share_target (§10.43)', () => {
  // Source-level guard: the WebAPK pipeline consumes exactly this file (SW-
  // intercepted), and a member it drops is a feature the phone never gets —
  // the §10.39 shortcut saga's least visible failure mode.
  const manifest = JSON.parse(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'manifest.webmanifest'), 'utf8'),
  )

  it('targets the launcher add view with the shared text as the only param', () => {
    expect(manifest.share_target).toEqual({ action: '/add', method: 'GET', params: { text: 'text' } })
  })

  it('keeps the launcher shortcut pointed at /add alongside it', () => {
    expect(manifest.shortcuts[0].url).toBe('/add')
  })
})

describe('monochrome notification icon (§10.64)', () => {
  // Android renders the notification/status-bar small icon through its alpha
  // channel only (tinted white) — a color icon's silhouette is a blank box.
  // The manifest's purpose:"monochrome" entries are what the WebAPK mint
  // bakes as the small icon; the push badge carries the same glyph for
  // contexts that honor badge.
  const sw = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js'),
    'utf8',
  )
  const manifest = JSON.parse(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'manifest.webmanifest'), 'utf8'),
  )
  const manifestIcons: Array<{ src: string; sizes: string; purpose?: string }> = manifest.icons
  const mono = manifestIcons.filter((i) => i.purpose === 'monochrome')

  it('manifest declares monochrome icons at both sizes', () => {
    expect(mono.map((i) => `${i.src} ${i.sizes}`).sort()).toEqual([
      '/icons/monochrome-192.png 192x192',
      '/icons/monochrome-512.png 512x512',
    ])
  })

  it('the declared monochrome files exist on disk (a mint 404 is a silent white box)', () => {
    for (const i of mono) {
      const p = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', i.src)
      expect(readFileSync(p).byteLength).toBeGreaterThan(200)
    }
  })

  it('the push badge is the monochrome glyph; the large icon stays the color mark', () => {
    expect(sw).toContain("badge: '/icons/monochrome-192.png'")
    expect(sw).toContain("icon: '/icons/icon-192.png'")
  })

  it('the precache carries the new icons (Rule 2 rides the VERSION bump)', () => {
    expect(sw).toContain("'/icons/monochrome-192.png'")
    expect(sw).toContain("'/icons/monochrome-512.png'")
  })
})

describe('watchForAuthDeath (§10.36)', () => {
  it('dead session: raises the banner handler and records the redirect attempt', async () => {
    const fetchMock = stubFetch(opaqueProbe)
    vi.stubGlobal('fetch', fetchMock)
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)

    expect(authSessionDead()).toBeInstanceOf(Promise)
    api.listFloating().catch(() => {}) // network death through the real post()
    await vi.waitFor(() => expect(onExpired).toHaveBeenCalled())
    const at = Number(sessionStorage.getItem('tada.reauth.at'))
    expect(at).toBeGreaterThan(Date.now() - 60_000) // redirect was initiated
  })

  it('healthy probe (localhost / server fine): no banner, no redirect', async () => {
    const fetchMock = stubFetch(healthyProbe)
    vi.stubGlobal('fetch', fetchMock)
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)

    api.listFloating().catch(() => {})
    await new Promise((r) => setTimeout(r, 30))
    expect(onExpired).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('tada.reauth.at')).toBeNull()
  })

  it('probe fails outright (server unreachable): not a session problem', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('network down')
    })
    vi.stubGlobal('fetch', fetchMock)
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)

    api.listFloating().catch(() => {})
    await new Promise((r) => setTimeout(r, 30))
    expect(onExpired).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('tada.reauth.at')).toBeNull()
  })

  it('guard window: a recent attempt suppresses the redirect, banner still fires', async () => {
    const preset = Date.now()
    sessionStorage.setItem('tada.reauth.at', String(preset))
    const fetchMock = stubFetch(opaqueProbe)
    vi.stubGlobal('fetch', fetchMock)
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)

    api.listFloating().catch(() => {})
    await vi.waitFor(() => expect(onExpired).toHaveBeenCalled())
    // the recorded attempt timestamp was NOT overwritten → no second redirect
    expect(Number(sessionStorage.getItem('tada.reauth.at'))).toBe(preset)
  })

  it('app-layer errors (not fetch deaths) are ignored', async () => {
    const fetchMock = stubFetch(opaqueProbe, false)
    vi.stubGlobal('fetch', fetchMock)
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)

    // the /cmd call succeeds → an ApiError surfaces later; no auth watch runs
    const res = await api.listFloating()
    expect(res.type).toBe('floating')
    await new Promise((r) => setTimeout(r, 20))
    expect(onExpired).not.toHaveBeenCalled()
  })
})
