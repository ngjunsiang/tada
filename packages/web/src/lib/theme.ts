/** Theme choice (§7.6): day · night · auto. Auto follows the system's
 *  prefers-color-scheme and re-resolves live when the system flips. The
 *  choice persists in localStorage under `tada-theme`; the resolved theme
 *  lands on <html data-theme="day|night">, which is the single key
 *  tokens.css hangs its night palette on. index.html carries a tiny inline
 *  bootstrap that makes the same resolution BEFORE first paint (no wrong-
 *  palette flash); this module keeps everything current afterwards — React
 *  renders via the useTheme hook, the DOM via apply, and the browser/OS
 *  chrome via the theme-color meta. */

export type ThemeChoice = 'day' | 'night' | 'auto'
export type ResolvedTheme = 'day' | 'night'

export const THEME_KEY = 'tada-theme'

/** Browser/OS chrome color (Android status bar, desktop titlebar). Day keeps
 *  the deployment's amber; night follows the panel so the bar reads as part
 *  of the topbar. The index.html bootstrap must keep these two in sync. */
export const THEME_COLOR: Record<ResolvedTheme, string> = { day: '#b45309', night: '#201c17' }

const DARK_QUERY = '(prefers-color-scheme: dark)'
const CHOICES: readonly ThemeChoice[] = ['day', 'night', 'auto']

export interface ThemeState {
  choice: ThemeChoice
  resolved: ResolvedTheme
}

/** Lazily seeded so the very first React render already shows the persisted
 *  choice (effects run after paint; the hook's snapshot must not lie). */
let state: ThemeState | null = null
const listeners = new Set<() => void>()

function systemDark(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches
}

function resolve(choice: ThemeChoice): ResolvedTheme {
  if (choice === 'auto') return systemDark() ? 'night' : 'day'
  return choice
}

function readChoice(): ThemeChoice {
  try {
    const raw = localStorage.getItem(THEME_KEY)
    return CHOICES.includes(raw as ThemeChoice) ? (raw as ThemeChoice) : 'auto'
  } catch {
    return 'auto' // storage denied — follow the system
  }
}

function ensureState(): ThemeState {
  if (!state) {
    const choice = readChoice()
    state = { choice, resolved: resolve(choice) }
  }
  return state
}

/** Write the resolved theme where the rest of the stack reads it: the html
 *  attribute (tokens.css) and the theme-color meta (OS chrome). Idempotent. */
function apply(): void {
  const s = ensureState()
  document.documentElement.dataset.theme = s.resolved
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', THEME_COLOR[s.resolved])
}

/** One commit path for user picks and system flips: re-resolve, apply, and
 *  wake listeners only when something actually moved. */
function commit(choice: ThemeChoice): void {
  const prev = ensureState()
  state = { choice, resolved: resolve(choice) }
  apply()
  if (prev.choice !== state.choice || prev.resolved !== state.resolved) {
    for (const l of listeners) l()
  }
}

/** Persist the choice and apply it everywhere. Storage failure is non-fatal:
 *  the session still switches (it just won't survive a reload). */
export function setThemeChoice(choice: ThemeChoice): void {
  try {
    localStorage.setItem(THEME_KEY, choice)
  } catch {
    /* private mode / storage denied — apply anyway */
  }
  commit(choice)
}

export function getThemeState(): ThemeState {
  return ensureState()
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Mount-time init (App effect convention): load the persisted choice into
 *  the DOM (idempotent with the index.html bootstrap) and follow system
 *  palette flips while the choice is auto. Returns the cleanup. */
export function initTheme(): () => void {
  commit(readChoice())
  const mq = window.matchMedia(DARK_QUERY)
  const onSystem = () => {
    if (getThemeState().choice === 'auto') commit('auto')
  }
  mq.addEventListener('change', onSystem)
  return () => mq.removeEventListener('change', onSystem)
}

/** Test reset: forget the session state (persistence is the test's business). */
export function resetThemeForTest(): void {
  state = null
  listeners.clear()
}
