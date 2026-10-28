/**
 * Theme (§7.6): lib/theme.ts + ThemeToggle.
 *
 * jsdom has no palette engine: it cannot prove the night tokens actually
 * render legible (that's the browser e2e's job — tokens.css is data, not
 * behavior). What this file owns:
 *
 *   1. resolution — day/night are direct; auto reads the system's
 *      prefers-color-scheme and re-resolves LIVE when it flips,
 *   2. write-through — a pick persists to localStorage, lands on
 *      <html data-theme> and the theme-color meta in the same tick,
 *   3. the toggle — cycle order day → night → auto, glyphs, labels,
 *   4. the shell bootstrap — a source-level guard that index.html's
 *      inline pre-paint script keeps its literals in sync with
 *      THEME_COLOR (the session.test.ts convention for baked constants).
 */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ThemeToggle } from '../src/components/ThemeToggle.js'
import {
  getThemeState,
  initTheme,
  resetThemeForTest,
  setThemeChoice,
  THEME_COLOR,
  THEME_KEY,
} from '../src/lib/theme.js'

/* --- a controllable system palette (jsdom's matchMedia never fires) --- */

let systemDark = false
const mqListeners = new Set<(e: { matches: boolean }) => void>()

function installFakeMatchMedia(): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' ? systemDark : false,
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

/** The OS toggles its dark mode: fire every registered listener. */
function flipSystem(dark: boolean): void {
  systemDark = dark
  for (const l of mqListeners) l({ matches: dark })
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
  resetThemeForTest()
  systemDark = false
  mqListeners.clear()
  installFakeMatchMedia()
  document.head.insertAdjacentHTML('beforeend', '<meta name="theme-color" content="#b45309" />')
})

afterEach(() => {
  cleanup()
  document.querySelector('head meta[name="theme-color"]')?.remove()
  vi.unstubAllGlobals()
})

const meta = (): string =>
  document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? ''

/* --- 1+2. resolution & write-through --- */

describe('theme resolution and write-through', () => {
  it('day and night are direct: pick → state, localStorage, <html>, meta, in one tick', () => {
    setThemeChoice('night')
    expect(getThemeState()).toEqual({ choice: 'night', resolved: 'night' })
    expect(document.documentElement.dataset.theme).toBe('night')
    expect(localStorage.getItem(THEME_KEY)).toBe('night')
    expect(meta()).toBe(THEME_COLOR.night)

    setThemeChoice('day')
    expect(getThemeState()).toEqual({ choice: 'day', resolved: 'day' })
    expect(document.documentElement.dataset.theme).toBe('day')
    expect(meta()).toBe(THEME_COLOR.day)
  })

  it('auto resolves from the system and follows it live, only while subscribed', () => {
    const stop = initTheme()
    expect(getThemeState()).toEqual({ choice: 'auto', resolved: 'day' })

    flipSystem(true)
    expect(getThemeState()).toEqual({ choice: 'auto', resolved: 'night' })
    expect(document.documentElement.dataset.theme).toBe('night')
    expect(meta()).toBe(THEME_COLOR.night)

    flipSystem(false)
    expect(getThemeState().resolved).toBe('day')

    stop()
    flipSystem(true)
    expect(getThemeState().resolved).toBe('day') // unsubscribed — no follow
  })

  it('a persisted pick holds against system flips; auto resumes on choice', () => {
    localStorage.setItem(THEME_KEY, 'night')
    const stop = initTheme()
    expect(getThemeState()).toEqual({ choice: 'night', resolved: 'night' })

    flipSystem(false)
    expect(getThemeState().resolved).toBe('night') // explicit night is night

    setThemeChoice('day')
    flipSystem(true)
    expect(getThemeState().resolved).toBe('day') // explicit day holds

    setThemeChoice('auto')
    expect(getThemeState().resolved).toBe('night') // re-resolves against the system
    stop()
  })

  it('a corrupt stored value falls back to auto (follow the system)', () => {
    localStorage.setItem(THEME_KEY, 'midnight')
    initTheme()
    expect(getThemeState()).toEqual({ choice: 'auto', resolved: 'day' })
  })

  it('denied storage still switches the session (persist failure is non-fatal)', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(() => setThemeChoice('night')).not.toThrow()
    expect(getThemeState()).toEqual({ choice: 'night', resolved: 'night' })
    expect(document.documentElement.dataset.theme).toBe('night')
  })
})

/* --- 3. the toggle --- */

describe('ThemeToggle', () => {
  it('shows the current choice; a tap cycles day → night → auto → day', () => {
    setThemeChoice('day')
    render(<ThemeToggle />)

    const btn = screen.getByTitle('theme: day (light) — tap for night (dark)')
    expect(btn.textContent).toBe('☀')
    expect(btn.getAttribute('aria-label')).toBe('theme: day (light)')

    fireEvent.click(btn)
    expect(getThemeState().choice).toBe('night')
    expect(screen.getByTitle('theme: night (dark) — tap for auto (follows system)').textContent).toBe('☾')

    fireEvent.click(screen.getByLabelText('theme: night (dark)'))
    expect(getThemeState().choice).toBe('auto')
    expect(screen.getByTitle('theme: auto (follows system) — tap for day (light)').textContent).toBe('◐')

    fireEvent.click(screen.getByLabelText('theme: auto (follows system)'))
    expect(getThemeState().choice).toBe('day')
    expect(localStorage.getItem(THEME_KEY)).toBe('day')
  })

  it('writes through to the document on every tap (the whole app re-skins)', () => {
    render(<ThemeToggle />)
    fireEvent.click(screen.getByLabelText('theme: auto (follows system)')) // auto → day
    expect(document.documentElement.dataset.theme).toBe('day')
    fireEvent.click(screen.getByLabelText('theme: day (light)'))
    expect(document.documentElement.dataset.theme).toBe('night')
  })
})

/* --- 4. the pre-paint bootstrap --- */

describe('shell bootstrap (source-level: jsdom never parses index.html)', () => {
  const html = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html'),
    'utf8',
  )

  it('resolves from tada-theme + prefers-color-scheme and sets data-theme inline', () => {
    expect(html).toContain(`localStorage.getItem('${THEME_KEY}')`)
    expect(html).toContain("matchMedia('(prefers-color-scheme: dark)')")
    expect(html).toContain(`dataset.theme`)
  })

  it('keeps its theme-color literals in sync with THEME_COLOR (both palettes)', () => {
    expect(html).toContain(`'${THEME_COLOR.day}'`)
    expect(html).toContain(`'${THEME_COLOR.night}'`)
  })
})
