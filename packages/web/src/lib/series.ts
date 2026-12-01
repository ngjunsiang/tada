import { addDays, diffDays } from './time.js'

/** The picker presets and their RRULE serialization (§10.54, §10.59, §10.60, §10.71).
 *  Pure string/date math, local-only: the web bundle never pulls the rrule
 *  lib, and the preview shows exactly what the generated rule will expand to. */

export type SeriesFreq = 'daily' | 'weekly' | 'monthly'

export interface PickedRule {
  freq: SeriesFreq
  interval: number
  /** RRULE weekday codes, canonical MO..SU order; weekly only. */
  byday: string[]
  /** monthly only: recur on the month's last day (BYMONTHDAY=-1) instead of
   *  the anchor's day-of-month (§10.60). */
  last?: boolean
  /** monthly only: recur on each month's last <weekday> (BYDAY=-1<WD>, §10.71)
   *  instead of the anchor's day-of-month. Canonical MO..SU order; omitted
   *  when empty, and mutually exclusive with `last`. */
  lastByday?: string[]
}

export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const

/** The work-week codes, MO..FR — the weekly "weekdays" fill's day set (§10.59). */
export const WORK_WEEK = ['MO', 'TU', 'WE', 'TH', 'FR'] as const

/** True when the weekday chips are exactly Mon–Fr — the state the weekly
 *  fill lights up on. Interval is the chips' business, not the fill's:
 *  every N weeks on weekdays still reads as a weekdays fill. */
export function isWeekdayFill(p: PickedRule): boolean {
  return p.freq === 'weekly' && p.byday.length === WORK_WEEK.length && WORK_WEEK.every((d) => p.byday.includes(d))
}

const pad = (n: number) => String(n).padStart(2, '0')

/** "2026-11-07" → "FR" (UTC-parsed — naive dates are already local). */
export function weekdayCode(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
}

export function ruleFromPicked(p: PickedRule): string {
  if (p.freq === 'weekly') {
    const byday = WEEKDAYS.filter((d) => p.byday.includes(d))
    return `FREQ=WEEKLY;INTERVAL=${p.interval}${byday.length ? `;BYDAY=${byday.join(',')}` : ''}`
  }
  if (p.freq === 'monthly' && p.last) {
    return `FREQ=MONTHLY;INTERVAL=${p.interval};BYMONTHDAY=-1`
  }
  if (p.freq === 'monthly' && p.lastByday?.length) {
    const byday = WEEKDAYS.filter((d) => p.lastByday!.includes(d)).map((d) => `-1${d}`)
    return `FREQ=MONTHLY;INTERVAL=${p.interval};BYDAY=${byday.join(',')}`
  }
  return `FREQ=${p.freq.toUpperCase()};INTERVAL=${p.interval}`
}

/** Reverse-map a rule into the picker. Returns null for anything the presets
 *  cannot express (BYSETPOS, COUNT, monthly BYDAY other than the -1<WD> ordinals, …)
 *  — the UI then shows the raw rule read-only instead of silently misrepresenting it. */
