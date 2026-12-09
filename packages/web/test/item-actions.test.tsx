import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item } from '@tada/core'
import { addDays, todayLocal } from '../src/lib/time.js'
import { ItemDetail } from '../src/components/ItemDetail.js'
import { setConfirmBlockedHandler, type BlockedDoneRequest } from '../src/lib/confirm.js'
import { freshReplica, makeItem, pendingOps, pinClock } from './replica.js'

vi.mock('../src/lib/detail.js', () => ({
  openDetail: vi.fn(),
  setDetailHandler: vi.fn(),
}))

vi.mock('../src/lib/pick.js', () => ({
  openPick: vi.fn(),
  setPickHandler: vi.fn(),
}))

import { openDetail } from '../src/lib/detail.js'
import { openPick } from '../src/lib/pick.js'
import { setToastHandler } from '../src/lib/toast.js'
const openDetailMock = vi.mocked(openDetail)
const openPickMock = vi.mocked(openPick)

const DAY = '2026-10-13'
const DATES = [DAY, '2026-10-14', '2026-10-15']

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

/** Seed the REAL local replica (fake-indexeddb + MemoryStore) — reads run
 *  @tada/core's own show handler against it, mutations queue into the real
 *  outbox. isTemplate seeds into the series store. */
async function renderDetail(item: Item, isTemplate = false, onClose: () => void = () => {}) {
  await freshReplica(isTemplate ? { series: [item] } : { items: [item] })
  render(withClient(<ItemDetail uid={item.uid} dates={DATES} onClose={onClose} />))
  // the × close button exists on every card, every state; the title proves
  // the show query resolved (reads now come from the local replica, so the
  // plain-text match waits one tick — §10.67 linkified titles still split a
  // getByText, hence findBy)
  await screen.findByRole('button', { name: 'close' })
  await screen.findByText((_, el) => el?.classList.contains('detail-title') === true && el.textContent?.includes(item.title) === true)
}

/** The pending outbox entry for one op (latest match). */
async function lastOp(op: string): Promise<{ args: Record<string, unknown>; opId: string } | null> {
  const ops = (await pendingOps()).filter((e) => e.op === op)
  return ops.length ? ops[ops.length - 1] : null
}

beforeEach(() => {
  vi.clearAllMocks()
  // Pinned before hydration: a seeded past-slot (2026-10-12) must not be
  // floated by the first dispatch's rollover sweep (pinned "today").
  pinClock('2026-10-12T08:00')
})

afterEach(() => {
  pinClock(null)
})

