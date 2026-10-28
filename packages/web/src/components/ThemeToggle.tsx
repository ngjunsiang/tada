import { Button } from './ui/index.js'
import { useTheme } from '../hooks.js'
import type { ThemeChoice } from '../lib/theme.js'

/** Topbar theme control (§7.6): one quiet square that cycles
 *  day → night → auto, showing the CURRENT choice as a glyph — the title
 *  says what a tap moves to. Auto tracks the system palette live
 *  (lib/theme.ts); ◐ (half-lit) is the conventional follow-system mark. */
const GLYPH: Record<ThemeChoice, string> = { day: '☀', night: '☾', auto: '◐' }
const CYCLE: readonly ThemeChoice[] = ['day', 'night', 'auto']
const DESCRIBE: Record<ThemeChoice, string> = {
  day: 'day (light)',
  night: 'night (dark)',
  auto: 'auto (follows system)',
}

export function ThemeToggle() {
  const { choice, set } = useTheme()
  const next = CYCLE[(CYCLE.indexOf(choice) + 1) % CYCLE.length]
  const label = `theme: ${DESCRIBE[choice]}`
  return (
    <Button size="sm" square title={`${label} — tap for ${DESCRIBE[next]}`} aria-label={label} onClick={() => set(next)}>
      {GLYPH[choice]}
    </Button>
  )
}
