/**
 * Mapping tests: lossless round-trip SHA-256 identity across item variants,
 * UTC conversion, and the Core-schema wire projection check (no app_local /
 * drain / refs.tada on the drained wire).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { canonicalJson, sha256Hex, stripAppLocal, type StoredEntityRecord } from '@memogarden/appkit'
import { naiveToUtcIso, itemToTaskPayload, templateToRecurrencePayload, entityToItem, entityToTemplate, wireProjection, DEFAULT_TADA_ZONE } from '../src/mapping.js'
import { makeItem, makeUid } from './helpers.js'

function roundtripRecord(type: 'Task' | 'Recurrence', item: ReturnType<typeof makeItem>): StoredEntityRecord {
  const payload =
    type === 'Task' ? itemToTaskPayload(item) : templateToRecurrencePayload(item)
  return {
    internal_uuid: item.uid,
    type,
    payload,
    client_created_at: '2026-03-01T00:00:00+00:00',
    client_updated_at: '2026-03-01T00:00:00+00:00',
    revision: 1,
  }
}

function assertLossless(type: 'Task' | 'Recurrence', item: ReturnType<typeof makeItem>): void {
  const record = roundtripRecord(type, item)
  const reconstructed = type === 'Task' ? entityToItem(record) : entityToTemplate(record)
  assert.equal(
    sha256Hex(canonicalJson(reconstructed)),
    sha256Hex(canonicalJson(item)),
    `round-trip must be SHA-256-identical for ${JSON.stringify(item.title)}`,
  )
}

test('naiveToUtcIso: Asia/Singapore → UTC, absent → null, invalid → null', () => {
  const utc = naiveToUtcIso('2026-03-04T09:30', 'Asia/Singapore')
  assert.ok(utc !== null)
  assert.ok(utc.startsWith('2026-03-04T01:30'), `SGT 09:30 = 01:30Z, got ${utc}`)
  // UTC offset rendering (importer parity: explicit +00:00)
  assert.match(utc, /(\+00:00|Z)$/)
  assert.equal(naiveToUtcIso(undefined, 'Asia/Singapore'), null)
  assert.equal(naiveToIsoSafe(null), null)
  assert.equal(naiveToUtcIso('not-a-date', 'Asia/Singapore'), null)
})

function naiveToIsoSafe(v: string | null): string | null {
  return naiveToUtcIso(v as string | undefined, 'Asia/Singapore')
}

test('DEFAULT_TADA_ZONE matches the legacy JOURNAL_ZONE', () => {
  assert.equal(DEFAULT_TADA_ZONE, 'Asia/Singapore')
})

test('lossless round-trip: plain confirmed floating task', () => {
  assertLossless('Task', makeItem())
})

test('lossless round-trip: scheduled task with notify, focus, appearAfter, recoveries, reschedules, completedAt, notes', () => {
  assertLossless(
    'Task',
    makeItem({
      title: 'scheduled + notified',
      start: '2026-03-04T09:30',
      duration: 'PT1H',
      notify: true,
      focus: true,
      appearAfter: '2026-03-01',
      notes: 'line one\nline two',
      recoveries: [{ date: '2026-03-04', scheduledStart: '2026-03-04T09:30' }],
      reschedules: [{ from: '2026-03-04T09:30', to: '2026-03-05T10:00', at: '2026-03-04T12:00' }],
      completedAt: '2026-03-05T10:05',
      updatedAt: '2026-03-05T10:05',
    }),
  )
})

test('lossless round-trip: recurrenceOf occurrence, followedFrom chain, event kind, cancelled, ticktick provenance', () => {
  const templateUid = makeUid()
  const predecessor = makeUid()
  assertLossless('Task', makeItem({ recurrenceOf: templateUid, start: '2026-03-10T06:00', duration: 'PT30M', tags: ['morning'] }))
  assertLossless('Task', makeItem({ followedFrom: predecessor }))
  assertLossless('Task', makeItem({ kind: 'event', start: '2026-04-01T14:00', duration: 'PT1H' }))
  assertLossless('Task', makeItem({ status: 'cancelled' }))
  assertLossless(
    'Task',
    makeItem({
      source: 'ticktick',
      notes: '- bullet\n- another',
      tags: ['Inbox', '61.05 Self-development'],
      notify: true,
    }),
  )
})

test('lossless round-trip: pre-schema item WITHOUT defaulted keys (tags/refs/recoveries/reschedules absent)', () => {
  // Simulates a raw legacy file that omits the defaulted arrays entirely.
  const bare = makeItem()
  const raw = JSON.parse(JSON.stringify(bare)) as Record<string, unknown>
  for (const key of ['tags', 'refs', 'recoveries', 'reschedules']) delete raw[key]
  const record: StoredEntityRecord = {
    internal_uuid: bare.uid,
    type: 'Task',
    payload: itemToTaskPayload(raw as never),
    client_created_at: 'x',
    client_updated_at: 'x',
    revision: 1,
  }
  const reconstructed = entityToItem(record)
  assert.equal(
    sha256Hex(canonicalJson(reconstructed)),
    sha256Hex(canonicalJson(raw)),
    'absent optional keys must round-trip as absent (canonical identity)',
  )
})

test('lossless round-trip: series template with recurrenceRule', () => {
  assertLossless('Recurrence', makeItem({ recurrenceRule: 'FREQ=DAILY', start: '2026-03-10T06:00', duration: 'PT30M', notify: true }))
})

test('payload carries explicit nulls + relations only when targets exist', () => {
  const templateUid = makeUid()
  const pred = makeUid()
  const payload = itemToTaskPayload(
    makeItem({ recurrenceOf: templateUid, followedFrom: pred, start: '2026-03-10T06:00' }),
  )
  assert.equal(payload['source_id'], payload['app_local'] && (payload['app_local'] as { raw: { uid: string } }).raw.uid)
  assert.equal(payload['start_at'], naiveToUtcIso('2026-03-10T06:00', 'Asia/Singapore'))
  assert.equal(payload['recurrence_of'], templateUid)
  assert.equal(payload['follows_from'], pred)
  assert.deepEqual(payload['relations'], [
    { relation_type: 'recurrence_of', target: templateUid },
    { relation_type: 'follows_from', target: pred },
  ])
  // floating item: nulls clear stale values, no relations key
  const floating = itemToTaskPayload(makeItem())
  assert.equal(floating['start_at'], null)
  assert.equal(floating['recurrence_of'], null)
  assert.equal(floating['follows_from'], null)
  assert.ok(!('relations' in floating))
})

test('Recurrence payload: rrule verbatim, no status field (importer parity)', () => {
  const template = makeItem({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO', title: 'weekly' })
  const payload = templateToRecurrencePayload(template)
  assert.equal(payload['rrule'], 'FREQ=WEEKLY;BYDAY=MO')
  assert.equal(payload['source_id'], template.uid)
  assert.ok(!('status' in payload), 'Recurrence schema has no status field')
  assert.ok('start_at' in payload && 'duration' in payload && 'time_zone' in payload && 'notify' in payload && 'tags' in payload)
})

test('wire projection (stripAppLocal): no app_local, no drain, no refs.tada; expected Core fields present', () => {
  for (const [type, build] of [
    ['Task', itemToTaskPayload],
    ['Recurrence', templateToRecurrencePayload],
  ] as const) {
    const payload = build(makeItem({ recurrenceRule: 'FREQ=DAILY', start: '2026-03-10T06:00', notes: 'n' }))
    const wire = stripAppLocal(payload)
    assert.ok(!('app_local' in wire), `${type}: app_local stripped at the wire`)
    assert.ok(!('drain' in wire), `${type}: drain namespace never pre-seeded`)
    const refs = wire['refs']
    assert.ok(refs === undefined || refs === null || !('tada' in (refs as object)), `${type}: no refs.tada`)
    for (const field of ['source_id', 'title', 'kind', 'start_at', 'duration', 'time_zone', 'tags']) {
      assert.ok(field in wire, `${type}: ${field} present on the wire`)
    }
    assert.equal(wireProjection(payload)['app_local'], undefined)
  }
})

test('entityToItem rejects records without lossless app_local.raw or mismatched uids', () => {
  const item = makeItem()
  const payload = itemToTaskPayload(item)
  delete (payload as Record<string, unknown>)['app_local']
  const record: StoredEntityRecord = {
    internal_uuid: item.uid,
    type: 'Task',
    payload,
    client_created_at: 'x',
    client_updated_at: 'x',
    revision: 1,
  }
  assert.throws(() => entityToItem(record), /app_local/)
  // rebuild a fresh payload (record's payload lost its app_local above)
  const payload2 = itemToTaskPayload(item)
  const swapped = { internal_uuid: makeUid(), type: 'Task', payload: payload2, client_created_at: 'x', client_updated_at: 'x', revision: 1 }
  assert.throws(() => entityToItem(swapped), /disagrees/)
  assert.throws(
    () => entityToItem({ internal_uuid: item.uid, type: 'Recurrence', payload: templateToRecurrencePayload(item), client_created_at: 'x', client_updated_at: 'x', revision: 1 }),
    /expected Task/,
  )
})
