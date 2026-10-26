import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item } from '@tada/core'
import App from '../src/App.js'
import { api } from '../src/lib/api.js'
import { reloadIntoUpdate, resetUpdateWatch, setUpdateHandler, watchForAppUpdates } from '../src/lib/update.js'

// reload is a real navigation the browser owns — mock it out (jsdom's
// location is unforgeable) and keep the real detection fns
vi.mock('../src/lib/update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/update.js')>()),
  reloadIntoUpdate: vi.fn(),
}))
const reloadMock = vi.mocked(reloadIntoUpdate)

vi.mock('../src/lib/api.js', () => ({
  api: {
    listFloating: vi.fn(),
    listDay: vi.fn(),
    add: vi.fn(),
    done: vi.fn(),
    focus: vi.fn(),
    unschedule: vi.fn(),
    schedule: vi.fn(),
    cancel: vi.fn(),
    defer: vi.fn(),
    show: vi.fn(),
    review: vi.fn(),
    search: vi.fn(),
    chains: vi.fn(),
    followon: vi.fn(),
  },
}))
const apiMock = vi.mocked(api)

/** A served-shell HTML with the given hashed asset refs (the build fingerprint). */
const shell = (js: string, css: string) =>
  `<!doctype html><html><head><link rel="stylesheet" href="${css}"></head><body><script type="module" src="${js}"></script></body></html>`

const RUNNING_JS = '/assets/index-running.js'
const RUNNING_CSS = '/assets/index-running.css'
const RUNNING_BUILD = shell(RUNNING_JS, RUNNING_CSS)

function serve(html: string | Error, ok = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (html instanceof Error) throw html
      return new Response(html, { status: ok ? 200 : 503 })
    }),
  )
}

/** Make the jsdom document look like the app shell pulled RUNNING_JS/CSS —
 *  wiping head and body first so leftovers can't skew the fingerprint. */
function dressDocument() {
  document.head.innerHTML = `<link rel="stylesheet" href="${RUNNING_CSS}">`
  document.body.innerHTML = ''
  const script = document.createElement('script')
  script.src = RUNNING_JS
  document.body.appendChild(script)
}

/** Plant a fake serviceWorker container; returns the controllerchange trigger. */
function stubSW(controller: unknown) {
  const listeners = new Map<string, (e?: unknown) => void>()
  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      controller,
      addEventListener: (type: string, fn: (e?: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    },
    configurable: true,
  })
  return () => listeners.get('controllerchange')?.()
}

function unstubSW() {
  delete (navigator as unknown as Record<string, unknown>).serviceWorker
}

function fireFocus() {
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
}

/** Watches live across tests would cross-fire into each other's handlers —
 *  every watch goes through here and afterEach detaches them all. */
const watches: Array<() => void> = []
const watch = () => {
  const cleanup = watchForAppUpdates()
  watches.push(cleanup)
  return cleanup
}

beforeEach(() => {
  vi.clearAllMocks()
  resetUpdateWatch()
  dressDocument()
  apiMock.listFloating.mockResolvedValue({ type: 'floating', date: '2026-10-26', items: [] })
  apiMock.chains.mockResolvedValue({ type: 'chains', counts: {} })
  apiMock.listDay.mockImplementation(async (date: string) => ({
    type: 'day',
    date,
    day: { date, scheduled: [], deferred: [], occurrences: [], done: [] },
  }))
})

afterEach(() => {
  for (const cleanup of watches) cleanup()
  watches.length = 0
  vi.unstubAllGlobals()
  setUpdateHandler(null)
  document.head.innerHTML = ''
})

describe('checkServedBuild via watchForAppUpdates', () => {
  it('a different served build notifies once; the same build stays notified', async () => {
    serve(shell('/assets/index-new.js', '/assets/index-new.css'))
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    fireFocus()
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1))
    fireFocus()
    await act(async () => {})
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('an identical served build is not an update', async () => {
    serve(RUNNING_BUILD)
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    fireFocus()
    await act(async () => {})
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('a served page without asset refs (dead-session login HTML) stays silent', async () => {
    serve('<!doctype html><html><head><title>Access login</title></head><body></body></html>')
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    fireFocus()
    await act(async () => {})
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('offline and error answers are silent, never thrown', async () => {
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    serve(new Error('Failed to fetch'))
    fireFocus()
    serve('<html></html>', false)
    fireFocus()
    await act(async () => {})
    expect(onUpdate).not.toHaveBeenCalled()
  })

  it('a different build re-notifies after a notified one (dismissal is per-build)', async () => {
    serve(shell('/assets/index-a.js', '/assets/index-a.css'))
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    fireFocus()
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1))
    serve(shell('/assets/index-b.js', '/assets/index-b.css'))
    fireFocus()
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2))
  })

  it('the returned cleanup detaches the triggers', async () => {
    const fetchSpy = vi.fn(async () => new Response(RUNNING_BUILD))
    vi.stubGlobal('fetch', fetchSpy)
    const cleanup = watch()
    cleanup()
    fireFocus()
    await act(async () => {})
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('controllerchange trigger', () => {
  it('a swap on a page that already had a controller notifies', async () => {
    const fireControllerChange = stubSW({})
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    act(() => fireControllerChange())
    expect(onUpdate).toHaveBeenCalledTimes(1)
    unstubSW()
  })

  it('the first claim (page booted SW-less) is not an update', async () => {
    const fireControllerChange = stubSW(null)
    const onUpdate = vi.fn()
    setUpdateHandler(onUpdate)
    watch()
    act(() => fireControllerChange())
    expect(onUpdate).not.toHaveBeenCalled()
    unstubSW()
  })
})

describe('the update banner (§10.44)', () => {
  function withClient(ui: React.ReactElement) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
  }

  it('appears on a served build change, reload is the mock, dismiss hides it — and a NEWER build re-notifies', async () => {
    serve(shell('/assets/index-deployed.js', '/assets/index-deployed.css'))
    render(withClient(<App />))
    fireFocus()
    await screen.findByText('new version deployed')
    fireEvent.click(screen.getByRole('button', { name: 'reload' }))
    expect(reloadMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'dismiss update notice' }))
    await waitFor(() => expect(screen.queryByText('new version deployed')).toBeNull())
    fireFocus() // same build — stays dismissed
    await act(async () => {})
    expect(screen.queryByText('new version deployed')).toBeNull()
    serve(shell('/assets/index-deployed-2.js', '/assets/index-deployed-2.css'))
    fireFocus()
    await screen.findByText('new version deployed')
  })

  it('a makeItem-shaped store change does not trip it — only the build fingerprint counts', async () => {
    serve(RUNNING_BUILD)
    render(withClient(<App />))
    apiMock.listFloating.mockResolvedValue({
      type: 'floating',
      date: '2026-10-26',
      items: [{ uid: 'x', kind: 'task', title: 'fresh item', status: 'confirmed', tags: [] } as unknown as Item],
    })
    fireFocus()
    await act(async () => {})
    expect(screen.queryByText('new version deployed')).toBeNull()
  })
})