describe('unified item detail card', () => {
  it('floating task: holds schedule + defer + remove in one card', async () => {
    await renderDetail(makeItem())
    expect(screen.getByLabelText('time')).toBeDefined()
    expect(screen.getByLabelText('duration')).toBeDefined()
    // the rows are unlabeled — the pickers' icons and the buttons carry the
    // meaning (user decision 2026-10-23)
    expect(screen.queryByText('time')).toBeNull()
    // one shared day input feeds both actions — no separate defer picker
    expect(screen.getAllByLabelText('day')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'schedule' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'defer' })).toBeDefined()
    expect(screen.queryByLabelText('hidden until')).toBeNull()
    expect(screen.getByRole('button', { name: 'remove from frame' })).toBeDefined()
    expect(screen.queryByRole('button', { name: /unschedule/ })).toBeNull()
  })

  it('floating task: schedules with typed time/duration onto the picked day', async () => {
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '09:30' } })
    fireEvent.change(screen.getByLabelText('duration'), { target: { value: '45m' } })
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-15' } })
    fireEvent.click(screen.getByRole('button', { name: 'schedule' }))
    await waitFor(async () => {
      const op = await lastOp('schedule')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', when: '2026-10-15T09:30', duration: '45m' })
    })
  })

  it('floating task: defer shares the day input — the picked date parks the item', async () => {
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-20' } })
    fireEvent.click(screen.getByRole('button', { name: 'defer' }))
    await waitFor(async () => {
      const op = await lastOp('defer')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', date: '2026-10-20' })
    })
  })

  it('deferred floating task: the day input prefills from appearAfter', async () => {
    await renderDetail(makeItem({ appearAfter: '2026-10-20' }))
    await waitFor(() => expect((screen.getByLabelText('day') as HTMLInputElement).value).toBe('2026-10-20'))
    expect(screen.getByRole('button', { name: 'defer' })).toBeDefined()
  })

  it('day input: a relative-day caption tracks the picked date', async () => {
    await renderDetail(makeItem())
    // initial value is the card's day context, so only the wiring is asserted
    expect(document.querySelector('.day-hint')?.textContent).toBeTruthy()
    fireEvent.change(screen.getByLabelText('day'), { target: { value: addDays(todayLocal(), 3) } })
    expect(screen.getByText('3 days after')).toBeDefined()
    fireEvent.change(screen.getByLabelText('day'), { target: { value: todayLocal() } })
    expect(screen.getByText('today')).toBeDefined()
  })

  it('scheduled task: inputs prefill from the current slot, button reads reschedule, unschedule offered, no defer', async () => {
    await renderDetail(makeItem({ start: `${DAY}T08:00`, duration: 'PT1H' }))

    const time = screen.getByLabelText('time') as HTMLInputElement
    await waitFor(() => expect(time.value).toBe('08:00'))
    expect((screen.getByLabelText('duration') as HTMLInputElement).value).toBe('1h')
    expect((screen.getByLabelText('day') as HTMLInputElement).value).toBe(DAY)
    expect(screen.getByRole('button', { name: 'reschedule' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'unschedule' })).toBeDefined()
    expect(screen.queryByRole('button', { name: 'defer' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'unschedule' }))
    await waitFor(async () => {
      const op = await lastOp('unschedule')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001' })
    })
  })

  it('series template: no scheduling hub; tada-created gains edit + end series (§10.54)', async () => {
    await renderDetail(makeItem({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO', start: `${DAY}T09:00` }), true)
    expect(screen.queryByLabelText('time')).toBeNull()
    expect(screen.getByRole('button', { name: 'edit series' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'end series' })).toBeDefined()
  })

  it('done item: no actions, keep the done chip', async () => {
    await renderDetail(makeItem({ completedAt: '2026-10-13T07:18' }))
    expect(screen.queryByLabelText('time')).toBeNull()
    expect(screen.queryByRole('button', { name: 'mark done' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'remove from frame' })).toBeNull()
    expect(screen.getByText('done')).toBeDefined()
  })

  it('event: no scheduling section, remove still available', async () => {
    await renderDetail(makeItem({ kind: 'event', start: `${DAY}T14:00` }))
    expect(screen.queryByLabelText('time')).toBeNull()
    expect(screen.getByRole('button', { name: 'remove from frame' })).toBeDefined()
  })

  it('remove is two-step, then cancels', async () => {
    await renderDetail(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'remove from frame' }))
    expect(await pendingOps()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'really remove' }))
    await waitFor(async () => {
      const op = await lastOp('cancel')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001' })
    })
  })

  it('cancelling auto-closes the card', async () => {
    const onClose = vi.fn()
    await renderDetail(makeItem(), false, onClose)
    fireEvent.click(screen.getByRole('button', { name: 'remove from frame' }))
    fireEvent.click(screen.getByRole('button', { name: 'really remove' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('card done (§10.65): one tap, no confirm — calls done and the card stays open', async () => {
    const onClose = vi.fn()
    await renderDetail(makeItem(), false, onClose)
    fireEvent.click(screen.getByRole('button', { name: 'mark done' }))
    await waitFor(async () => {
      const op = await lastOp('done')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001' })
    })
    // unlike cancel, done is not leaving the item — the done chip confirms in place
    expect(onClose).not.toHaveBeenCalled()
  })

  it('card done: events have none — they reconcile in review', async () => {
    await renderDetail(makeItem({ kind: 'event', start: `${DAY}T14:00` }))
    expect(screen.queryByRole('button', { name: 'mark done' })).toBeNull()
    expect(screen.getByRole('button', { name: 'remove from frame' })).toBeDefined()
  })

  it('card done: series templates have none — their occurrences complete individually', async () => {
    await renderDetail(makeItem({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO', start: `${DAY}T09:00` }), true)
    expect(screen.queryByRole('button', { name: 'mark done' })).toBeNull()
    expect(screen.getByRole('button', { name: 'end series' })).toBeDefined()
  })

  it('card done: imported tasks keep the button — remove stays available too', async () => {
    await renderDetail(makeItem({ source: 'ticktick' }))
    expect(screen.getByRole('button', { name: 'mark done' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'remove from frame' })).toBeDefined()
  })

  it('card done: imported series template has neither done nor end series', async () => {
    await renderDetail(makeItem({ source: 'ticktick', recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO', start: `${DAY}T09:00` }), true)
    expect(screen.queryByRole('button', { name: 'mark done' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'end series' })).toBeNull()
  })

  it('card done: the check lives left of the title — row-style, not a foot button (user tweak 2026-11-29)', async () => {
    await renderDetail(makeItem())
    const check = screen.getAllByRole('button', { name: 'mark done' })[0]
    // same home as the rows: inside the titleline, before the title
    expect(check.closest('.detail-titleline')).not.toBeNull()
    expect((check as HTMLElement).previousElementSibling).toBeNull()
    expect(check.className).toContain('ui-check')
    // the foot's action span carries remove only — no ✓ done button remains there
    const foot = document.querySelector('.detail-actions')
    expect(foot?.textContent).not.toContain('done')
  })

  it('card done: a done item keeps the check as a filled, inert decoration', async () => {
    await renderDetail(makeItem({ completedAt: '2026-10-13T07:18' }))
    expect(screen.queryByRole('button', { name: 'mark done' })).toBeNull()
    const deco = document.querySelector('.detail-titleline .ui-check.is-on') as HTMLElement | null
    expect(deco).not.toBeNull()
    expect(deco?.getAttribute('aria-hidden')).toBe('true')
    expect(deco?.textContent).toBe('✓')
  })

  it('tada-created item: edit opens the inline form, prefilled, and saves', async () => {
    await renderDetail(makeItem({ notes: 'original note' }))
    fireEvent.click(screen.getByRole('button', { name: 'edit title and notes' }))
    expect((screen.getByLabelText('edit title') as HTMLInputElement).value).toBe('Finish EOY P1 Q3 marking')
    expect((screen.getByLabelText('edit notes') as HTMLTextAreaElement).value).toBe('original note')
    fireEvent.change(screen.getByLabelText('edit title'), { target: { value: 'Renamed task' } })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(async () => {
      const op = await lastOp('edit')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', title: 'Renamed task', notes: 'original note' })
    })
  })

  it('ticktick-imported item: provenance chip, no edit affordance', async () => {
    await renderDetail(makeItem({ source: 'ticktick' }))
    expect(screen.getByText('from ticktick')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'edit title and notes' })).toBeNull()
  })

  it('tada-created item: tags gain a remove × and a + tag pill that opens the picker', async () => {
    await freshReplica({
      items: [
        makeItem({ uid: 'aaaa1111-1111-4e6f-8000-0000000000a1', tags: ['home'] }),
        makeItem({ uid: 'aaaa2222-2222-4e6f-8000-0000000000a2', tags: ['ops'] }),
        makeItem({ tags: ['buy', 'errand'] }),
      ],
    })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByRole('button', { name: 'close' })
    await screen.findByRole('button', { name: 'remove tag buy' })
    fireEvent.click(screen.getByRole('button', { name: 'remove tag buy' }))
    await waitFor(async () => {
      const ops = await pendingOps()
      expect(ops.some((e) => e.op === 'tag' && e.args.action === 'remove' && e.args.tag === 'buy')).toBe(true)
    })
    // collapsed affordance is a pill; the input only exists once it's open
    expect(screen.queryByLabelText('add tag')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '+ tag' }))
    const input = screen.getByLabelText('add tag') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'home' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(async () => {
      const ops = await pendingOps()
      expect(ops.some((e) => e.op === 'tag' && e.args.action === 'add' && e.args.tag === 'home')).toBe(true)
    })
  })

  it('tag picker: existing tags drop down, tags on the item excluded, click adds', async () => {
    await freshReplica({
      items: [
        makeItem({ uid: 'aaaa1111-1111-4e6f-8000-0000000000a1', tags: ['home'] }),
        makeItem({ uid: 'aaaa2222-2222-4e6f-8000-0000000000a2', tags: ['ops'] }),
        makeItem({ tags: ['errand'] }),
      ],
    })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByRole('button', { name: 'close' })
    await screen.findByRole('button', { name: '+ tag' })
    fireEvent.click(screen.getByRole('button', { name: '+ tag' }))
    expect(await screen.findByRole('option', { name: 'add tag home' })).toBeDefined()
    expect(screen.getByRole('option', { name: 'add tag ops' })).toBeDefined()
    expect(screen.queryByRole('option', { name: 'add tag errand' })).toBeNull()
    fireEvent.mouseDown(screen.getByRole('option', { name: 'add tag ops' }))
    await waitFor(async () => {
      const ops = await pendingOps()
      expect(ops.some((e) => e.op === 'tag' && e.args.action === 'add' && e.args.tag === 'ops')).toBe(true)
    })
  })

  it('ticktick-imported item: tags are read-only, with the sync note', async () => {
    await renderDetail(makeItem({ source: 'ticktick', tags: ['from ticktick'] }))
    expect(screen.getByText('tags sync from ticktick')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'remove tag from ticktick' })).toBeNull()
    expect(screen.queryByLabelText('add tag')).toBeNull()
  })

  it('done item: tags stay read-only', async () => {
    await renderDetail(makeItem({ completedAt: '2026-10-13T07:18', tags: ['buy'] }))
    expect(screen.queryByRole('button', { name: 'remove tag buy' })).toBeNull()
    expect(screen.queryByLabelText('add tag')).toBeNull()
  })

  it('recoveries + reschedules fold into the item log at the card foot, oldest first (§10.56)', async () => {
    await renderDetail(
      makeItem({
        recoveries: [{ date: '2026-11-02', scheduledStart: '2026-11-02T09:00' }],
        reschedules: [{ from: '2026-11-05T09:00', to: '2026-11-05T18:30', at: '2026-11-03T16:41' }],
      }),
    )
    const fold = screen.getByText('item log (2)').closest('details')!
    expect(fold.open).toBe(false)
    // the fold is the last section — the uid line follows it
    expect(fold.nextElementSibling?.className).toContain('detail-uid')
    fireEvent.click(fold.querySelector('summary')!)
    expect(fold.open).toBe(true)
    // the missed slot (Nov 2) logs before the move (Nov 3)
    const labels = [...fold.querySelectorAll('.meta-label')].map((el) => el.textContent)
    expect(labels).toEqual(['↩ was', '→'])
    expect(
      screen.getByText((_, el) => el?.className === 'zone' && el.textContent === '(moved Tue 2026-11-03 · 16:41)'),
    ).toBeDefined()
    expect(screen.getByText((_, el) => el?.className === 'meta-value' && el.textContent === 'Mon 2026-11-02 09:00')).toBeDefined()
  })

  it('a lone reschedule still folds as the item log', async () => {
    await renderDetail(
      makeItem({
        reschedules: [{ from: '2026-11-05T09:00', to: '2026-11-05T18:30', at: '2026-11-03T16:41' }],
      }),
    )
    const fold = screen.getByText('item log (1)').closest('details')!
    expect(fold.open).toBe(false)
    fireEvent.click(fold.querySelector('summary')!)
    expect(fold.open).toBe(true)
    const labels = [...fold.querySelectorAll('.meta-label')].map((el) => el.textContent)
    expect(labels).toEqual(['→'])
  })

  it('no item log fold without recovery or reschedule history', async () => {
    await renderDetail(makeItem())
    expect(screen.queryByText('item log (0)')).toBeNull()
    expect(screen.queryByText((_, el) => el?.tagName === 'SUMMARY')).toBeNull()
  })

  it('urls in the title render as links (§10.67) — https only, rows untouched', async () => {
    await renderDetail(makeItem({ title: 'file https://example.com/t/1 by Friday.' }))
    const a = screen.getByRole('link', { name: 'https://example.com/t/1' })
    expect(a.getAttribute('href')).toBe('https://example.com/t/1')
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toContain('noreferrer')
    // the trailing period stays outside the link, as text
    expect(a.textContent).toBe('https://example.com/t/1')
    const title = document.querySelector('.detail-title')
    expect(title?.textContent).toBe('file https://example.com/t/1 by Friday.')
    expect(title?.querySelectorAll('a')).toHaveLength(1)
  })

  it('notes linkify too; http:// stays plain text', async () => {
    await renderDetail(makeItem({ notes: 'ref https://docs.example.com/a and http://old.example.com' }))
    expect(screen.getByRole('link', { name: 'https://docs.example.com/a' })).toBeDefined()
    // http:// is deliberately not a link — it only appears as plain text
    expect(screen.queryByRole('link', { name: /^http:\/\/old/ })).toBeNull()
    expect(screen.getByText((_, el) => el?.className === 'notes' && el.textContent?.includes('http://old.example.com'))).toBeDefined()
  })
})

describe('no-past schedule/defer (§10.66)', () => {
  function captureToasts() {
    const toasts: string[] = []
    setToastHandler((m) => toasts.push(m))
    return toasts
  }

  afterEach(() => vi.useRealTimers())

  it('the day picker floors at the card today; the time floor lifts off today', async () => {
    await renderDetail(makeItem())
    expect(screen.getByLabelText('day').getAttribute('min')).toBe(DAY)
    expect(screen.getByLabelText('time').getAttribute('min')).toMatch(/^\d{2}:\d{2}$/)
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-15' } })
    expect(screen.getByLabelText('time').getAttribute('min')).toBeNull()
  })

  it('scheduling onto a past day is blocked with a toast, no op issued', async () => {
    const toasts = captureToasts()
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-12' } })
    fireEvent.click(screen.getByRole('button', { name: 'schedule' }))
    expect(await pendingOps()).toHaveLength(0)
    expect(toasts).toContain("can't schedule into the past — pick today or later")
  })

  it('scheduling onto today before the clock is blocked — the minute floor (§10.66)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 9, 13, 14, 0)) // 2026-10-13 14:00 local — the pinned card-today
    const toasts = captureToasts()
    await renderDetail(makeItem())
    expect(screen.getByLabelText('time').getAttribute('min')).toBe('14:00')
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '13:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'schedule' }))
    expect(await pendingOps()).toHaveLength(0)
    expect(toasts).toContain("can't schedule into the past — pick a time later today")
  })

  it('the floor minute itself stays legal — now is never past', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 9, 13, 14, 0))
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '14:00' } })
    fireEvent.click(screen.getByRole('button', { name: 'schedule' }))
    await waitFor(async () => {
      const op = await lastOp('schedule')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', when: '2026-10-13T14:00', duration: '1h' })
    })
  })

  it('a future day keeps any time legal — the minute floor does not bind across days', async () => {
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '00:00' } })
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-15' } })
    fireEvent.click(screen.getByRole('button', { name: 'schedule' }))
    await waitFor(async () => {
      const op = await lastOp('schedule')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', when: '2026-10-15T00:00', duration: '1h' })
    })
  })

  it('deferring to a past day is blocked with a toast, no op issued', async () => {
    const toasts = captureToasts()
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-12' } })
    fireEvent.click(screen.getByRole('button', { name: 'defer' }))
    expect(await pendingOps()).toHaveLength(0)
    expect(toasts).toContain("can't defer into the past — pick today or later")
  })

  it('deferring to today is legal — today itself is never past (§10.66)', async () => {
    await renderDetail(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'defer' }))
    await waitFor(async () => {
      const op = await lastOp('defer')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', date: DAY })
    })
  })

  it('a prefilled past slot still renders; rescheduling it as-is is blocked until moved forward', async () => {
    const toasts = captureToasts()
    await renderDetail(makeItem({ start: '2026-10-12T09:00', duration: 'PT1H' }))
    // the min floor never clamps the displayed prefill — the past slot survives
    expect((screen.getByLabelText('day') as HTMLInputElement).value).toBe('2026-10-12')
    expect(screen.getByRole('button', { name: 'reschedule' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'reschedule' }))
    expect(await pendingOps()).toHaveLength(0)
    expect(toasts).toContain("can't schedule into the past — pick today or later")
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-15' } })
    fireEvent.click(screen.getByRole('button', { name: 'reschedule' }))
    await waitFor(async () => {
      const op = await lastOp('schedule')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', when: '2026-10-15T09:00', duration: '1h' })
    })
  })
})

