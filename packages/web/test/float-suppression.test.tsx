/**
 * The overlay-layering fix (2026-12-28): tada's z assignment lives in the
 * named --z-* scale (components/ui/tokens.css), the "jump to now" pill
 * retires while a blocking surface is up, and a crashed phone detail card
 * renders as a real dialog.
 *
 * jsdom has no cascade or layout: it cannot prove the pill hides (that's the
 * [data-float-hidden] rule's job — asserted at source level below) or that
 * scrims paint over what they should. What this file CAN hold:
 *
 *   1. the suppression wiring — App flips data-float-hidden on <html> for
 *      every blocking state (pick mode, a phone stack modal, the §10.74
 *      confirm) and removes it the instant the state clears, at the REAL
 *      seams (openPick/openDetail/confirmBlockedDone → the handlers App
 *      registers, the real local replica),
 *   2. the load-bearing CSS invariants — every z-index takes a named token,
 *      the suppression rule exists, the scale orders the surfaces the fix
 *      depends on,
 *   3. the ErrorBoundary skins — the overlay variant renders the scrim shell
 *      + detail-card; the base variant stays an in-flow positioned card.
 */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from '../src/App.js'
import { api } from '../src/lib/api.js'
import { openDetail } from '../src/lib/detail.js'
import { openPick } from '../src/lib/pick.js'
import { confirmBlockedDone } from '../src/lib/confirm.js'
import { ErrorBoundary } from '../src/components/ErrorBoundary.js'
import { freshReplica, makeItem } from './replica.js'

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

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

const hidden = (): string | null => document.documentElement.getAttribute('data-float-hidden')

afterEach(() => {
  cleanup()
  // the suppression effect's own cleanup removes the attribute on unmount;
  // assert the convention so a leaked attribute can't poison the next test
  expect(hidden()).toBeNull()
})

/* --- 1. the suppression wiring (jsdom is the phone layout: matchMedia false
   on both queries, so stack panels render as the blocking modals) --- */

describe('data-float-hidden follows the blocking states', () => {
  it('pick mode retires the pill; cancel returns it', async () => {
    await freshReplica()
    render(withClient(<App />))
    expect(hidden()).toBeNull()

    act(() => openPick({ direction: 'predecessor', fixedUid: 'x', fixedTitle: 'the source' }))
    // keyed on the banner text, not role="status" — a sync-lane error chip
    // (same role) may land mid-test from App's background probes
    expect(screen.getByText('pick what "the source" follows on from')).toBeDefined()
    expect(hidden()).toBe('1')

    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    expect(hidden()).toBeNull()
  })

  it('a stack modal retires the pill; closing the card returns it', async () => {
    const item = makeItem()
    await freshReplica({ items: [item] })
    render(withClient(<App />))
    expect(hidden()).toBeNull()

    act(() => openDetail(item.uid))
    // the detail card came up from the real local replica (generous timeout:
    // the lazy ItemDetail chunk + hydration race under full-suite load)
    await screen.findByRole('button', { name: 'close' }, { timeout: 10_000 })
    expect(hidden()).toBe('1')

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'close' })).toBeNull())
    expect(hidden()).toBeNull()
  })

  it('the §10.74 blocked-done confirm retires the pill; dismissing returns it', async () => {
    await freshReplica()
    render(withClient(<App />))
    expect(hidden()).toBeNull()

    act(() => {
      void confirmBlockedDone({ title: 'the follow-on', predecessor: 'the open one' })
    })
    expect(screen.getByText('Mark it done anyway?')).toBeDefined()
    expect(hidden()).toBe('1')

    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    expect(hidden()).toBeNull()
  })
})

/* --- 2. the load-bearing CSS invariants (source-level: jsdom can't cascade) --- */

describe('layering css invariants (source-level)', () => {
  const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
  const css = readFileSync(path.join(srcDir, 'styles.css'), 'utf8')
  const tokens = readFileSync(path.join(srcDir, 'components', 'ui', 'tokens.css'), 'utf8')

  it('every z-index in styles.css takes a named --z-* token — no bare integers', () => {
    const decls = css.match(/z-index:\s*[^;}]+/g) ?? []
    expect(decls.length).toBeGreaterThanOrEqual(12)
    for (const decl of decls) {
      expect(decl, `"${decl}" must use var(--z-…)`).toMatch(/^z-index:\s*var\(--z-[\w-]+\)$/)
    }
  })

  it('the suppression rule retires the pill (covers the phone-fixed and desktop-absolute variants)', () => {
    expect(css).toMatch(/\[data-float-hidden\] \.tl-nowpill\s*\{[^}]*display:\s*none/)
  })

  it('the scale orders the surfaces the fix depends on', () => {
    const z = (name: string): number => {
      const m = tokens.match(new RegExp(`--z-${name}:\\s*(\\d+)`))
      expect(m, `--z-${name} must exist in tokens.css`).not.toBeNull()
      return Number(m![1])
    }
    // day heads < drag ghost < pill < topbar < sheets < modals < the §10.74
    // confirm < the banner rail < auth < toast (toast wins all)
    expect(z('dayhead')).toBeLessThan(z('drag'))
    expect(z('drag')).toBeLessThan(z('float-chip'))
    expect(z('float-chip')).toBeLessThan(z('topbar'))
    expect(z('topbar')).toBeLessThan(z('sheet'))
    expect(z('sheet')).toBeLessThan(z('modal'))
    expect(z('modal')).toBeLessThan(z('modal-top'))
    expect(z('modal-top')).toBeLessThan(z('banner'))
    expect(z('banner')).toBeLessThan(z('banner-urgent'))
    expect(z('banner-urgent')).toBeLessThan(z('toast'))
  })
})

/* --- 3. the ErrorBoundary skins --- */

/** A child that always throws — the lazy-chunk-load / render-crash stand-in. */
function Broken(): never {
  throw new Error('chunk failed to load')
}

describe('ErrorBoundary skins', () => {
  it('the overlay variant renders the scrim shell + detail-card, its × closes', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const onClose = vi.fn()
      render(
        <ErrorBoundary label="item" overlay onClose={onClose}>
          <Broken />
        </ErrorBoundary>,
      )
      const shell = document.querySelector('.error-boundary--overlay')
      expect(shell).not.toBeNull()
      expect(shell!.getAttribute('role')).toBe('alert')
      expect(shell!.querySelector('.detail-card.error-boundary-card')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'close' }))
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('the base variant stays an in-flow positioned card (no scrim shell)', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      render(
        <ErrorBoundary>
          <Broken />
        </ErrorBoundary>,
      )
      expect(document.querySelector('.error-boundary--overlay')).toBeNull()
      expect(document.querySelector('.error-boundary:not(.error-boundary--overlay)')).not.toBeNull()
    } finally {
      errSpy.mockRestore()
    }
  })
})
