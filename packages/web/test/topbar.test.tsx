/**
 * Fast stand-ins for the pinned-topbar browser e2e (152787c).
 *
 * jsdom has no layout engine: it cannot prove the bar sticks to the viewport
 * top, that day heads pin just below it, or that they release at their group's
 * end — those claims need the sandboxed-browser check (see .notes/project.md,
 * "pinned phone topbar"). What this file CAN hold:
 *
 *   1. the --topbar-h wiring — App must publish the topbar's height and keep
 *      it current; sticky day heads and jump-to-day scroll-margin consume it,
 *   2. the load-bearing CSS invariants — including the overflow-x:hidden →
 *      overflow-y:auto gotcha that once silently disabled day-head stickiness.
 *
 * If either guard fails, fix it AND re-run the browser check before trusting
 * the pinned behavior again.
 */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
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
  },
}))

const apiMock = vi.mocked(api)

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

/* --- 1. the --topbar-h wiring --- */

/** Captures what App registers, so tests can fire the observer by hand. */
const roLog: { fire: () => void; observed: Element[]; disconnected: boolean }[] = []
class CapturingResizeObserver {
  fire: () => void
  observed: Element[] = []
  disconnected = false
  constructor(cb: () => void) {
    this.fire = cb
    roLog.push(this)
  }
  observe(el: Element): void {
    this.observed.push(el)
  }
  unobserve(): void {}
  disconnect(): void {
    this.disconnected = true
  }
}

describe('--topbar-h wiring (stand-in: browser e2e owns real layout)', () => {
  const originalRO = globalThis.ResizeObserver

  afterEach(() => {
    cleanup()
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalRO
    document.documentElement.style.removeProperty('--topbar-h')
  })

  it('publishes the topbar height up front, watches the bar, tracks resizes, and stops on unmount', () => {
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = CapturingResizeObserver
    apiMock.listFloating.mockResolvedValue({ type: 'floating', items: [] })
    apiMock.listDay.mockResolvedValue({ type: 'day', day: { scheduled: [], occurrences: [], done: [] } })

    const { unmount } = render(withClient(<App />))

    const bar = document.querySelector('.topbar') as HTMLElement
    expect(bar).not.toBeNull()
    // published synchronously on mount, before any observer fires
    expect(document.documentElement.style.getPropertyValue('--topbar-h')).toBe(`${bar.offsetHeight}px`)
    // the bar's own observer — other parts of the tree (dnd-kit) may create
    // their own ResizeObservers during mount, so don't assume ours is first
    const mine = roLog.find((ro) => ro.observed.includes(bar))
    expect(mine, 'App must observe the .topbar element itself').toBeDefined()

    // a height change flows through the observer into the variable —
    // jsdom reports offsetHeight 0, so fake the layout the browser would do
    Object.defineProperty(bar, 'offsetHeight', { configurable: true, value: 83 })
    mine!.fire()
    expect(document.documentElement.style.getPropertyValue('--topbar-h')).toBe('83px')

    unmount()
    expect(mine!.disconnected).toBe(true)
  })
})

/* --- 2. the load-bearing CSS invariants (source-level: jsdom can't render them) --- */

describe('phone layout css invariants (stand-in: browser e2e owns sticky geometry)', () => {
  const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'styles.css'), 'utf8')
  // the phone block is the last section of the file
  const phone = css.slice(css.lastIndexOf('@media (max-width: 720px)'))
  const rule = (selector: string): string => {
    const m = phone.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))
    expect(m, `expected a ${selector} rule in the phone block`).not.toBeNull()
    return m![1]
  }

  it('pins the topbar to the viewport on phone', () => {
    expect(rule('\\.topbar')).toMatch(/position:\s*sticky/)
  })

  it('keeps .tl-scroll a non-scroll-container — overflow-x here would silently disable day-head stickiness', () => {
    // with overflow-x hidden (or scroll/auto), overflow-y: visible computes to
    // auto and .tl-scroll becomes an inert scroll container: sticky day heads
    // stick inside a box that never scrolls. This exact regression shipped
    // once — keep the whole property shorthand visible, no per-axis overflow.
    const body = rule('\\.tl-scroll')
    expect(body).toMatch(/overflow:\s*visible/)
    expect(body).not.toMatch(/overflow-[xy]/)
  })

  it('offsets sticky day heads and jump-to-day below the pinned bar via --topbar-h', () => {
    expect(rule('\\.tl-dayhead')).toMatch(/var\(--topbar-h/)
    expect(rule('\\.tl-day')).toMatch(/scroll-margin-top:[^;]*var\(--topbar-h/)
  })

  it('never shrinks the left button group — no min-width: 0, or its buttons slide under the search', () => {
    // the 2026-10-16 overlap regression: with min-width:0 the left track could
    // shrink below the group's intrinsic width and the search column painted
    // over the 🔔/⟳ buttons on every window narrower than ~1400px
    expect(css).toMatch(/\.topbar-left \{[^}]*\}/)
    expect(css.match(/\.topbar-left \{([^}]*)\}/)![1]).not.toMatch(/min-width:\s*0/)
  })

  it('wraps the search to its own row on narrow desktop where one line cannot fit', () => {
    expect(css).toMatch(/@media \(min-width: 721px\) and \(max-width: 810px\) \{[\s\S]*?\.topbar \{ grid-template-columns: 1fr auto; \}/)
    expect(css).toMatch(/@media \(min-width: 721px\) and \(max-width: 810px\) \{[\s\S]*?\.topbar \.searchbar \{ grid-column: 1 \/ -1; grid-row: 2; \}/)
  })
})
