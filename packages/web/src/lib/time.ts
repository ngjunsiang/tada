/** Naive wall-clock helpers — tada's timezone contract is "already local" (PRD §5.1),
 *  so all dates/times here are plain string slices; no zone math in the client. */

const pad = (n: number) => String(n).padStart(2, '0')

export function todayLocal(): string {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Naive local date-time, tada's wire format ("2026-10-15T14:23"). */
export function nowLocal(): string {
  const d = new Date()
  return `${todayLocal()}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

/** "2026-10-12T09:30" → "09:30" */
export const hhmm = (naive: string): string => naive.slice(11, 16)

/** "2026-10-12T09:30" → minutes since midnight */
export function minutesOf(naive: string): number {
  return Number(naive.slice(11, 13)) * 60 + Number(naive.slice(14, 16))
}

/** ISO-8601 duration → minutes (default 60, matching core's convention). */
export function durationMinutes(iso: string | undefined): number {
  if (!iso) return 60
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/)
  if (!m) return 60
  return (
    (m[1] ? Number(m[1]) * 1440 : 0) +
    (m[2] ? Number(m[2]) * 60 : 0) +
    (m[3] ? Number(m[3]) : 0) +
    (m[4] ? Number(m[4]) / 60 : 0)
  )
}

/** Weekday + short date, e.g. "Sat 2026-10-11". */
export function labelDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const wd = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' })
  return `${wd} ${date}`
}

/** Compact label for a day column, e.g. "Sat 11". */
export function labelDateShort(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const wd = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' })
  return `${wd} ${d}`
}

/** n consecutive dates starting at start — the multi-day view's window. */
export function dayWindow(start: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => addDays(start, i))
}

/** Whole days from a to b (b − a); both YYYY-MM-DD. */
export function diffDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number)
  const [by, bm, bd] = b.split('-').map(Number)
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000)
}

export function nowMinutes(): number {
  const d = new Date()
  return d.getHours() * 60 + d.getMinutes()
}

/** Relative-day caption for a picked date vs today — the day input's hint
 *  ("today", "tomorrow", "3 days after"), matching the day-head vocabulary. */
export function relDay(date: string, today: string = todayLocal()): string {
  const n = diffDays(today, date)
  if (n === 0) return 'today'
  if (n === 1) return 'tomorrow'
  if (n === -1) return 'yesterday'
  return n > 0 ? `${n} days after` : `${-n} days before`
}

/** No-past guard (§10.66): true when a naive start lies before `now` —
 *  plain string compare, both sides share the wire format. The current
 *  minute itself is never past. */
export function isPastStart(when: string, now: string = nowLocal()): boolean {
  return when < now
}

/** No-past guard (§10.66): true when a day is strictly before `today` —
 *  defer is day-granular, so today itself is never past. */
export function isPastDay(date: string, today: string = todayLocal()): boolean {
  return date < today
}