describe('follow-on items (§10.32)', () => {
  it('add follow-on: form submits the parsed title+#tags with followsFrom', async () => {
    await renderDetail(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'add follow-on' }))
    fireEvent.change(screen.getByLabelText('new follow-on title'), { target: { value: 'Pick up keys #admin' } })
    fireEvent.submit(screen.getByLabelText('new follow-on title').closest('form')!)
    await waitFor(async () => {
      const op = await lastOp('add')
      expect(op?.args).toMatchObject({ title: 'Pick up keys', tags: ['admin'], followsFrom: 'abcd1234-4d5a-4e6f-8000-000000000001' })
      expect(typeof op?.args.uid).toBe('string') // offline-first: client-minted uid
    })
  })

  it('creating a follow-on opens the new item card on top of the stack', async () => {
    await renderDetail(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'add follow-on' }))
    fireEvent.change(screen.getByLabelText('new follow-on title'), { target: { value: 'Created follow-on' } })
    fireEvent.submit(screen.getByLabelText('new follow-on title').closest('form')!)
    await waitFor(() => expect(openDetailMock).toHaveBeenCalled())
    const op = await lastOp('add')
    expect(openDetailMock).toHaveBeenCalledWith((op!.args.uid as string))
  })

  it('series template: no follow-on affordance at all', async () => {
    await renderDetail(makeItem({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO' }), true)
    expect(screen.queryByRole('button', { name: 'add follow-on' })).toBeNull()
  })

  it('done item: follow-on still offered — any status attaches', async () => {
    await renderDetail(makeItem({ completedAt: '2026-10-13T07:18' }))
    expect(screen.getByRole('button', { name: 'add follow-on' })).toBeDefined()
  })

  it('follows row: predecessor title, click opens it', async () => {
    const pred = makeItem({ uid: 'abcd4242-4242-4e6f-8000-000000000042', title: 'Move in', completedAt: '2026-10-12T10:00' })
    await freshReplica({ items: [pred, makeItem({ followedFrom: pred.uid })] })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    expect(screen.getByText('Move in')).toBeDefined()
    fireEvent.click(screen.getByText('Move in'))
    expect(openDetailMock).toHaveBeenCalledWith('abcd4242-4242-4e6f-8000-000000000042')
  })

  it('dangling link: muted (missing item)', async () => {
    await freshReplica({ items: [makeItem({ followedFrom: '900e0000-0000-4e6f-8000-000000000009' })] })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    expect(screen.getByText('(missing item)')).toBeDefined()
  })

  it('follows row: detach is the x beside the predecessor title', async () => {
    const pred = makeItem({ uid: 'abcd4242-4242-4e6f-8000-000000000042', title: 'Move in' })
    await freshReplica({ items: [pred, makeItem({ followedFrom: pred.uid })] })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    fireEvent.click(screen.getByLabelText('detach follow-on link'))
    await waitFor(async () => {
      const op = await lastOp('followon')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', detach: true })
    })
  })

  it('unset link: "link a predecessor…" enters pick mode for this item', async () => {
    await renderDetail(makeItem())
    fireEvent.click(screen.getByText('link a predecessor…'))
    expect(openPickMock).toHaveBeenCalledWith({
      direction: 'predecessor',
      fixedUid: 'abcd1234-4d5a-4e6f-8000-000000000001',
      fixedTitle: 'Finish EOY P1 Q3 marking',
    })
  })

  it('follow-ons section: "link an existing item…" enters pick mode in the followon direction', async () => {
    await renderDetail(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'link existing item' }))
    expect(openPickMock).toHaveBeenCalledWith({
      direction: 'followon',
      fixedUid: 'abcd1234-4d5a-4e6f-8000-000000000001',
      fixedTitle: 'Finish EOY P1 Q3 marking',
    })
  })

  it('series template: no link affordances at all', async () => {
    await renderDetail(makeItem({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO' }), true)
    expect(screen.queryByText('link a predecessor…')).toBeNull()
    expect(screen.queryByRole('button', { name: 'link existing item' })).toBeNull()
    expect(screen.queryByLabelText('detach follow-on link')).toBeNull()
  })

  it('follow-ons list: each row opens its item', async () => {
    const fol = makeItem({ uid: 'f0111111-1111-4e6f-8000-0000000000f1', title: 'Book mover', followedFrom: 'abcd1234-4d5a-4e6f-8000-000000000001' })
    await freshReplica({ items: [makeItem(), fol] })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    expect(screen.getByText('Book mover')).toBeDefined()
    fireEvent.click(screen.getByText('Book mover'))
    expect(openDetailMock).toHaveBeenCalledWith('f0111111-1111-4e6f-8000-0000000000f1')
  })
})

describe('insert between follows and the current item (§10.53)', () => {
  async function withPred(over: Partial<Item> = {}) {
    const pred = makeItem({ uid: 'abcd4242-4242-4e6f-8000-000000000042', title: 'Move in' })
    await freshReplica({ items: [pred, makeItem({ followedFrom: pred.uid, ...over })] })
    return pred
  }

  it('linked follows row: "insert between…" opens the inline form', async () => {
    await withPred()
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    expect(screen.queryByLabelText('new between-item title')).toBeNull()
    fireEvent.click(screen.getByLabelText('insert an item between this one and what it follows'))
    expect(screen.getByLabelText('new between-item title')).toBeDefined()
  })

  it('submit sends followon insert with the parsed title+#tags', async () => {
    await withPred()
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    fireEvent.click(screen.getByLabelText('insert an item between this one and what it follows'))
    fireEvent.change(screen.getByLabelText('new between-item title'), { target: { value: 'Mid step #admin' } })
    fireEvent.submit(screen.getByLabelText('new between-item title').closest('form')!)
    await waitFor(async () => {
      const op = await lastOp('followon')
      expect(op?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', insert: 'Mid step', tags: ['admin'] })
    })
  })

  it('the created item card opens on top of the stack — same confirmation as add follow-on', async () => {
    await withPred()
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    fireEvent.click(screen.getByLabelText('insert an item between this one and what it follows'))
    fireEvent.change(screen.getByLabelText('new between-item title'), { target: { value: 'Mid step' } })
    fireEvent.submit(screen.getByLabelText('new between-item title').closest('form')!)
    await waitFor(() => expect(openDetailMock).toHaveBeenCalled())
    const op = await lastOp('followon')
    expect(openDetailMock).toHaveBeenCalledWith(op!.args.uid as string)
  })

  it('no insert affordance when no predecessor is set', async () => {
    await renderDetail(makeItem())
    expect(screen.queryByLabelText('insert an item between this one and what it follows')).toBeNull()
  })

  it('no insert affordance on a dangling link', async () => {
    await freshReplica({ items: [makeItem({ followedFrom: '900e0000-0000-4e6f-8000-000000000009' })] })
    render(withClient(<ItemDetail uid="abcd1234-4d5a-4e6f-8000-000000000001" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    expect(screen.queryByLabelText('insert an item between this one and what it follows')).toBeNull()
  })
})

describe('copy item link (§10.41)', () => {
  function stubClipboard(value: unknown) {
    Object.defineProperty(window.navigator, 'clipboard', { value, configurable: true })
  }

  it('copies the absolute /i/ URL and confirms with a toast', async () => {
    const toasts: string[] = []
    setToastHandler((m) => toasts.push(m))
    const writeText = vi.fn().mockResolvedValue(undefined)
    stubClipboard({ writeText })
    const item = makeItem()
    await renderDetail(item)
    fireEvent.click(screen.getByRole('button', { name: 'copy link to this item' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/i/${item.uid}`))
    expect(toasts).toContain('link copied')
  })

  it('a missing/denied clipboard says so on the toast instead of failing silently', async () => {
    const toasts: string[] = []
    setToastHandler((m) => toasts.push(m))
    stubClipboard(undefined)
    await renderDetail(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'copy link to this item' }))
    await waitFor(() => expect(toasts).toContain('could not copy — clipboard unavailable'))
  })
})

describe('blocked done confirm (§10.74)', () => {
  const PRED = 'aaaa7410-7410-4e6f-8000-00000000aaaa'

  afterEach(() => setConfirmBlockedHandler(null))

  async function renderSucc(predOver: Partial<Item> = {}) {
    const pred = makeItem({ uid: PRED, title: 'pred task', ...predOver })
    const succ = makeItem({ followedFrom: pred.uid })
    await freshReplica({ items: [pred, succ] })
    const view = render(withClient(<ItemDetail uid={succ.uid} dates={DATES} onClose={() => {}} />))
    await screen.findByRole('button', { name: 'close' })
    await screen.findByText((_, el) => el?.classList.contains('detail-title') === true && el.textContent?.includes(succ.title) === true)
    return { view, succ }
  }

  it('card done on a blocked item asks first; dismissing queues nothing, confirming queues the op', async () => {
    const { succ } = await renderSucc()
    const reqs: BlockedDoneRequest[] = []
    let resolve = (_ok: boolean) => {}
    setConfirmBlockedHandler((req) => {
      reqs.push(req)
      return new Promise<boolean>((r) => {
        resolve = r
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'mark done' }))
    await waitFor(() => expect(reqs).toEqual([{ title: succ.title, predecessor: 'pred task' }]))
    expect(await lastOp('done')).toBeNull()

    resolve(true)
    await waitFor(async () => expect((await lastOp('done'))?.args).toMatchObject({ ref: succ.uid }))
  })

  it('the follows meta marks an open predecessor; a done one carries no mark', async () => {
    const first = await renderSucc()
    expect(screen.getByText('not done')).toBeDefined()
    first.view.unmount()

    await renderSucc({ completedAt: '2026-10-13T09:30' })
    expect(screen.queryByText('not done')).toBeNull()
  })
})
