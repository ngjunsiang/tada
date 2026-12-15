import { DateTime } from 'luxon'
import { CommandError } from './errors.js'
import type { LocalDate, Naive } from './types.js'

export const MINUTE_FMT = "yyyy-MM-dd'T'HH:mm"

/** The machine's IANA zone — day boundary is local midnight (PRD §11). */
export function defaultZone(): string {
  return DateTime.local().zoneName
}

export function nowNaive(zone: string): Naive {
  return DateTime.now().setZone(zone).toFormat(MINUTE_FMT)
}

export function todayLocal(zone: string): LocalDate {
  return nowNaive(zone).slice(0, 10)
}

export function dayOf(naive: Naive): LocalDate {
  return naive.slice(0, 10)
}

/**
 * A UTC-suffixed ISO instant ("2026-12-16T09:00:00[Z|+00:00]" — the
 * unified notification layer's {slot} render inside notification
 * open_paths) → the zone's naive minute, so occurrence refs minted by
 * remote triggers resolve like hand-written "<uid>@<start>" refs. Naive
 * minute input passes through untouched; unparsable input returns the
 * original — resolution errors surface downstream, never guessed here.
 */
export function normalizeOccurrenceStart(start: string, zone: string): Naive {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) return start
  const parsed = DateTime.fromISO(start, { zone })
  if (!parsed.isValid) return start
  return parsed.toFormat(MINUTE_FMT)
}

function at(base: DateTime, hour: number, minute: number): Naive {
  return base
    .set({ hour, minute, second: 0, millisecond: 0 })
    .toFormat(MINUTE_FMT)
}

/**
 * Parse a human "when" into a naive local datetime.
 * Accepts: "2026-10-12", "2026-10-12T09:30" (or space separator),
 * "today", "tomorrow", "yesterday" — each optionally with "[T ]HH:MM" —
 * and bare "HH:MM" meaning today.
 * Date-only input defaults to 09:00 local.
 */
export function parseWhen(input: string, zone: string): Naive {
  const s = input.trim().toLowerCase()
  const now = DateTime.now().setZone(zone)

  let m: RegExpMatchArray | null

  if ((m = s.match(/^(\d{4}-\d{2}-\d{2})$/))) {
    return checked(at(DateTime.fromISO(m[1], { zone }), 9, 0), input, zone)
  }
  if ((m = s.match(/^(\d{4}-\d{2}-\d{2})[t ](\d{1,2}):(\d{2})$/))) {
    return checked(
      at(DateTime.fromISO(m[1], { zone }), Number(m[2]), Number(m[3])),
      input,
      zone,
    )
  }
  const relDays: Record<string, number> = { today: 0, tomorrow: 1, yesterday: -1 }
  if ((m = s.match(/^(today|tomorrow|yesterday)(?:[t ](\d{1,2}):(\d{2}))?$/))) {
    const base = now.plus({ days: relDays[m[1]] })
    return checked(at(base, m[2] ? Number(m[2]) : 9, m[3] ? Number(m[3]) : 0), input, zone)
  }
  if ((m = s.match(/^(\d{1,2}):(\d{2})$/))) {
    return checked(at(now, Number(m[1]), Number(m[2])), input, zone)
  }
  throw new CommandError(`cannot parse date/time: "${input}"`)
}

function checked(naive: string, input: string, zone: string): Naive {
  if (!DateTime.fromISO(naive, { zone }).isValid) {
    throw new CommandError(`not a real date/time: "${input}"`)
  }
  return naive
}

interface DurParts {
  days?: number
  hours?: number
  minutes?: number
  seconds?: number
}

function canonDuration(p: DurParts): string {
  const date = p.days ? `${p.days}D` : ''
  const time: string[] = []
  if (p.hours) time.push(`${p.hours}H`)
  if (p.minutes) time.push(`${p.minutes}M`)
  if (p.seconds) time.push(`${p.seconds}S`)
  if (!date && time.length === 0) return 'PT0M'
  return `P${date}${time.length ? 'T' + time.join('') : ''}`
}

/**
 * Parse a duration into canonical ISO-8601. Accepts "PT1H", "90" (minutes),
 * "90m", "2h", "1h30m", "2d".
 */
export function parseDuration(input: string | undefined): string | undefined {
  if (input === undefined) return undefined
  const s = input.trim().toLowerCase()
  if (s === '') return undefined

  if (/^p(?=\d|t\d)/.test(s)) {
    const m = s.match(/^p(?:(\d+)d)?(?:t(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?)?$/)
    if (!m) throw new CommandError(`cannot parse duration: "${input}"`)
    return canonDuration({
      days: m[1] ? Number(m[1]) : undefined,
      hours: m[2] ? Number(m[2]) : undefined,
      minutes: m[3] ? Number(m[3]) : undefined,
      seconds: m[4] ? Number(m[4]) : undefined,
    })
  }

  const m = s.match(/^(?:(\d+)\s*(?:d|day|days))?\s*(?:(\d+)\s*(?:h|hr|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minutes))?\s*(?:(\d+)\s*(?:s|sec|secs|seconds))?$/)
  if (m && (m[1] || m[2] || m[3] || m[4])) {
    return canonDuration({
      days: m[1] ? Number(m[1]) : undefined,
      hours: m[2] ? Number(m[2]) : undefined,
      minutes: m[3] ? Number(m[3]) : undefined,
      seconds: m[4] ? Number(m[4]) : undefined,
    })
  }
  if (/^\d+$/.test(s)) return canonDuration({ minutes: Number(s) })
  throw new CommandError(`cannot parse duration: "${input}"`)
}

export function durationToMinutes(iso: string | undefined): number {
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

/** "PT1H30M" → "1h30m" */
export function formatDurationHuman(iso: string | undefined): string {
  const m = iso?.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/)
  if (!m) return ''
  const out: string[] = []
  if (m[1]) out.push(`${m[1]}d`)
  if (m[2]) out.push(`${m[2]}h`)
  if (m[3]) out.push(`${m[3]}m`)
  if (m[4]) out.push(`${m[4]}s`)
  return out.join('')
}
