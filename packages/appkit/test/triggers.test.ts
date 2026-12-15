/** The trigger-verb payload convention of record (Slice B half 2) —
 *  the single TS home both tada surfaces import; the python importer's
 *  test_triggers.py pins the same values cross-language. */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  TRIGGER_CREATOR,
  itemSourceKey,
  itemTriggerPayload,
  seriesSourceKey,
  seriesTriggerPayload,
} from '../src/triggers.js'

test('the creator convention of record', () => {
  assert.equal(TRIGGER_CREATOR, 'tada')
})

test('source_key conventions (syntax doc v0.2 §7)', () => {
  assert.equal(itemSourceKey('uid-1'), 'uid-1:start')
  assert.equal(seriesSourceKey('tpl-9'), 'series-tpl-9:slot')
})

test('item trigger payload (values of record)', () => {
  assert.deepEqual(itemTriggerPayload('abc'), {
    target_uuid: 'core_abc',
    condition: {
      kind: 'at_time',
      at_time: { kind: 'target_field', field: 'start_at' },
      while: { field: 'notify', equals: true },
      on_miss: 'drop',
    },
    action: {
      verb: 'notify.create',
      args: {
        title: 'tada — {target.title}',
        body: '{target.title} — {target.start_at}',
        open_path: 'tada/i/{target.source_id}',
      },
    },
  })
})

test('series trigger payload (values of record)', () => {
  assert.deepEqual(seriesTriggerPayload('rec'), {
    target_uuid: 'core_rec',
    condition: {
      kind: 'at_time',
      at_time: {
        kind: 'recurrence_slot',
        anchor_field: 'start_at',
        rrule_ref: 'recurrence_of',
      },
      while: { field: 'notify', equals: true },
      on_miss: 'drop',
    },
    action: {
      verb: 'notify.create',
      args: {
        title: 'tada — {target.title}',
        open_path: 'tada/i/{target.source_id}@{slot}',
      },
    },
  })
})

test('no surface ever names a creator in the payload (lane-bound)', () => {
  const item = itemTriggerPayload('x') as Record<string, unknown>
  const series = seriesTriggerPayload('x') as Record<string, unknown>
  assert.equal('creator' in item, false)
  assert.equal('creator' in series, false)
})
