import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from '../src/App.js'
import { TimelineView, dayLabel, isWeekend, nowPillFor } from '../src/components/TimelineView.js'
import { openPick } from '../src/lib/pick.js'
import { addDays, todayLocal } from '../src/lib/time.js'
import { freshReplica, makeItem, pendingOps, type SeedOptions } from './replica.js'
import { setConfirmBlockedHandler, type BlockedDoneRequest } from '../src/lib/confirm.js'
import type { Snapshot } from '@tada/core'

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

/** Base replica: yesterday's snapshot carries the standard await anchor row. */
async function seedBase(extra: SeedOptions = {}): Promise<void> {
  const ydaySnapshot: Snapshot = { date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }
  await freshReplica({ ...extra, snapshots: [...(extra.snapshots ?? []), ydaySnapshot] })
}

/** The pending outbox entry for one op (latest match). */
async function lastOp(op: string): Promise<{ args: Record<string, unknown> } | null> {
  const ops = (await pendingOps()).filter((e) => e.op === op)
  return ops.length ? ops[ops.length - 1] : null
}

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

beforeEach(async () => {
  localStorage.removeItem('tada.tl.pos')
  await seedBase()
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
    await freshReplica({
      items: [makeItem()],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Finish EOY P1 Q3 marking')

    // focus first: once done lands locally the item leaves the frame
    fireEvent.click(screen.getByLabelText('toggle focus'))
    await waitFor(async () => expect((await lastOp('focus'))?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001', on: true }))

    fireEvent.click(screen.getByLabelText('mark done'))
    await waitFor(async () => expect((await lastOp('done'))?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001' }))
  })

  it('ticktick-imported rows carry the ⟳ provenance mark; tada-created rows do not', async () => {
    await seedBase({ items: [makeItem({ uid: 'aaaa1111-1111-4e6f-8000-0000000000aa', title: 'Imported thing', source: 'ticktick' }), makeItem({ uid: 'bbbb2222-2222-4e6f-8000-0000000000bb', title: 'Native thing' })] })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Imported thing')

    expect(screen.getByLabelText('synced from ticktick')).toBeDefined()
    const importedCard = screen.getByText('Imported thing').closest('.tl-card')!
    const nativeCard = screen.getByText('Native thing').closest('.tl-card')!
    expect(importedCard.querySelector('.tt-mark')).not.toBeNull()
    expect(nativeCard.querySelector('.tt-mark')).toBeNull()
  })

  it("today's schedule sits whole above the frame (done + plan in one section); unschedule pulls it back afloat", async () => {
    const todayDone = { ...doneEntry, uid: '0ae3c100-0000-4000-8000-0000000000f0', title: 'today morning thing', at: `${TODAY}T08:00` }
    await freshReplica({
      items: [makeItem({ start: `${TODAY}T09:00` })],
      snapshots: [
        { date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] },
        { date: TODAY, timeZone: 'Asia/Singapore', entries: [todayDone] },
      ],
    })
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
    await waitFor(async () => expect((await lastOp('unschedule'))?.args).toMatchObject({ ref: 'abcd1234-4d5a-4e6f-8000-000000000001' }))
  })

  it('the add form captures a floating item', async () => {
    render(withClient(<TimelineView goDay={null} />))
    const input = screen.getByPlaceholderText('add a floating item…')
    fireEvent.change(input, { target: { value: 'new afloat thought' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(async () => expect((await lastOp('add'))?.args).toMatchObject({ title: 'new afloat thought', tags: [] }))
  })

  it('the add form lifts #tags out of the title', async () => {
    render(withClient(<TimelineView goDay={null} />))
    const input = screen.getByPlaceholderText('add a floating item…')
    fireEvent.change(input, { target: { value: 'milk #buy #buy' } })
    fireEvent.submit(input.closest('form')!)
    await waitFor(async () => expect((await lastOp('add'))?.args).toMatchObject({ title: 'milk', tags: ['buy'] }))
  })

  it('a tags-only input keeps the add button disabled', async () => {
    render(withClient(<TimelineView goDay={null} />))
    const input = screen.getByPlaceholderText('add a floating item…')
    fireEvent.change(input, { target: { value: '#buy' } })
    const submit = input.closest('form')!.querySelector('button[type="submit"]') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    expect(await pendingOps()).toHaveLength(0)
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

    await waitFor(async () => expect((await lastOp('add'))?.args).toMatchObject({ title: 'dentist', tags: [], start: `${tomorrow}T14:30` }))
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

    await waitFor(async () =>
      expect((await lastOp('add'))?.args).toMatchObject({ title: 'dentist', tags: ['checkup'], start: `${tomorrow}T14:30` }),
    )
  })
})

describe('deferred items on the future rail (§10.33)', () => {
  const TARGET = addDays(TODAY, 3)

  it('a deferred item renders as a distinct undated row on its day, outside the scheduled list', async () => {
    await freshReplica({
      items: [
        makeItem({ uid: 'aaaa1111-1111-4e6f-8000-00000000aaaa', title: 'Timed today', start: `${TODAY}T09:00` }),
        makeItem({ uid: 'aaaa2222-2222-4e6f-8000-00000000bbbb', title: 'Timed later', start: `${TARGET}T08:00` }),
        makeItem({ uid: 'dddd1111-1111-4e6f-8000-00000000dddd', title: 'Selarang follow-up', appearAfter: TARGET }),
      ],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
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
    await freshReplica({
      items: [makeItem({ appearAfter: TODAY })],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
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
    await freshReplica({
      items: [
        makeItem({ uid: 'aaaa0001-0001-4e6f-8000-00000000aaaa', title: 'Has followons' }),
        makeItem({ uid: 'aaaa0002-0002-4e6f-8000-00000000aaaa', title: 'First follow-on', followedFrom: 'aaaa0001-0001-4e6f-8000-00000000aaaa' }),
        makeItem({ uid: 'aaaa0003-0003-4e6f-8000-00000000aaaa', title: 'Second follow-on', followedFrom: 'aaaa0001-0001-4e6f-8000-00000000aaaa' }),
        makeItem({ uid: 'bbbb0002-0002-4e6f-8000-00000000bbbb', title: 'Followed something', followedFrom: 'cccc0000-0000-4e6f-8000-00000000cccc' }),
        makeItem({ uid: 'dddd0003-0003-4e6f-8000-00000000dddd', title: 'Plain' }),
      ],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Has followons')
    await waitFor(() => expect(screen.getByLabelText('2 follow-ons')).toBeDefined())
    expect(screen.getAllByLabelText('followed on from another item').length).toBeGreaterThan(0)
    const plain = screen.getByText('Plain').closest('.tl-card')!
    expect(plain.querySelectorAll('.chain-mark').length).toBe(0)
  })

  it('done rows show the follow-on count from the chains map (snapshot entries carry no link fields)', async () => {
    await freshReplica({
      items: [makeItem({ uid: 'eeee9999-9999-4e6f-8000-00000000eeee', title: 'the follow-on', followedFrom: doneEntry.uid })],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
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
    await freshReplica({
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry, cancelledEntry] }],
    })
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
    await freshReplica({
      items: [
        makeItem({ uid: 'eeee0004-0004-4e6f-8000-00000000eeee', title: 'Picked thing' }),
        makeItem({ uid: 'bbbb0002-0002-4e6f-8000-00000000bbbb', title: 'Fixed thing' }),
      ],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
    render(withClient(<App />))
    await screen.findByText('Picked thing')

    openPick({ direction: 'predecessor', fixedUid: 'bbbb0002-0002-4e6f-8000-00000000bbbb', fixedTitle: 'Fixed thing' })
    await screen.findByText(/pick what "Fixed thing" follows on from/)

    fireEvent.click(screen.getByText('Picked thing'))
    await waitFor(async () => expect((await lastOp('followon'))?.args).toMatchObject({ ref: 'bbbb0002-0002-4e6f-8000-00000000bbbb', after: 'eeee0004-0004-4e6f-8000-00000000eeee' }))
    await waitFor(() => expect(screen.queryByText(/pick what "Fixed thing" follows on from/)).toBeNull())
  })

  it('pick mode is read-only: check, star, and unschedule are disabled on cards', async () => {
    await freshReplica({
      items: [
        makeItem({ uid: 'eeee0005-0005-4e6f-8000-00000000eeee', title: 'Floating thing' }),
        makeItem({ uid: 'cccc0006-0006-4e6f-8000-00000000cccc', title: 'Scheduled thing', start: `${TODAY}T09:00` }),
      ],
      snapshots: [{ date: YDAY, timeZone: 'Asia/Singapore', entries: [doneEntry] }],
    })
    render(
      withClient(
        <TimelineView
          goDay={null}
          pick={{ direction: 'followon', fixedUid: 'bbbb0002-0002-4e6f-8000-00000000bbbb', fixedTitle: 'Fixed thing' }}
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
    expect(await pendingOps()).toHaveLength(0)
  })

  it('cancel button leaves pick mode without calling the api', async () => {
    render(withClient(<App />))
    await screen.findByText('yesterday thing')
    openPick({ direction: 'followon', fixedUid: 'bbbb0002-0002-4e6f-8000-00000000bbbb', fixedTitle: 'Fixed thing' })
    await screen.findByText(/pick an item to follow on from/)
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    await waitFor(() => expect(screen.queryByText(/pick an item to follow on from/)).toBeNull())
    expect(await pendingOps()).toHaveLength(0)
  })
})

describe('app shell', () => {
  it('review opens as the side panel and closes again', async () => {
    render(withClient(<App />))
    await screen.findByText('yesterday thing')

    fireEvent.click(screen.getByRole('button', { name: 'review' }))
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

describe('blocked follow-on rows (§10.74)', () => {
  const PRED = 'aaaa7410-7410-4e6f-8000-00000000aaaa'
  const SUCC = 'aaaa7410-7410-4e6f-8000-00000000bbbb'

  /** Recorder handler — the real dialog lives in App (tested below); these
   *  drive TimelineView's gate routing directly. */
  function recordConfirm(): { reqs: BlockedDoneRequest[]; answer: (ok: boolean) => void } {
    const reqs: BlockedDoneRequest[] = []
    let resolve = (_ok: boolean) => {}
    setConfirmBlockedHandler((req) => {
      reqs.push(req)
      return new Promise<boolean>((r) => {
        resolve = r
      })
    })
    return { reqs, answer: (ok: boolean) => resolve(ok) }
  }

  afterEach(() => setConfirmBlockedHandler(null))

  const seedBlocked = () =>
    seedBase({
      items: [
        makeItem({ uid: PRED, title: 'Renew car insurance' }),
        makeItem({ uid: SUCC, title: 'Renew road tax', followedFrom: PRED }),
      ],
    })

  it('a row whose predecessor is still open greys out and names the wait; the clear row stays normal', async () => {
    await seedBlocked()
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Renew road tax')
    const succCard = screen.getByText('Renew road tax').closest('.tl-card')!
    await waitFor(() => expect(succCard.className).toContain('is-blocked'))
    expect(
      screen.getByText(
        (_, el) => el?.classList.contains('ui-card-blocked-text') === true && el.textContent?.includes('Renew car insurance') === true,
      ),
    ).toBeDefined()
    const predCard = screen.getByText('Renew car insurance').closest('.tl-card')!
    expect(predCard.className).not.toContain('is-blocked')
  })

  it('checking a blocked row asks first — dismissing queues nothing, confirming queues done', async () => {
    await seedBlocked()
    const { reqs, answer } = recordConfirm()
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Renew road tax')
    const succCard = screen.getByText('Renew road tax').closest('.tl-card')!
    await waitFor(() => expect(succCard.className).toContain('is-blocked'))

    fireEvent.click(within(succCard).getByLabelText('mark done'))
    await waitFor(() => expect(reqs).toEqual([{ title: 'Renew road tax', predecessor: 'Renew car insurance' }]))
    expect(await lastOp('done')).toBeNull()

    answer(false)
    await new Promise((r) => setTimeout(r, 0))
    expect(await lastOp('done')).toBeNull()

    fireEvent.click(within(succCard).getByLabelText('mark done'))
    await waitFor(() => expect(reqs).toHaveLength(2))
    answer(true)
    await waitFor(async () => expect((await lastOp('done'))?.args).toMatchObject({ ref: SUCC }))
  })

  it('a clear chain completes without asking — a done predecessor does not block', async () => {
    await seedBase({
      items: [
        makeItem({ uid: PRED, title: 'Renew car insurance', completedAt: '2026-12-04T09:30' }),
        makeItem({ uid: SUCC, title: 'Renew road tax', followedFrom: PRED }),
      ],
    })
    const { reqs, answer } = recordConfirm()
    render(withClient(<TimelineView goDay={null} />))
    await screen.findByText('Renew road tax')
    const succCard = screen.getByText('Renew road tax').closest('.tl-card')!
    fireEvent.click(within(succCard).getByLabelText('mark done'))
    await waitFor(async () => expect((await lastOp('done'))?.args).toMatchObject({ ref: SUCC }))
    expect(reqs).toEqual([])
    void answer
  })

  it('full app: the confirm dialog rides above the stack — Escape dismisses as cancel, the button queues done', async () => {
    await seedBlocked()
    render(withClient(<App initialLaunch={null} />))
    await screen.findByText('Renew road tax')
    const succCard = screen.getByText('Renew road tax').closest('.tl-card')!
    await waitFor(() => expect(succCard.className).toContain('is-blocked'))

    fireEvent.click(within(succCard).getByLabelText('mark done'))
    const dlg = await screen.findByRole('dialog', { name: 'confirm out-of-order done' })
    expect(dlg.textContent).toContain('Renew car insurance')

    // Escape is consumed by the confirm — no op queued, the dialog just closes
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'confirm out-of-order done' })).toBeNull())
    expect(await lastOp('done')).toBeNull()

    // ask again → "mark done anyway" proceeds with the same optimistic op
    fireEvent.click(within(succCard).getByLabelText('mark done'))
    await screen.findByRole('dialog', { name: 'confirm out-of-order done' })
    fireEvent.click(screen.getByRole('button', { name: 'mark done anyway' }))
    await waitFor(async () => expect((await lastOp('done'))?.args).toMatchObject({ ref: SUCC }))
  })
})