export function parsePickedRule(rule: string | undefined): PickedRule | null {
  if (!rule) return null
  const parts = new Map<string, string>()
  for (const kv of rule.replace(/^rrule:/i, '').trim().split(';')) {
    const at = kv.indexOf('=')
    if (at === -1) return null
    parts.set(kv.slice(0, at).toUpperCase(), kv.slice(at + 1).toUpperCase())
  }
  const freqRaw = parts.get('FREQ')
  const freq = freqRaw === 'DAILY' ? ('daily' as const) : freqRaw === 'WEEKLY' ? ('weekly' as const) : freqRaw === 'MONTHLY' ? ('monthly' as const) : null
  if (!freq) return null
  for (const key of parts.keys()) {
    if (key !== 'FREQ' && key !== 'INTERVAL' && !(key === 'BYDAY' && (freq === 'weekly' || freq === 'monthly')) && !(key === 'BYMONTHDAY' && freq === 'monthly')) return null
  }
  const interval = parts.has('INTERVAL') ? Number(parts.get('INTERVAL')) : 1
  if (!Number.isInteger(interval) || interval < 1 || interval > 999) return null
  let byday: string[] = []
  if (freq === 'weekly' && parts.has('BYDAY')) {
    byday = (parts.get('BYDAY') ?? '').split(',').filter(Boolean)
    if (byday.length === 0) return null
    for (const d of byday) if (!(WEEKDAYS as readonly string[]).includes(d)) return null
  }
  // monthly BYDAY speaks only the last-weekday ordinal form (§10.71)
  let lastByday: string[] = []
  if (freq === 'monthly' && parts.has('BYDAY')) {
    lastByday = (parts.get('BYDAY') ?? '').split(',').filter(Boolean)
    if (lastByday.length === 0) return null
    for (const d of lastByday) if (!/^-1(MO|TU|WE|TH|FR|SA|SU)$/.test(d)) return null
    lastByday = lastByday.map((d) => d.slice(2))
  }
  const last = freq === 'monthly' && parts.has('BYMONTHDAY')
  if (last && parts.get('BYMONTHDAY') !== '-1') return null
  if (last && lastByday.length) return null // BYMONTHDAY=-1 and BYDAY=-1<WD> intersect — not expressible
  return {
    freq,
    interval,
    byday: [...byday].sort((a, b) => WEEKDAYS.indexOf(a as (typeof WEEKDAYS)[number]) - WEEKDAYS.indexOf(b as (typeof WEEKDAYS)[number])),
    last,
    ...(lastByday.length ? { lastByday: lastByday.sort((a, b) => WEEKDAYS.indexOf(a as (typeof WEEKDAYS)[number]) - WEEKDAYS.indexOf(b as (typeof WEEKDAYS)[number])) } : {}),
  }
}

/** The next `count` occurrence dates at/after the anchor — same semantics as
 *  the generated rules: weekly intervals advance in MO-anchored week blocks
 *  (rrule's default WKST), monthly keeps the anchor's day-of-month and skips
 *  months that lack it (Jan 31 → no Feb date), monthly-last takes each
 *  month's final day (BYMONTHDAY=-1), leap months included, and monthly
 *  last-weekday (§10.71) takes each month's final <weekday>s — dates inside
 *  one month come out chronological even though canonical chip order isn't. */
export function nextOccurrences(p: PickedRule, anchorDay: string, count: number): string[] {
  const out: string[] = []
  if (p.freq === 'daily') {
    for (let i = 0; i < count; i++) out.push(addDays(anchorDay, i * p.interval))
    return out
  }
  if (p.freq === 'weekly') {
    const days = p.byday.length ? p.byday : [weekdayCode(anchorDay)]
    const anchorIdx = new Date(`${anchorDay}T00:00Z`).getUTCDay()
    const weekStart = addDays(anchorDay, -((anchorIdx + 6) % 7))
    for (let block = 0; out.length < count && block < 260; block++) {
      const base = addDays(weekStart, block * p.interval * 7)
      for (const code of WEEKDAYS) {
        if (!days.includes(code)) continue
        const d = addDays(base, WEEKDAYS.indexOf(code))
        if (diffDays(anchorDay, d) < 0) continue
        out.push(d)
        if (out.length === count) break
      }
    }
    return out
  }
  const dom = Number(anchorDay.slice(8, 10))
  let [y, m] = [Number(anchorDay.slice(0, 4)), Number(anchorDay.slice(5, 7))]
  for (let i = 0, seen = 0; out.length < count && i < 600; i++) {
    const month = (m - 1 + i * p.interval) % 12
    const year = y + Math.floor((m - 1 + i * p.interval) / 12)
    const dim = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
    if (p.last) {
      out.push(`${year}-${pad(month + 1)}-${pad(dim)}`)
      if (++seen >= count) break
      continue
    }
    if (p.lastByday?.length) {
      // each chip's month-end weekday; sorted so a month's dates stay in day
      // order (MO..SU canonical order is not chronological within a month)
      const lastDow = new Date(Date.UTC(year, month + 1, 0)).getUTCDay()
      const dates = p.lastByday
        .map((code) => dim - ((lastDow - ((WEEKDAYS.indexOf(code as (typeof WEEKDAYS)[number]) + 1) % 7) + 7) % 7))
        .sort((a, b) => a - b)
      for (const d of dates) {
        const iso = `${year}-${pad(month + 1)}-${pad(d)}`
        if (iso < anchorDay) continue // the anchor month's slot may already be gone
        out.push(iso)
        if (++seen >= count) break
      }
      if (seen >= count) break
      continue
    }
    if (dom <= dim) {
      out.push(`${year}-${pad(month + 1)}-${pad(dom)}`)
      if (++seen >= count) break
    }
  }
  return out
}
