import { describe, expect, it } from 'vitest'
import { addDays, relDay, todayLocal } from '../src/lib/time.js'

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
