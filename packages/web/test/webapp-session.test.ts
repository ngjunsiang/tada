/** The companion webapp's BFF session lane (slice 5.1b decision 16, readly
 *  pattern): cookie double-submit, the auth-death probe semantics, the
 *  sign-in surface, and the lane dispatch (PWA /health posture untouched —
 *  session.test.ts pins that lane; these tests flip the webapp gate). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import {
  AUTH_SESSION_PATH,
  CSRF_COOKIE,
  authSessionDead,
  bffIntrospect,
  bffLogin,
  bffSessionDead,
  cachedCsrfToken,
  raiseSessionDead,
  readCsrfCookie,
  resetSessionWatch,
  setCachedCsrfToken,
  setSessionExpiredHandler,
  signInToSync,
  watchForAuthDeath,
} from '../src/lib/session.js'

/** watchForAuthDeath is fire-and-forget; await its internal probe. */
function watchForAuthDeathAsync(err: unknown): Promise<void> {
  watchForAuthDeath(err)
  return new Promise((r) => setTimeout(r, 20))
}

function jsonResponse(status: number, body: unknown, type = 'default'): Response {
  return { status, type, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response
}

/** An edge-wall answer the probe must refuse to judge (not 401, not ours). */
const opaqueProbe = { status: 0, type: 'opaqueredirect' } as unknown as Response

beforeEach(() => {
  resetSessionWatch()
  setWebappModeForTests(true)
  document.cookie = `${CSRF_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT` // clear
})

afterEach(() => {
  vi.unstubAllGlobals()
  setWebappModeForTests(null)
  resetSessionWatch()
})

describe('readCsrfCookie — the JS-readable half of the double submit', () => {
  it('exact-name match only; neighbors never win', () => {
    expect(readCsrfCookie('other_mg_app_csrf=abc; mg_app_csrf=tok123')).toBe('tok123')
    expect(readCsrfCookie('mg_app_csrf2=abc')).toBeNull()
    expect(readCsrfCookie('')).toBeNull()
    expect(readCsrfCookie('mg_app_csrf=')).toBeNull() // empty value = absent
  })

  it('best-effort percent-decoding; malformed escapes are absent, not crashes', () => {
    expect(readCsrfCookie('mg_app_csrf=tok%20with%20space')).toBe('tok with space')
    expect(readCsrfCookie('mg_app_csrf=%zz')).toBeNull()
  })
})

describe('bffSessionDead — 401 is a verdict; everything else is not', () => {
  it('401 from /auth/session: dead', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(AUTH_SESSION_PATH)
      return jsonResponse(401, { error: { code: 'missing_auth' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    // concurrent callers share ONE probe (N failing queries must not fire N
    // probes); the lane dispatch (authSessionDead) routes into the same one
    const [viaDispatch, direct] = await Promise.all([authSessionDead(), bffSessionDead()])
    expect(viaDispatch).toBe(true)
    expect(direct).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1) // the shared probe de-dupes
  })

  it('network TypeError: outage, NOT death — never demand a login offline', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down')
      }),
    )
    expect(await bffSessionDead()).toBe(false)
  })

  it('200, 403, 5xx, and edge walls are not session verdicts', async () => {
    for (const answer of [jsonResponse(200, { user: {}, csrf_token: 't' }), jsonResponse(403, {}), jsonResponse(502, {}), opaqueProbe]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => answer),
      )
      expect(await bffSessionDead()).toBe(false)
      vi.unstubAllGlobals()
    }
  })
})

describe('lane dispatch — webapp probes /auth/session, never /health', () => {
  it('authSessionDead in webapp mode hits the origin-root BFF path', async () => {
    const seen: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        seen.push(String(input))
        return jsonResponse(401, {})
      }),
    )
    expect(await authSessionDead()).toBe(true)
    expect(seen).toEqual([AUTH_SESSION_PATH])
  })
})

describe('watchForAuthDeath + the banner handler (webapp lane)', () => {
  it('a network death that probes dead raises the handler — no navigation', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(AUTH_SESSION_PATH) // the webapp probe
      return jsonResponse(401, {})
    })
    vi.stubGlobal('fetch', fetchMock)
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)
    await watchForAuthDeathAsync(new TypeError('Failed to fetch'))
    await vi.waitFor(() => expect(onExpired).toHaveBeenCalled())
  })

  it('an outage (probe unreachable) keeps the pause quiet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down')
      }),
    )
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)
    await watchForAuthDeathAsync(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 30))
    expect(onExpired).not.toHaveBeenCalled()
  })

  it('an explicit 401 raises immediately via raiseSessionDead — no probe', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('the probe must never fire on an explicit 401')
      }),
    )
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)
    raiseSessionDead()
    expect(onExpired).toHaveBeenCalledTimes(1)
  })

  it('signInToSync in the webapp raises the panel handler; never navigates', () => {
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)
    signInToSync()
    expect(onExpired).toHaveBeenCalledTimes(1)
  })
})

describe('bffLogin + bffIntrospect — the sign-in surface', () => {
  it('login posts credentials to /auth/session and caches the csrf token', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ url: String(input), init })
        return jsonResponse(200, { message: 'Logged in', user: { id: 'usr_1', username: 'operator' }, csrf_token: 'tok-1' })
      }),
    )
    const info = await bffLogin('operator', 'hunter2')
    expect(info.user.username).toBe('operator')
    expect(seen[0].url).toBe(AUTH_SESSION_PATH)
    expect(seen[0].init?.method).toBe('POST')
    expect(JSON.parse(String(seen[0].init?.body))).toEqual({ username: 'operator', password: 'hunter2' })
    expect(cachedCsrfToken()).toBe('tok-1')
  })

  it('bad credentials: 401 → the exact "Invalid username or password." ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(401, { error: { message: 'Invalid username or password' } })),
    )
    await expect(bffLogin('operator', 'wrong')).rejects.toMatchObject({ status: 401, message: 'Invalid username or password.' })
  })

  it('introspect refreshes the rolling csrf cache', async () => {
    setCachedCsrfToken(null)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { user: { id: 'usr_1', username: 'operator' }, csrf_token: 'tok-2' })),
    )
    await bffIntrospect()
    expect(cachedCsrfToken()).toBe('tok-2')
  })

  it('a dead session at introspect: 401 propagates as the session_dead ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(401, {})),
    )
    await expect(bffIntrospect()).rejects.toMatchObject({ status: 401, code: 'session_dead' })
  })
})
