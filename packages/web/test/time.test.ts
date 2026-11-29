import { describe, expect, it } from 'vitest'
import { addDays, isPastDay, isPastStart, relDay, todayLocal } from '../src/lib/time.js'

describe('relDay — the day input relative-day caption', () => {
  const today = '2026-10-23'
  it('names the near days with the day-head vocabulary', () => {
    expect(relDay(today, today)).toBe('today')
    expect(relDay(addDays(today, 1), today)).toBe('tomorrow')
    expect(relDay(addDays(today, -1), today)).toBe('yesterday')
  })
  it('counts days beyond that', () => {
    expect(relDay(addDays(today, 3), today)).toBe('3 days after')
    expect(relDay(addDays(today, -5), today)).toBe('5 days before')
    expect(relDay(addDays(today, 30), today)).toBe('30 days after')
  })
  it('counts across month boundaries', () => {
    expect(relDay('2026-11-02', '2026-10-30')).toBe('3 days after')
    expect(relDay('2026-10-01', '2026-11-02')).toBe('32 days before')
  })
  it('defaults to the real today', () => {
    expect(relDay(todayLocal())).toBe('today')
  })
})

describe('no-past guards (§10.66)', () => {
  it('isPastStart: minute-granularity compare on the wire format', () => {
    expect(isPastStart('2026-11-29T13:59', '2026-11-29T14:00')).toBe(true)
    // the current minute itself is never past
    expect(isPastStart('2026-11-29T14:00', '2026-11-29T14:00')).toBe(false)
    expect(isPastStart('2026-11-29T14:01', '2026-11-29T14:00')).toBe(false)
  })
  it('isPastStart: crosses midnight and month boundaries', () => {
    expect(isPastStart('2026-11-28T23:59', '2026-11-29T00:00')).toBe(true)
    expect(isPastStart('2026-11-30T00:00', '2026-11-29T23:59')).toBe(false)
    expect(isPastStart('2026-10-31T09:00', '2026-11-01T09:00')).toBe(true)
  })
  it('isPastDay: strictly before today — today itself is never past', () => {
    expect(isPastDay('2026-11-28', '2026-11-29')).toBe(true)
    expect(isPastDay('2026-11-29', '2026-11-29')).toBe(false)
    expect(isPastDay('2026-11-30', '2026-11-29')).toBe(false)
  })
})
