import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item } from '@tada/core'
import App from '../src/App.js'
import { TimelineView, dayLabel, isWeekend, nowPillFor } from '../src/components/TimelineView.js'
import { api } from '../src/lib/api.js'
import { openPick } from '../src/lib/pick.js'
import { addDays, todayLocal } from '../src/lib/time.js'

vi.mock('../src/lib/api.js', () => ({
  api: {
    listFloating: vi.fn(),
    listDay: vi.fn(),
    add: vi.fn(),
    done: vi.fn(),
    focus: vi.fn(),
    unschedule: vi.fn(),
    schedule: vi.fn(),
    cancel: vi.fn(),
    defer: vi.fn(),
    show: vi.fn(),
    review: vi.fn(),
    search: vi.fn(),
    chains: vi.fn(),
    followon: vi.fn(),
  },
}))

const apiMock = vi.mocked(api)

function makeItem(over: Partial<Item> = {}): Item {
  return {
    uid: 'abcd1234-test-item-uid',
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

const TODAY = todayLocal()
const YDAY = addDays(TODAY, -1)

const doneEntry = {
  uid: '0ae3c100-0000-4000-8000-000000000001',
  kind: 'task' as const,
  title: 'yesterday thing',
  outcome: 'done' as const,
  at: `${YDAY}T18:00`,
  tags: [],
}

function mockDays(scheduledToday: Item[] = []) {
  apiMock.listDay.mockImplementation(async (day: string) => ({
    type: 'day',
    date: day,
    day: {
      date: day,
      scheduled: day === TODAY ? scheduledToday : [],
      deferred: [],
      occurrences: [],
      done: day === YDAY ? [doneEntry] : [],
    },
  }))
}

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.removeItem('tada.tl.pos')
  apiMock.listFloating.mockResolvedValue({ type: 'floating', date: TODAY, items: [] })
  apiMock.chains.mockResolvedValue({ type: 'chains', counts: {} })
  mockDays()
})

describe('dayLabel', () => {
  it('date first, relative names bracketed on the near days', () => {
    // ( \w{3})? — a near day across a month boundary legitimately gains the
    // month token; the explicit boundary cases are pinned in the next test
    expect(dayLabel(TODAY)).toMatch(/^\w{3} \d{1,2} \(Today\)$/)
    expect(dayLabel(addDays(TODAY, 1))).toMatch(/^\w{3} \d{1,2}( \w{3})? \(Tomorrow\)$/)
    expect(dayLabel(addDays(TODAY, -1))).toMatch(/^\w{3} \d{1,2}( \w{3})? \(Yesterday\)$/)
    expect(dayLabel(addDays(TODAY, 5))).toMatch(/^\w{3} \d{1,2}( \w{3})?$/)
  })

  it('month boundaries: a near day in another month gains the month token — the once-a-month red, now pinned', () => {
    expect(dayLabel('2026-11-30', '2026-12-01')).toBe('Mon 30 Nov (Yesterday)')
    expect(dayLabel('2026-12-01', '2026-12-01')).toBe('Tue 1 (Today)') // same month — no token
    expect(dayLabel('2026-12-02', '2026-12-01')).toBe('Wed 2 (Tomorrow)') // same month as today — no token
    expect(dayLabel('2026-10-31', '2026-11-01')).toBe('Sat 31 Oct (Yesterday)')
    // same-month near days never carry the token
    expect(dayLabel('2026-11-29', '2026-11-29')).toBe('Sun 29 (Today)')
  })
})

describe('weekend day headers (§10.46)', () => {
  it('isWeekend flags Sat/Sun only', () => {
    expect(isWeekend('2026-10-31')).toBe(true) // Saturday
    expect(isWeekend('2026-11-01')).toBe(true) // Sunday
    expect(isWeekend('2026-10-30')).toBe(false) // Friday
    expect(isWeekend('2026-11-02')).toBe(false) // Monday
  })

  it('every rendered weekend section carries is-weekend; weekday sections do not', async () => {
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')
    const sections = [...container.querySelectorAll('.tl-day')]
    expect(sections.length).toBeGreaterThan(15)
    let weekends = 0
    for (const s of sections) {
      const [y, m, d] = s.getAttribute('data-day')!.split('-').map(Number)
      const weekend = new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0 || new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 6
      expect(s.classList.contains('is-weekend')).toBe(weekend)
      if (weekend) weekends++
    }
    expect(weekends).toBeGreaterThan(0)
  })
})

