import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dayOf, durationToMinutes, formatDurationHuman, parseDuration, parseWhen } from '../src/time.js'

test('parseDuration canonicalises ISO input', () => {
  assert.equal(parseDuration('PT1H'), 'PT1H')
  assert.equal(parseDuration('pt30m'), 'PT30M')
})

test('parseDuration accepts shorthand', () => {
  assert.equal(parseDuration('90'), 'PT90M')
  assert.equal(parseDuration('45m'), 'PT45M')
  assert.equal(parseDuration('2h'), 'PT2H')
  assert.equal(parseDuration('1h30m'), 'PT1H30M')
  assert.equal(parseDuration('2d'), 'P2D')
})

test('parseDuration rejects garbage', () => {
  assert.throws(() => parseDuration('abc'))
})

test('durationToMinutes / formatDurationHuman round-trip', () => {
  assert.equal(durationToMinutes('PT1H30M'), 90)
  assert.equal(durationToMinutes('P2D'), 2880)
  assert.equal(durationToMinutes(undefined), 60)
  assert.equal(formatDurationHuman('PT1H30M'), '1h30m')
  assert.equal(formatDurationHuman('PT45M'), '45m')
})

test('parseWhen: absolute forms', () => {
  const zone = 'Asia/Singapore'
  assert.equal(parseWhen('2026-10-12', zone), '2026-10-12T09:00')
  assert.equal(parseWhen('2026-10-12T14:30', zone), '2026-10-12T14:30')
  assert.equal(parseWhen('2026-10-12 8:05', zone), '2026-10-12T08:05')
  assert.throws(() => parseWhen('nonsense', zone))
  assert.throws(() => parseWhen('2026-13-40', zone))
})

test('dayOf slices the local date', () => {
  assert.equal(dayOf('2026-10-12T09:00'), '2026-10-12')
})

test('normalizeOccurrenceStart: UTC slot render → zone naive minute (core slice B)', async () => {
  const { normalizeOccurrenceStart } = await import('../src/time.js')
  const zone = 'Asia/Singapore'
  // the notification layer's {slot} render (UTC ISO) → the local naive minute
  assert.equal(normalizeOccurrenceStart('2026-10-05T01:00:00Z', zone), '2026-10-05T09:00')
  assert.equal(normalizeOccurrenceStart('2026-10-05T01:00:00.000+00:00', zone), '2026-10-05T09:00')
  // naive minute input passes through (identity)
  assert.equal(normalizeOccurrenceStart('2026-10-05T09:00', zone), '2026-10-05T09:00')
  // unparsable input returns the original (resolution errors surface downstream)
  assert.equal(normalizeOccurrenceStart('garbage', zone), 'garbage')
})
