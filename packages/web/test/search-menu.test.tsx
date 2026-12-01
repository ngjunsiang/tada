/**
 * The phone hamburger menu (§10.47): below 720px search leaves the topbar's
 * middle column — which pinched the bar and had no dropdown room — for a ☰
 * sheet pinned just below the bar. jsdom owns the behavior here (which
 * control renders at each width, open/close paths, live results, closing on
 * commit); the pinned-below-bar geometry is held as a source-level CSS
 * invariant and by the browser check on deploy.
 */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from '../src/App.js'
import { api } from '../src/lib/api.js'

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
  },
}))

/* PushButton's async probe otherwise resolves after act and warns */
vi.mock('../src/lib/push.js', () => ({
  pushState: vi.fn().mockResolvedValue('unsupported'),
  heartbeatPush: vi.fn().mockResolvedValue(undefined),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
}))

const apiMock = vi.mocked(api)

/* --- a controllable 720px breakpoint (jsdom's matchMedia never fires) --- */

let phoneNarrow = false
const mqListeners = new Set<(e: { matches: boolean }) => void>()

function installFakeMatchMedia(): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(max-width: 720px)' ? phoneNarrow : !phoneNarrow,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: (_type: string, l: (e: { matches: boolean }) => void) => mqListeners.add(l),
      removeEventListener: (_type: string, l: (e: { matches: boolean }) => void) => mqListeners.delete(l),
      dispatchEvent: vi.fn(() => false),
    })),
  )
}

beforeEach(() => {
  phoneNarrow = false
  mqListeners.clear()
  installFakeMatchMedia()
  apiMock.listFloating.mockResolvedValue({ type: 'floating', items: [] })
  apiMock.listDay.mockResolvedValue({ type: 'day', day: { scheduled: [], deferred: [], occurrences: [], done: [] } })
  apiMock.search.mockResolvedValue({ type: 'search', hits: [] })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

/** Renders App and settles the mount microtasks (PushButton's probe) inside act. */
async function renderApp() {
  render(withClient(<App />))
  await act(async () => {})
}

const menuBtn = () => screen.getByRole('button', { name: 'menu' })
const menuSheet = () => screen.queryByRole('dialog', { name: 'search menu' })

describe('search lives in the ☰ menu on phone, in the bar above 720px', () => {
  it('phone: no inline searchbar, a ☰ in the bar; tapping it opens the sheet with a focused field', async () => {
    phoneNarrow = true
    await renderApp()

    expect(document.querySelector('.topbar > .searchbar')).toBeNull()
    expect(menuSheet()).toBeNull()

    fireEvent.click(menuBtn())
    const sheet = menuSheet()
    expect(sheet).not.toBeNull()
    const input = within(sheet!).getByLabelText('search') as HTMLInputElement
    expect(document.activeElement).toBe(input)
    // the bar's inline search stays gone while the sheet holds it
    expect(document.querySelector('.topbar > .searchbar')).toBeNull()
  })

  it('phone: typing searches live; committing to "view day" jumps and closes the sheet', async () => {
    phoneNarrow = true
    apiMock.search.mockResolvedValue({
      type: 'search',
      hits: [{ source: 'item', uid: 'u-console', title: 'console cleanup', date: '2026-11-05' }],
    })
    await renderApp()
    fireEvent.click(menuBtn())

    const input = within(menuSheet()!).getByLabelText('search')
    fireEvent.change(input, { target: { value: 'nsole' } })

    // debounced (250ms) live search lands in the flowing results — no dropdown.
    // wait for the rendered row, not just the api call: the state update lags
    // the fetch, and a slow worker loses that race (flake seen 2026-12-01)
    await waitFor(() => expect(within(menuSheet()!).getByText('console cleanup')).not.toBeNull())
    const sheet = menuSheet()
    expect(document.querySelector('.menu-sheet .search-drop--sheet')).not.toBeNull()
    fireEvent.click(within(sheet!).getByRole('button', { name: 'view day' }))

    expect(menuSheet()).toBeNull()
  })

  it('phone: click-outside and a second ☰ tap close it; Escape empties first, closes second', async () => {
    phoneNarrow = true
    await renderApp()

    fireEvent.click(menuBtn())
    expect(menuSheet()).not.toBeNull()
    // tapping the page (not the sheet, not the toggle) puts it away
    fireEvent.mouseDown(document.body)
    expect(menuSheet()).toBeNull()

    // the ☰ toggles
    fireEvent.click(menuBtn())
    expect(menuSheet()).not.toBeNull()
    fireEvent.click(menuBtn())
    expect(menuSheet()).toBeNull()

    // two-step Escape, like the bar skin: text first…
    fireEvent.click(menuBtn())
    const input = within(menuSheet()!).getByLabelText('search') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'velcro' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect((within(menuSheet()!).getByLabelText('search') as HTMLInputElement).value).toBe('')
    expect(menuSheet()).not.toBeNull()
    // …empty field second: the menu itself closes
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(menuSheet()).toBeNull()
  })

  it('wide: the searchbar sits in the topbar and there is no ☰', async () => {
    await renderApp()

    expect(document.querySelector('.topbar .searchbar')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'menu' })).toBeNull()
    expect(menuSheet()).toBeNull()
  })

  it('crossing the breakpoint wide with the sheet open unmounts it', async () => {
    phoneNarrow = true
    await renderApp()
    fireEvent.click(menuBtn())
    expect(menuSheet()).not.toBeNull()

    // the media-query flip is an external-store update: flush inside act
    act(() => {
      phoneNarrow = false
      for (const l of mqListeners) l({ matches: false })
    })
    expect(menuSheet()).toBeNull()
    expect(document.querySelector('.topbar > .searchbar')).not.toBeNull()
  })
})

/* --- source-level CSS invariants (jsdom can't lay out fixed positioning) --- */

describe('menu sheet css invariants', () => {
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const css = readFileSync(path.join(srcDir, 'styles.css'), 'utf8')
  // the phone block is the last section of the file
  const phone = css.slice(css.lastIndexOf('@media (max-width: 720px)'))
  const rule = (selector: string, scope: string = phone): string => {
    const m = scope.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))
    expect(m, `expected a ${selector} rule`).not.toBeNull()
    return m![1]
  }

  it('pins the sheet just below the bar via --topbar-h, inside the viewport', () => {
    const body = rule('\\.menu-sheet')
    expect(body).toMatch(/position:\s*fixed/)
    expect(body).toMatch(/top:[^;]*var\(--topbar-h/)
    expect(body).toMatch(/max-height:[^;]*calc\(100dvh\s*-\s*var\(--topbar-h/)
    expect(body).toMatch(/overflow-y:\s*auto/)
  })

  it('sheet results flow in place — no absolute dropdown inside the sheet', () => {
    expect(rule('\\.search-drop--sheet')).toMatch(/position:\s*static/)
  })

  it('the bar skin keeps its dropdown (desktop search untouched)', () => {
    const base = css.slice(0, css.indexOf('@media (max-width: 720px)'))
    expect(rule('\\.search-drop', base)).toMatch(/position:\s*absolute/)
  })

  it('the field fills the searchbar in both skins — a bare input is only ~20ch wide', () => {
    const base = css.slice(0, css.indexOf('@media (max-width: 720px)'))
    expect(rule('\\.searchbar \\.ui-field', base)).toMatch(/width:\s*100%/)
  })
})