describe('opening position', () => {
  it("restores today's saved scroll position instead of centering now", async () => {
    localStorage.setItem('tada.tl.pos', JSON.stringify({ d: TODAY, y: 400 }))
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')
    const sc = container.querySelector('.tl-scroll')!
    await waitFor(() => expect(sc.scrollTop).toBe(400))
  })

  it('stale saved positions (a previous day) are ignored — opens centered on now', async () => {
    localStorage.setItem('tada.tl.pos', JSON.stringify({ d: '2020-01-01', y: 400 }))
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')
    // let the 450ms re-anchor window pass; the scrollIntoView stub is a no-op,
    // so a now-centered open means scrollTop never moves
    await new Promise((r) => setTimeout(r, 550))
    expect(container.querySelector('.tl-scroll')!.scrollTop).toBe(0)
  })

  it('corrupt or malformed saved positions are ignored', async () => {
    localStorage.setItem('tada.tl.pos', 'not json')
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')
    await new Promise((r) => setTimeout(r, 550))
    expect(container.querySelector('.tl-scroll')!.scrollTop).toBe(0)
  })
})

describe('vertical timeline', () => {
  it('orders the rail: done days above, today whole above the frame, future below', async () => {
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')

    const labels = [...container.querySelectorAll('.tl-dayname')].map((e) => e.textContent)
    expect(labels[0]).toBe(dayLabel(addDays(TODAY, -7)))
    expect(labels).toContain(dayLabel(YDAY))
    // today is one whole section between yesterday and the frame; the future rail starts at tomorrow
    expect(labels[labels.indexOf(dayLabel(YDAY)) + 1]).toBe(dayLabel(TODAY))
    expect(labels.filter((l) => l === dayLabel(TODAY))).toHaveLength(1)
    expect(labels[labels.length - 1]).toBe(dayLabel(addDays(TODAY, 10)))

    const frame = container.querySelector('.tl-frame')!
    const todaySection = container.querySelector(`[data-day="${TODAY}"]`)
    expect(todaySection).not.toBeNull()
    expect(todaySection!.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('floating quick actions: done and focus fire from the card', async () => {
    apiMock.listFloating.mockResolvedValue({ type: 'floating', date: TODAY, items: [makeItem()] })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Finish EOY P1 Q3 marking')

    fireEvent.click(screen.getByLabelText('mark done'))
    await waitFor(() => expect(apiMock.done).toHaveBeenCalledWith('abcd1234-test-item-uid'))

    fireEvent.click(screen.getByLabelText('toggle focus'))
    await waitFor(() => expect(apiMock.focus).toHaveBeenCalledWith('abcd1234-test-item-uid', true))
  })

  it('ticktick-imported rows carry the ⟳ provenance mark; tada-created rows do not', async () => {
    apiMock.listFloating.mockResolvedValue({
      type: 'floating',
      date: TODAY,
      items: [makeItem({ title: 'Imported thing', source: 'ticktick' }), makeItem({ title: 'Native thing' })],
    })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Imported thing')

    expect(screen.getByLabelText('synced from ticktick')).toBeDefined()
    const importedCard = screen.getByText('Imported thing').closest('.tl-card')!
    const nativeCard = screen.getByText('Native thing').closest('.tl-card')!
    expect(importedCard.querySelector('.tt-mark')).not.toBeNull()
    expect(nativeCard.querySelector('.tt-mark')).toBeNull()
  })

  it("today's schedule sits whole above the frame (done + plan in one section); unschedule pulls it back afloat", async () => {
    const todayDone = { ...doneEntry, uid: '0ae3c100-0000-4000-8000-00000000today', title: 'today morning thing', at: `${TODAY}T08:00` }
    apiMock.listDay.mockImplementation(async (day: string) => ({
      type: 'day',
      date: day,
      day: {
        date: day,
        scheduled: day === TODAY ? [makeItem({ start: `${TODAY}T09:00` })] : [],
        deferred: [],
        occurrences: [],
        done: day === TODAY ? [todayDone] : day === YDAY ? [doneEntry] : [],
      },
    }))
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Finish EOY P1 Q3 marking')

    const frame = container.querySelector('.tl-frame')!
    const card = screen.getByText('Finish EOY P1 Q3 marking').closest('.tl-card')!
    // the plan row precedes the frame...
    expect(card.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // ...in the single today section, done rows first then the plan by time
    const section = card.closest('.tl-day')!
    expect(section.getAttribute('data-day')).toBe(TODAY)
    const doneCard = screen.getByText('today morning thing').closest('.tl-card')!
    expect(doneCard.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(within(card).getByLabelText('unschedule'))
    await waitFor(() => expect(apiMock.unschedule).toHaveBeenCalledWith('abcd1234-test-item-uid'))
  })

  it('the add form captures a floating item', async () => {
    render(withClient(<TimelineView goDay={null} />))
    const input = screen.getByPlaceholderText('add a floating item…')
    fireEvent.change(input, { target: { value: 'new afloat thought' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(apiMock.add).toHaveBeenCalledWith({ title: 'new afloat thought', tags: [] }))
  })

  it('the add form lifts #tags out of the title', async () => {
    render(withClient(<TimelineView goDay={null} />))
    const input = screen.getByPlaceholderText('add a floating item…')
    fireEvent.change(input, { target: { value: 'milk #buy #buy' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(() => expect(apiMock.add).toHaveBeenCalledWith({ title: 'milk', tags: ['buy'] }))
  })

  it('a tags-only input keeps the add button disabled', async () => {
    render(withClient(<TimelineView goDay={null} />))
    const input = screen.getByPlaceholderText('add a floating item…')
    fireEvent.change(input, { target: { value: '#buy' } })
    const submit = input.closest('form')!.querySelector('button[type="submit"]') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    expect(apiMock.add).not.toHaveBeenCalled()
  })

  it('each future day offers a + that schedules straight onto that date', async () => {
    const tomorrow = addDays(TODAY, 1)
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')

    fireEvent.click(screen.getByLabelText(`add to ${dayLabel(tomorrow)}`))
    const title = screen.getByLabelText('item title')
    fireEvent.change(title, { target: { value: 'dentist' } })
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '14:30' } })
    fireEvent.submit(title.closest('form')!)

    await waitFor(() => expect(apiMock.add).toHaveBeenCalledWith({ title: 'dentist', tags: [], start: `${tomorrow}T14:30` }))
  })

  it('the per-day add lifts #tags out of the title too', async () => {
    const tomorrow = addDays(TODAY, 1)
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')

    fireEvent.click(screen.getByLabelText(`add to ${dayLabel(tomorrow)}`))
    const title = screen.getByLabelText('item title')
    fireEvent.change(title, { target: { value: 'dentist #checkup' } })
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '14:30' } })
    fireEvent.submit(title.closest('form')!)

    await waitFor(() =>
      expect(apiMock.add).toHaveBeenCalledWith({ title: 'dentist', tags: ['checkup'], start: `${tomorrow}T14:30` }),
    )
  })
})

describe('deferred items on the future rail (§10.33)', () => {
  const TARGET = addDays(TODAY, 3)

  it('a deferred item renders as a distinct undated row on its day, outside the scheduled list', async () => {
    apiMock.listDay.mockImplementation(async (day: string) => ({
      type: 'day',
      date: day,
      day: {
        date: day,
        scheduled:
          day === TODAY
            ? [makeItem({ title: 'Timed today', start: `${TODAY}T09:00` })]
            : day === TARGET
              ? [makeItem({ title: 'Timed later', start: `${TARGET}T08:00` })]
              : [],
        deferred: day === TARGET ? [makeItem({ uid: 'dddd1111-deferred-uid', title: 'Selarang follow-up', appearAfter: TARGET })] : [],
        occurrences: [],
        done: day === YDAY ? [doneEntry] : [],
      },
    }))
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Selarang follow-up')

    const section = container.querySelector(`[data-day="${TARGET}"]`)!
    const card = screen.getByText('Selarang follow-up').closest('.tl-card')!
    expect(section.contains(card)).toBe(true)
    // muted + marked, clearly distinct from the scheduled kind palette
    expect(card.className).toContain('is-muted')
    expect(screen.getByText('deferred — surfaces today')).toBeDefined()
    // undated: gutter dot, and the row sorts after the timed ones
    expect(card.closest('.tl-row')!.querySelector('.tl-time')!.textContent).toBe('·')
    const rows = [...section.querySelectorAll('.tl-items .tl-row')]
    expect(rows.at(-1)!.textContent).toContain('Selarang follow-up')
    const timedAt = rows.findIndex((r) => r.textContent!.includes('Timed later'))
    expect(timedAt).toBeGreaterThanOrEqual(0)
    expect(timedAt).toBeLessThan(rows.length - 1)
  })

  it('on the surface date itself the frame holds the item — no deferred row on today', async () => {
    apiMock.listDay.mockImplementation(async (day: string) => ({
      type: 'day',
      date: day,
      day: {
        date: day,
        scheduled: [],
        deferred: day === TODAY ? [makeItem({ appearAfter: TODAY })] : [],
        occurrences: [],
        done: day === YDAY ? [doneEntry] : [],
      },
    }))
    const { container } = render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')

    for (const section of [...container.querySelectorAll('.tl-day')].filter((s) => s.getAttribute('data-day') === TODAY)) {
      expect(section.textContent).not.toContain('Finish EOY P1 Q3 marking')
    }
    expect(screen.queryByText('deferred — surfaces today')).toBeNull()
  })
})

describe('follow-on chain glyphs (§10.32)', () => {
  it('rows mark chain membership: ⤷n for follow-ons, ↳ for followed-on-from; plain rows stay clean', async () => {
    apiMock.chains.mockResolvedValue({ type: 'chains', counts: { 'aaaa0001-counted-uid': 2 } })
    apiMock.listFloating.mockResolvedValue({
      type: 'floating',
      date: TODAY,
      items: [
        makeItem({ uid: 'aaaa0001-counted-uid', title: 'Has followons' }),
        makeItem({ uid: 'bbbb0002-followed-uid', title: 'Followed something', followedFrom: 'cccc0000-predecessor' }),
        makeItem({ uid: 'dddd0003-plain-uid', title: 'Plain' }),
      ],
    })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Has followons')
    expect(screen.getByLabelText('2 follow-ons')).toBeDefined()
    expect(screen.getByLabelText('followed on from another item')).toBeDefined()
    const plain = screen.getByText('Plain').closest('.tl-card')!
    expect(plain.querySelectorAll('.chain-mark').length).toBe(0)
  })

  it('done rows show the follow-on count from the chains map (snapshot entries carry no link fields)', async () => {
    apiMock.chains.mockResolvedValue({ type: 'chains', counts: { [doneEntry.uid]: 1 } })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('yesterday thing')
    await waitFor(() => expect(screen.getByLabelText('1 follow-on')).toBeDefined())
  })

  it('cancelled entries ride the done rail as decisions: struck, dimmed, marked (§10.57)', async () => {
    const cancelledEntry = {
      uid: '0ae3c100-0000-4000-8000-000000000002',
      kind: 'task' as const,
      title: 'dropped yesterday thing',
      outcome: 'cancelled' as const,
      at: `${YDAY}T10:30`,
      tags: [],
    }
    apiMock.listDay.mockImplementation(async (day: string) => ({
      type: 'day',
      date: day,
      day: {
        date: day,
        scheduled: [],
        deferred: [],
        occurrences: [],
        done: day === YDAY ? [doneEntry, cancelledEntry] : [],
      },
    }))
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('dropped yesterday thing')
    const card = screen.getByText('dropped yesterday thing').closest('.tl-card')!
    expect(card.className).toContain('is-cancelled')
    expect(screen.getByText('cancelled')).toBeDefined()
    // the done entry beside it stays a plain ✓ row
    const doneCard = screen.getByText('yesterday thing').closest('.tl-card')!
    expect(doneCard.className).not.toContain('is-cancelled')
  })
})

describe('follow-on pick mode (§10.35)', () => {
  it('banner text reflects the direction; clicking a timeline title lands followon and clears the mode', async () => {
    apiMock.followon.mockResolvedValue({ type: 'item', item: makeItem() })
    const picked = makeItem({ uid: 'eeee0004-picked-uid', title: 'Picked thing' })
    apiMock.listFloating.mockResolvedValue({ type: 'floating', date: TODAY, items: [picked] })
    render(withClient(<App />))
    await screen.findByText('Picked thing')

    openPick({ direction: 'predecessor', fixedUid: 'bbbb0002-fixed-uid', fixedTitle: 'Fixed thing' })
    await screen.findByText(/pick what "Fixed thing" follows on from/)

    fireEvent.click(screen.getByText('Picked thing'))
    await waitFor(() => expect(apiMock.followon).toHaveBeenCalledWith({ ref: 'bbbb0002-fixed-uid', after: 'eeee0004-picked-uid' }))
    await waitFor(() => expect(screen.queryByText(/pick what "Fixed thing" follows on from/)).toBeNull())
  })

  it('pick mode is read-only: check, star, and unschedule are disabled on cards', async () => {
    const scheduled = makeItem({ uid: 'cccc0006-sched-uid', title: 'Scheduled thing', start: `${TODAY}T09:00` })
    apiMock.listFloating.mockResolvedValue({
      type: 'floating',
      date: TODAY,
      items: [makeItem({ uid: 'eeee0005-float-uid', title: 'Floating thing' })],
    })
    mockDays([scheduled])
    render(
      withClient(
        <TimelineView
          goDay={null}
          pick={{ direction: 'followon', fixedUid: 'bbbb0002-fixed-uid', fixedTitle: 'Fixed thing' }}
          onPick={vi.fn()}
        />,
      ),
    )
    await screen.findByText('Floating thing')
    // every mutating control on pickable cards is inert — a stray tap cannot
    // complete, re-focus, unschedule, or drag while picking (§10.35)
    for (const check of screen.getAllByLabelText('mark done')) {
      expect((check as HTMLButtonElement).disabled).toBe(true)
    }
    expect((screen.getByLabelText('toggle focus') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('unschedule') as HTMLButtonElement).disabled).toBe(true)
    expect(apiMock.done).not.toHaveBeenCalled()
  })

  it('cancel button leaves pick mode without calling the api', async () => {
    render(withClient(<App />))
    await screen.findByText('yesterday thing')
    openPick({ direction: 'followon', fixedUid: 'bbbb0002-fixed-uid', fixedTitle: 'Fixed thing' })
    await screen.findByText(/pick an item to follow on from/)
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    await waitFor(() => expect(screen.queryByText(/pick an item to follow on from/)).toBeNull())
    expect(apiMock.followon).not.toHaveBeenCalled()
  })
})

describe('app shell', () => {
  it('review opens as the side panel and closes again', async () => {
    apiMock.review.mockResolvedValue({
      type: 'review',
      report: {
        date: TODAY,
        zone: 'Asia/Singapore',
        events: [],
        done: [],
        floated: [],
      },
    })
    render(withClient(<App />))
    await waitFor(() => expect(apiMock.listFloating).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: 'review' }))
    await waitFor(() => expect(apiMock.review).toHaveBeenCalledWith(TODAY))
    expect(await screen.findByText(/on this day/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'close review' }))
    await waitFor(() => expect(screen.queryByText(/on this day/)).toBeNull())
  })
})

/* --- now pill (regression: on phone it froze on "▼ now" while browsing the
   future, because the pill decision compared the now-line against the
   scroller's rect — which moves WITH the page when the page is the scroller,
   making the test scroll-invariant; the boundary must be the viewport) --- */

describe('now pill geometry (nowPillFor)', () => {
  const H = 800
  const M = H * 0.3 // the 30% hysteresis margin

  it('now-line above the window (browsing the future) → pill at the top, pointing up', () => {
    expect(nowPillFor(-2000, 0, H)).toBe('top')
  })

  it('now-line below the window (browsing the past) → pill at the bottom, pointing down', () => {
    expect(nowPillFor(3000, 0, H)).toBe('bottom')
  })

  it('now-line inside the window → no pill', () => {
    expect(nowPillFor(H / 2, 0, H)).toBeNull()
  })

  it('holds the 30% margin before showing — no nag the moment the line slips off', () => {
    expect(nowPillFor(-M + 1, 0, H)).toBeNull()
    expect(nowPillFor(-M - 1, 0, H)).toBe('top')
    expect(nowPillFor(H + M - 1, 0, H)).toBeNull()
    expect(nowPillFor(H + M + 1, 0, H)).toBe('bottom')
  })

  it('works against a lowered window top (desktop scroller below the topbar)', () => {
    expect(nowPillFor(40, 60, H)).toBeNull() // just under the window's top edge, inside margin
    expect(nowPillFor(-200, 60, H)).toBe('top') // past the margin (60 - 240 = -180)
  })
})
