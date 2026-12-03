import { describe, expect, it } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import type { Item } from '@tada/core'
import { applyOptimisticDone, applyOptimisticFocus, restoreRollback, type Rollback } from '../src/lib/optimistic.js'
import type { DayResult, FloatingResult, ItemResult } from '../src/lib/api.js'

function makeItem(over: Partial<Item> = {}): Item {
  return {
    uid: 'abcd1234-4d5a-4e6f-8000-000000000001',
    kind: 'task',
    title: 'Finish EOY P1 Q3 marking',
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: '2026-10-13T08:00',
    updatedAt: '2026-10-13T08:00',
    ...over,
  }
}

const UID = 'abcd1234-4d5a-4e6f-8000-000000000001'
const TODAY = '2026-10-13'
const NOW = '2026-10-13T09:30'

function seededClient(): QueryClient {
  const qc = new QueryClient()
  const floating: FloatingResult = {
    type: 'floating',
    date: TODAY,
    items: [makeItem(), makeItem({ uid: 'ffff1111-stays-afloat', title: 'other afloat' })],
  }
  const today: DayResult = {
    type: 'day',
    day: {
      date: TODAY,
      scheduled: [makeItem({ uid: 'cccc5555-slotted-today', start: `${TODAY}T09:00`, title: 'slotted today' })],
      deferred: [],
      occurrences: [],
      done: [{ uid: 'eeee2222-already-done', kind: 'task', title: 'earlier', outcome: 'done', at: `${TODAY}T08:00`, tags: [] }],
    },
  }
  const other: DayResult = {
    type: 'day',
    day: {
      date: '2026-10-14',
      scheduled: [makeItem({ uid: 'dddd3333-tomorrow', title: 'elsewhere', start: '2026-10-14T10:00' })],
      deferred: [],
      occurrences: [],
      done: [],
    },
  }
  qc.setQueryData(['floating'], floating)
  qc.setQueryData(['day', TODAY], today)
  qc.setQueryData(['day', '2026-10-14'], other)
  return qc
}

describe('applyOptimisticDone', () => {
  it('floating item: leaves the frame, previews in today done rows, leaves other days alone', () => {
    const qc = seededClient()
    const rollback = applyOptimisticDone(qc, UID, NOW)

    const floating = qc.getQueryData<FloatingResult>(['floating'])!
    expect(floating.items.map((i) => i.uid)).toEqual(['ffff1111-stays-afloat'])

    const today = qc.getQueryData<DayResult>(['day', TODAY])!
    expect(today.day.scheduled.some((i) => i.uid === UID)).toBe(false)
    expect(today.day.done).toHaveLength(2)
    const preview = today.day.done.at(-1)!
    expect(preview).toMatchObject({ uid: UID, title: makeItem().title, at: NOW })
    expect(preview.start).toBeUndefined()

    const other = qc.getQueryData<DayResult>(['day', '2026-10-14'])!
    expect(other.day.scheduled).toHaveLength(1)
    expect(rollback.map((r) => r.key)).toEqual([['floating'], ['day', TODAY]])
  })

  it('scheduled item: leaves its day slot and previews on today from the slot copy', () => {
    const qc = seededClient()
    // not in the frame — only the day cache knows it; the frame cache exists
    // but holds nothing relevant, so it must not be patched
    qc.setQueryData<FloatingResult>(['floating'], { type: 'floating', date: TODAY, items: [] })
    const slotUid = 'cccc6666-on-today'
    const todayCopy = makeItem({ uid: slotUid, title: 'moved onto today', start: `${TODAY}T09:00`, duration: 'PT30M' })
    qc.setQueryData<DayResult>(['day', TODAY], {
      type: 'day',
      day: { date: TODAY, scheduled: [todayCopy], deferred: [], occurrences: [], done: [] },
    })

    const rollback = applyOptimisticDone(qc, slotUid, NOW)
    const today = qc.getQueryData<DayResult>(['day', TODAY])!
    expect(today.day.scheduled).toHaveLength(0)
    expect(today.day.done).toHaveLength(1)
    expect(today.day.done[0]).toMatchObject({ uid: slotUid, start: `${TODAY}T09:00`, duration: 'PT30M', at: NOW })
    expect(rollback.map((r) => r.key)).toEqual([['day', TODAY]])
  })

  it('unknown uid patches nothing', () => {
    const qc = seededClient()
    const before = [qc.getQueryData(['floating']), qc.getQueryData(['day', TODAY]), qc.getQueryData(['day', '2026-10-14'])]
    expect(applyOptimisticDone(qc, 'zzzz9999-not-anywhere', NOW)).toEqual([])
    expect([qc.getQueryData(['floating']), qc.getQueryData(['day', TODAY]), qc.getQueryData(['day', '2026-10-14'])]).toEqual(before)
  })

  it('does not duplicate a done row the snapshot already has', () => {
    const qc = seededClient()
    qc.setQueryData<FloatingResult>(['floating'], { type: 'floating', date: TODAY, items: [] })
    qc.setQueryData<DayResult>(['day', TODAY], {
      type: 'day',
      day: {
        date: TODAY,
        scheduled: [],
        deferred: [],
        occurrences: [],
        done: [{ uid: UID, kind: 'task', title: makeItem().title, outcome: 'done', at: NOW, tags: [] }],
      },
    })
    expect(applyOptimisticDone(qc, UID, NOW)).toEqual([])
    expect(qc.getQueryData<DayResult>(['day', TODAY])!.day.done).toHaveLength(1)
  })

  it('restoreRollback puts the patched caches back verbatim', () => {
    const qc = seededClient()
    const before = [qc.getQueryData(['floating']), qc.getQueryData(['day', TODAY])]
    const rollback: Rollback[] = applyOptimisticDone(qc, UID, NOW)
    expect(rollback.length).toBeGreaterThan(0)
    restoreRollback(qc, rollback)
    expect(qc.getQueryData(['floating'])).toEqual(before[0])
    expect(qc.getQueryData(['day', TODAY])).toEqual(before[1])
  })
})

describe('applyOptimisticFocus', () => {
  it('flips focus in the frame and the open detail card, rollback in hand', () => {
    const qc = seededClient()
    const show: ItemResult = { type: 'item', item: makeItem({ notes: 'open in detail' }), isTemplate: false }
    qc.setQueryData(['show', UID], show)

    const rollback = applyOptimisticFocus(qc, UID, true)

    expect(qc.getQueryData<FloatingResult>(['floating'])!.items.find((i) => i.uid === UID)?.focus).toBe(true)
    expect(qc.getQueryData<ItemResult>(['show', UID])!.item.focus).toBe(true)
    // the other frame row is untouched
    expect(qc.getQueryData<FloatingResult>(['floating'])!.items.find((i) => i.uid !== UID)?.focus).toBeUndefined()
    expect(rollback.map((r) => r.key)).toEqual([['floating'], ['show', UID]])

    restoreRollback(qc, rollback)
    expect(qc.getQueryData<FloatingResult>(['floating'])!.items.find((i) => i.uid === UID)?.focus).toBeUndefined()
    expect(qc.getQueryData<ItemResult>(['show', UID])!.item.focus).toBeUndefined()
  })

  it('a uid in no cache patches nothing', () => {
    const qc = seededClient()
    const before = qc.getQueryData(['floating'])
    expect(applyOptimisticFocus(qc, 'zzzz9999-not-anywhere', true)).toEqual([])
    expect(qc.getQueryData(['floating'])).toEqual(before)
  })
})
