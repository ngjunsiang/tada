import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item, Occurrence } from '@tada/core'
import { TimelineView, dayLabel } from '../src/components/TimelineView.js'
import { ItemDetail } from '../src/components/ItemDetail.js'
import { SeriesRulePicker } from '../src/components/SeriesRulePicker.js'
import { weekdayCode, ruleFromPicked, parsePickedRule, nextOccurrences, isWeekdayFill } from '../src/lib/series.js'
import { addDays, todayLocal } from '../src/lib/time.js'
import { api } from '../src/lib/api.js'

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
    edit: vi.fn(),
    tag: vi.fn(),
    tags: vi.fn(),
    show: vi.fn(),
    chains: vi.fn(),
    followon: vi.fn(),
  },
}))

vi.mock('../src/lib/detail.js', () => ({
  openDetail: vi.fn(),
  setDetailHandler: vi.fn(),
}))

vi.mock('../src/lib/pick.js', () => ({
  openPick: vi.fn(),
  setPickHandler: vi.fn(),
}))

import { openDetail } from '../src/lib/detail.js'
const openDetailMock = vi.mocked(openDetail)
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

const DAY = '2026-10-13'
const DATES = [DAY, '2026-10-14', '2026-10-15']

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('series rule lib (§10.54)', () => {
  it('weekdayCode maps dates to RRULE codes', () => {
    expect(weekdayCode('2026-10-13')).toBe('TU') // Tuesday
    expect(weekdayCode('2026-11-01')).toBe('SU') // Sunday
    expect(weekdayCode('2026-10-16')).toBe('FR') // Friday
  })

  it('rule round-trips through the picker', () => {
    const rules = [
      'FREQ=DAILY;INTERVAL=1',
      'FREQ=DAILY;INTERVAL=3',
      'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR',
      'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR',
      'FREQ=MONTHLY;INTERVAL=1',
      'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1',
      'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=-1',
      'FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH',
      'FREQ=MONTHLY;INTERVAL=2;BYDAY=-1MO,-1SU',
    ]
    for (const rule of rules) {
      expect(ruleFromPicked(parsePickedRule(rule)!)).toBe(rule)
    }
  })

  it('isWeekdayFill tracks the weekday chips, whatever the interval (§10.60)', () => {
    expect(isWeekdayFill(parsePickedRule('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR')!)).toBe(true)
    expect(isWeekdayFill(parsePickedRule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR')!)).toBe(true)
    // any other chip set never lights the fill
    expect(isWeekdayFill(parsePickedRule('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR,SA')!)).toBe(false)
    expect(isWeekdayFill(parsePickedRule('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO')!)).toBe(false)
    expect(isWeekdayFill(parsePickedRule('FREQ=WEEKLY;INTERVAL=1')!)).toBe(false)
    expect(isWeekdayFill({ freq: 'daily', interval: 1, byday: [] })).toBe(false)
  })

  it('rules the presets cannot express parse to null', () => {
    expect(parsePickedRule('FREQ=WEEKLY;BYDAY=MO;COUNT=5')).toBeNull()
    expect(parsePickedRule('FREQ=MONTHLY;BYDAY=2MO')).toBeNull()
    expect(parsePickedRule('FREQ=WEEKLY;BYDAY=XY')).toBeNull()
    expect(parsePickedRule('FREQ=YEARLY')).toBeNull()
    expect(parsePickedRule('FREQ=WEEKLY;INTERVAL=0')).toBeNull()
    expect(parsePickedRule('garbage')).toBeNull()
    // BYMONTHDAY is monthly-only, and only the last-day form is expressible
    expect(parsePickedRule('FREQ=MONTHLY;BYMONTHDAY=15')).toBeNull()
    expect(parsePickedRule('FREQ=WEEKLY;BYMONTHDAY=-1')).toBeNull()
    // a weekly rule without BYDAY is picker-expressible (anchor's weekday)
    expect(parsePickedRule('FREQ=WEEKLY')).toEqual({ freq: 'weekly', interval: 1, byday: [], last: false })
    expect(parsePickedRule('FREQ=MONTHLY;BYMONTHDAY=-1')).toEqual({ freq: 'monthly', interval: 1, byday: [], last: true })
  })

  it('daily preview steps by the interval', () => {
    expect(nextOccurrences({ freq: 'daily', interval: 3, byday: [] }, '2026-10-01', 3)).toEqual([
      '2026-10-01',
      '2026-10-04',
      '2026-10-07',
    ])
  })

  it('weekly preview walks MO-anchored interval blocks over the picked weekdays', () => {
    // Wed 2026-10-07; its MO-anchored week is Oct 5–11; interval 2 skips a week
    expect(nextOccurrences({ freq: 'weekly', interval: 2, byday: ['WE', 'FR'] }, '2026-10-07', 4)).toEqual([
      '2026-10-07',
      '2026-10-09',
      '2026-10-21',
      '2026-10-23',
    ])
  })

  it('weekdays preview hops the weekend (Fri anchor → Mon, Tue)', () => {
    expect(nextOccurrences({ freq: 'weekly', interval: 1, byday: ['MO', 'TU', 'WE', 'TH', 'FR'] }, '2026-10-16', 3)).toEqual([
      '2026-10-16',
      '2026-10-19',
      '2026-10-20',
    ])
  })

  it('monthly preview keeps the anchor day-of-month and skips short months', () => {
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [] }, '2026-01-31', 3)).toEqual([
      '2026-01-31',
      '2026-03-31',
      '2026-05-31',
    ])
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [] }, '2026-10-13', 3)).toEqual([
      '2026-10-13',
      '2026-11-13',
      '2026-12-13',
    ])
  })

  it('monthly-last preview takes each month-end, leap months included', () => {
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [], last: true }, '2026-11-09', 3)).toEqual([
      '2026-11-30',
      '2026-12-31',
      '2027-01-31',
    ])
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [], last: true }, '2027-12-15', 3)).toEqual([
      '2027-12-31',
      '2028-01-31',
      '2028-02-29',
    ])
    expect(nextOccurrences({ freq: 'monthly', interval: 2, byday: [], last: true }, '2027-01-20', 3)).toEqual([
      '2027-01-31',
      '2027-03-31',
      '2027-05-31',
    ])
  })

  it('monthly last-weekday rules parse strict and round-trip (§10.71)', () => {
    expect(parsePickedRule('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH')).toEqual({ freq: 'monthly', interval: 1, byday: [], last: false, lastByday: ['TH'] })
    expect(parsePickedRule('FREQ=MONTHLY;INTERVAL=2;BYDAY=-1SU,-1MO')).toEqual({ freq: 'monthly', interval: 2, byday: [], last: false, lastByday: ['MO', 'SU'] })
    // only the last-weekday ordinal form is expressible
    expect(parsePickedRule('FREQ=MONTHLY;INTERVAL=1;BYDAY=TH')).toBeNull()
    expect(parsePickedRule('FREQ=MONTHLY;INTERVAL=1;BYDAY=TH;BYSETPOS=-1')).toBeNull()
    // BYMONTHDAY and BYDAY intersect — not expressible together
    expect(parsePickedRule('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1;BYDAY=-1TH')).toBeNull()
    expect(parsePickedRule('FREQ=MONTHLY;INTERVAL=1;BYDAY=')).toBeNull()
  })

  it('monthly last-weekday preview takes each month-end weekday (§10.71)', () => {
    // Dec 2026's last Thursday is the 31st, then Jan 28 / Feb 25
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [], lastByday: ['TH'] }, '2026-12-01', 3)).toEqual([
      '2026-12-31',
      '2027-01-28',
      '2027-02-25',
    ])
    expect(nextOccurrences({ freq: 'monthly', interval: 2, byday: [], lastByday: ['FR'] }, '2026-12-01', 3)).toEqual([
      '2026-12-25',
      '2027-02-26',
      '2027-04-30',
    ])
    // canonical chip order is not chronological within a month — a month
    // ending Monday puts its last Sunday (29th) before its last Monday (30th)
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [], lastByday: ['MO', 'SU'] }, '2026-11-15', 4)).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-27',
      '2026-12-28',
    ])
    // an anchor past its month's slot skips to the next month
    expect(nextOccurrences({ freq: 'monthly', interval: 1, byday: [], lastByday: ['TH'] }, '2027-01-29', 2)).toEqual([
      '2027-02-25',
      '2027-03-25',
    ])
  })
})

describe('SeriesRulePicker', () => {
  function renderPicker(rule: string, anchorDay = DAY) {
    const onChange = vi.fn()
    render(<SeriesRulePicker rule={rule} onChange={onChange} anchorDay={anchorDay} />)
    return onChange
  }

  it('shows the cadence buttons, weekday chips and the preview line', () => {
    renderPicker('FREQ=WEEKLY;INTERVAL=1;BYDAY=TU')
    expect(screen.getByRole('button', { name: 'repeats weekly' }).className).toContain('is-active')
    expect(screen.getByRole('button', { name: 'Tuesday' }).className).toContain('is-active')
    expect(screen.getByLabelText('upcoming occurrences preview').textContent).toContain('Tue 13')
  })

  it('switching cadence emits the matching rule', () => {
    const onChange = renderPicker('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU')
    fireEvent.click(screen.getByRole('button', { name: 'repeats daily' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=DAILY;INTERVAL=2')
  })

  it('a weekly rule without BYDAY surfaces the anchor weekday', () => {
    renderPicker('FREQ=WEEKLY;INTERVAL=1', '2026-10-16')
    expect(screen.getByRole('button', { name: 'Friday' }).className).toContain('is-active')
  })

  it('the weekdays fill shows only in the weekly chip row (§10.60)', () => {
    renderPicker('FREQ=DAILY;INTERVAL=1')
    expect(screen.queryByRole('button', { name: 'weekdays' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'day of month' })).toBeNull()
  })

  it('monthly gains the last-day-of-month convenience (§10.60)', () => {
    renderPicker('FREQ=MONTHLY;INTERVAL=1')
    expect(screen.queryByRole('button', { name: 'weekdays' })).toBeNull()
    expect(screen.getByRole('button', { name: 'day of month' })).toBeDefined()
  })

  it('the weekdays fill writes the work-week chips, keeping the interval', () => {
    const weekly = renderPicker('FREQ=WEEKLY;INTERVAL=1', '2026-10-16')
    fireEvent.click(screen.getByRole('button', { name: 'weekdays' }))
    expect(weekly).toHaveBeenCalledWith('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR')
  })

  it('the fill at interval 2 keeps every-N-weeks', () => {
    const onChange = renderPicker('FREQ=WEEKLY;INTERVAL=2;BYDAY=FR')
    fireEvent.click(screen.getByRole('button', { name: 'weekdays' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR')
  })

  it('tapping a lit weekdays fill collapses to the anchor weekday (a lit tap must do something visible)', () => {
    const onChange = renderPicker('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR', '2026-10-16')
    fireEvent.click(screen.getByRole('button', { name: 'weekdays' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=WEEKLY;INTERVAL=1;BYDAY=FR')
  })

  it('tapping a lit last-day convenience returns monthly to the anchor day-of-month', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1')
    fireEvent.click(screen.getByRole('button', { name: 'day of month' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1')
  })

  it('a work-week rule lights the fill and the weekly cadence, with Mon–Fri chips', () => {
    renderPicker('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR')
    expect(screen.getByRole('button', { name: 'weekdays' }).className).toContain('is-active')
    expect(screen.getByRole('button', { name: 'repeats weekly' }).className).toContain('is-active')
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      expect(screen.getByRole('button', { name: day }).className).toContain('is-active')
    }
    expect(screen.getByRole('button', { name: 'Saturday' }).className).not.toContain('is-active')
    expect(screen.getByRole('button', { name: 'Sunday' }).className).not.toContain('is-active')
    expect(screen.getByLabelText('upcoming occurrences preview').textContent).toContain('Tue 13 · Wed 14 · Thu 15')
  })

  it('the fill tracks the chips, not the interval', () => {
    renderPicker('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR')
    expect(screen.getByRole('button', { name: 'weekdays' }).className).toContain('is-active')
  })

  it('adding a weekend day drifts off the fill without breaking the rule', () => {
    const onChange = renderPicker('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR')
    fireEvent.click(screen.getByRole('button', { name: 'Saturday' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR,SA')
  })

  it('dropping a weekday drifts off the fill likewise', () => {
    const onChange = renderPicker('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR')
    fireEvent.click(screen.getByRole('button', { name: 'Friday' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH')
  })

  it('the last-day convenience writes BYMONTHDAY=-1, interval kept', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1')
    fireEvent.click(screen.getByRole('button', { name: 'day of month' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1')
  })

  it('a BYMONTHDAY=-1 rule lights the convenience and previews month ends', () => {
    renderPicker('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1', '2026-11-09')
    expect(screen.getByRole('button', { name: 'day of month' }).className).toContain('is-active')
    expect(screen.getByLabelText('upcoming occurrences preview').textContent).toContain('Mon 30 · Thu 31 · Sun 31')
  })

  it('switching cadence resets the last-day flag back to the anchor day', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1')
    fireEvent.click(screen.getByRole('button', { name: 'repeats monthly' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1')
  })

  it('monthly gains the shared-lead last row: chips + day of month (§10.71)', () => {
    renderPicker('FREQ=MONTHLY;INTERVAL=1')
    expect(screen.getByRole('group', { name: 'monthly options' }).textContent).toContain('last')
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) {
      expect(screen.getByRole('button', { name: day }).className).not.toContain('is-active')
    }
    expect(screen.getByRole('button', { name: 'day of month' }).className).not.toContain('is-active')
  })

  it('a last-weekday chip writes BYDAY=-1WD, interval kept (§10.71)', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1')
    fireEvent.click(screen.getByRole('button', { name: 'Thursday' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH')
  })

  it('a BYDAY=-1TH rule lights its chip and previews month-end Thursdays', () => {
    renderPicker('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH', '2026-12-01')
    expect(screen.getByRole('button', { name: 'Thursday' }).className).toContain('is-active')
    expect(screen.getByRole('button', { name: 'day of month' }).className).not.toContain('is-active')
    expect(screen.getByLabelText('upcoming occurrences preview').textContent).toContain('Thu 31 · Thu 28 · Thu 25')
  })

  it('multi-chip lights each chip; tapping a lit one drops just that day', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1MO,-1SU')
    expect(screen.getByRole('button', { name: 'Monday' }).className).toContain('is-active')
    expect(screen.getByRole('button', { name: 'Sunday' }).className).toContain('is-active')
    fireEvent.click(screen.getByRole('button', { name: 'Sunday' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1MO')
  })

  it('tapping the only lit last-weekday chip collapses to the anchor day-of-month', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH')
    fireEvent.click(screen.getByRole('button', { name: 'Thursday' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1')
  })

  it('a chip tap while the day-of-month fill is lit flips to the chip', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=-1')
    fireEvent.click(screen.getByRole('button', { name: 'Thursday' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH')
  })

  it('switching cadence resets the last-weekday chips likewise', () => {
    const onChange = renderPicker('FREQ=MONTHLY;INTERVAL=1;BYDAY=-1TH')
    fireEvent.click(screen.getByRole('button', { name: 'repeats monthly' }))
    expect(onChange).toHaveBeenCalledWith('FREQ=MONTHLY;INTERVAL=1')
  })

  it('an inexpressible rule renders read-only, no picker controls', () => {
    renderPicker('FREQ=WEEKLY;BYDAY=MO;COUNT=4')
    expect(screen.getByText(/custom rule/)).toBeDefined()
    expect(screen.queryByLabelText('repeat interval')).toBeNull()
    expect(screen.queryByRole('button', { name: 'repeats weekly' })).toBeNull()
  })

  it('an inexpressible monthday still renders read-only', () => {
    renderPicker('FREQ=MONTHLY;BYMONTHDAY=15')
    expect(screen.getByText(/custom rule/)).toBeDefined()
    expect(screen.queryByRole('button', { name: 'day of month' })).toBeNull()
  })
})

describe('per-day add form: series mode (§10.54)', () => {
  const TODAY = todayLocal()
  const tomorrow = addDays(TODAY, 1)

  function mockDays(scheduled: Item[] = [], occurrences: Occurrence[] = []) {
    apiMock.listDay.mockImplementation(async (day: string) => ({
      type: 'day',
      date: day,
      day: { date: day, scheduled: day === TODAY ? scheduled : [], deferred: [], occurrences: day === TODAY ? occurrences : [], done: [] },
    }))
  }

  beforeEach(() => {
    apiMock.listFloating.mockResolvedValue({ type: 'floating', date: TODAY, items: [] })
    apiMock.chains.mockResolvedValue({ type: 'chains', counts: {} })
    mockDays()
  })

  async function openForm() {
    render(withClient(<TimelineView goDay={null} />))
    await screen.findAllByLabelText(/add to/)
    fireEvent.click(screen.getByLabelText(`add to ${dayLabel(tomorrow)}`))
    return screen.getByLabelText('item title')
  }

  it('the ↻ toggle reveals the picker; submit posts the series', async () => {
    const title = await openForm()
    expect(screen.queryByLabelText('repeat interval')).toBeNull()
    fireEvent.click(screen.getByLabelText('repeats'))
    expect(screen.getByLabelText('repeat interval')).toBeDefined()
    fireEvent.change(title, { target: { value: 'water plants' } })
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '09:30' } })
    fireEvent.submit(title.closest('form')!)
    // tomorrow 2026-xx-xx — the default rule is weekly on that day's weekday
    await waitFor(() =>
      expect(apiMock.add).toHaveBeenCalledWith({
        title: 'water plants',
        tags: [],
        start: `${tomorrow}T09:30`,
        rrule: ruleFromPicked({ freq: 'weekly', interval: 1, byday: [weekdayCode(tomorrow)] }),
      }),
    )
  })

  it('with the toggle off the add posts no rrule, exactly as before', async () => {
    const title = await openForm()
    fireEvent.change(title, { target: { value: 'one-off' } })
    fireEvent.submit(title.closest('form')!)
    await waitFor(() => expect(apiMock.add).toHaveBeenCalledWith({ title: 'one-off', tags: [], start: `${tomorrow}T09:00` }))
    expect(apiMock.add.mock.calls[0][0].rrule).toBeUndefined()
  })

  it('picker edits flow into the submitted rule', async () => {
    await openForm()
    fireEvent.click(screen.getByLabelText('repeats'))
    fireEvent.click(screen.getByRole('button', { name: 'repeats daily' }))
    const title = screen.getByLabelText('item title')
    fireEvent.change(title, { target: { value: 'stretch' } })
    fireEvent.submit(title.closest('form')!)
    await waitFor(() =>
      expect(apiMock.add).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'stretch', rrule: expect.stringContaining('FREQ=DAILY') }),
      ),
    )
  })
})

describe('timeline occurrence rows (§10.54)', () => {
  const TODAY = todayLocal()

  beforeEach(() => {
    apiMock.listFloating.mockResolvedValue({ type: 'floating', date: TODAY, items: [] })
    apiMock.chains.mockResolvedValue({ type: 'chains', counts: {} })
  })

  it('a virtual occurrence offers a check that materializes it via done uid@start', async () => {
    const occ: Occurrence = { templateUid: 'tmpl1234-series-uid', start: `${TODAY}T09:00`, title: 'Water plants', kind: 'task' }
    apiMock.listDay.mockImplementation(async (day: string) => ({
      type: 'day',
      date: day,
      day: { date: day, scheduled: [], deferred: [], occurrences: day === TODAY ? [occ] : [], done: [] },
    }))
    render(withClient(<TimelineView goDay={null} />))
    const check = await screen.findByLabelText('mark occurrence done')
    fireEvent.click(check)
    await waitFor(() => expect(apiMock.done).toHaveBeenCalledWith(`tmpl1234-series-uid@${TODAY}T09:00`))
    // the row still resolves to its series detail
    fireEvent.click(screen.getByText('Water plants'))
    expect(openDetailMock).toHaveBeenCalledWith('tmpl1234-series-uid')
  })
})

describe('series template detail card (§10.54)', () => {
  async function renderTemplate(item: Item) {
    apiMock.show.mockResolvedValue({ type: 'item', item, isTemplate: true, followons: [] })
    render(withClient(<ItemDetail uid={item.uid} dates={DATES} onClose={() => {}} />))
    await screen.findByText(item.title)
  }

  it('tada-created template: edit opens the series form and saves every field', async () => {
    await renderTemplate(
      makeItem({ recurrenceRule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=TU', start: `${DAY}T09:00`, duration: 'PT30M', notes: 'porch' }),
    )
    expect(screen.getByRole('button', { name: 'edit series' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'edit series' }))
    // seeded
    expect((screen.getByLabelText('series start day') as HTMLInputElement).value).toBe(DAY)
    expect((screen.getByLabelText('series start time') as HTMLInputElement).value).toBe('09:00')
    expect((screen.getByLabelText('series duration') as HTMLInputElement).value).toBe('30m')
    // the rule picker is part of the form; step the interval up
    const interval = screen.getByLabelText('repeat interval')
    fireEvent.change(interval, { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() =>
      expect(apiMock.edit).toHaveBeenCalledWith('abcd1234-test-item-uid', {
        title: 'Finish EOY P1 Q3 marking',
        notes: 'porch',
        recurrenceRule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU',
        start: `${DAY}T09:00`,
        duration: '30m',
        notify: false,
      }),
    )
  })

  it('ticktick-derived template: frozen — freeze note, no edit, no end-series', async () => {
    await renderTemplate(
      makeItem({ source: 'ticktick', recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO', start: `${DAY}T09:00` }),
    )
    expect(screen.getByText('series owned by ticktick — edit it there and sync')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'edit series' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'end series' })).toBeNull()
    // the notify Check is still offered — it is tada-native metadata
    expect(screen.getByLabelText('notify at start')).toBeDefined()
  })

  it('end series is two-step, then cancels', async () => {
    await renderTemplate(makeItem({ recurrenceRule: 'FREQ=DAILY', start: `${DAY}T09:00` }))
    fireEvent.click(screen.getByRole('button', { name: 'end series' }))
    expect(apiMock.cancel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'really end series' }))
    await waitFor(() => expect(apiMock.cancel).toHaveBeenCalledWith('abcd1234-test-item-uid'))
  })

  it('cancelled template: no actions at all', async () => {
    await renderTemplate(makeItem({ recurrenceRule: 'FREQ=DAILY', status: 'cancelled', start: `${DAY}T09:00` }))
    expect(screen.getByText('cancelled')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'edit series' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'end series' })).toBeNull()
  })
})

describe('make recurring (§10.55)', () => {
  async function renderItem(item: Item) {
    apiMock.show.mockResolvedValue({ type: 'item', item, isTemplate: false, followons: [] })
    render(withClient(<ItemDetail uid={item.uid} dates={DATES} onClose={() => {}} />))
    await screen.findByText(item.title)
  }

  it('a tada-created scheduled item gains the affordance; the form shares the schedule slot', async () => {
    const item = makeItem({ start: `${DAY}T15:00`, duration: 'PT45M', tags: ['snack'], notes: 'fridge', notify: true })
    await renderItem(item)
    expect(screen.getByRole('button', { name: 'make recurring' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'make recurring' }))
    // the schedule section's inputs serve as the anchor — no duplicate row
    expect(screen.queryByLabelText('series start day')).toBeNull()
    expect(screen.queryByLabelText('series start time')).toBeNull()
    expect(screen.queryByLabelText('series duration')).toBeNull()
    expect(screen.getByLabelText('repeat interval')).toBeDefined()
    fireEvent.change(screen.getByLabelText('repeat interval'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'make it repeat' }))
    await waitFor(() =>
      expect(apiMock.add).toHaveBeenCalledWith({
        title: 'Finish EOY P1 Q3 marking',
        notes: 'fridge',
        tags: ['snack'],
        notify: true,
        start: `${DAY}T15:00`,
        duration: '45m',
        rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU',
        adopt: 'abcd1234-test-item-uid',
      }),
    )
    // the form closes only once the op landed (the mocked show stays flat,
    // so the affordance itself remains until a real refetch re-mocks it)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'make it repeat' })).toBeNull())
  })

  it('a floating task shares its schedule row too — anchor from the day input', async () => {
    await renderItem(makeItem())
    fireEvent.click(screen.getByRole('button', { name: 'make recurring' }))
    expect(screen.queryByLabelText('series start day')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'make it repeat' }))
    await waitFor(() =>
      expect(apiMock.add).toHaveBeenCalledWith(
        expect.objectContaining({ start: `${DAY}T09:00`, adopt: 'abcd1234-test-item-uid' }),
      ),
    )
  })

  it('an event has no schedule section — the series form carries the anchor row', async () => {
    await renderItem(makeItem({ kind: 'event', start: `${DAY}T18:00` }))
    fireEvent.click(screen.getByRole('button', { name: 'make recurring' }))
    expect((screen.getByLabelText('series start day') as HTMLInputElement).value).toBe(DAY)
    expect((screen.getByLabelText('series start time') as HTMLInputElement).value).toBe('18:00')
  })

  it('a ticktick-imported item gets no affordance', async () => {
    await renderItem(makeItem({ source: 'ticktick' }))
    expect(screen.queryByRole('button', { name: 'make recurring' })).toBeNull()
  })

  it('an item already in a series gets no affordance', async () => {
    await renderItem(makeItem({ recurrenceOf: 'some-template-uid' }))
    expect(screen.queryByRole('button', { name: 'make recurring' })).toBeNull()
  })

  it('a done item gets no affordance', async () => {
    await renderItem(makeItem({ completedAt: '2026-10-13T10:00' }))
    expect(screen.queryByRole('button', { name: 'make recurring' })).toBeNull()
  })
})

describe('occurrence history fold (§10.62)', () => {
  async function renderTemplateWith(item: Item, occurrences: Item[]) {
    apiMock.show.mockResolvedValue({ type: 'item', item, isTemplate: true, followons: [], occurrences })
    render(withClient(<ItemDetail uid={item.uid} dates={DATES} onClose={() => {}} />))
    await screen.findByText(item.title)
  }

  it('materialized occurrences fold at the card foot: collapsed count, oldest-first, done marked', async () => {
    const t = makeItem({ recurrenceRule: 'FREQ=DAILY', start: `${DAY}T09:00` })
    await renderTemplateWith(t, [
      makeItem({ uid: 'aaaa1111-1111-4111-8111-111111111111', recurrenceOf: t.uid, start: '2026-10-11T09:00', completedAt: '2026-10-11T09:47' }),
      makeItem({ uid: 'aaaa1111-2222-4222-8222-222222222222', recurrenceOf: t.uid, start: '2026-10-12T09:00' }),
    ])
    const fold = screen.getByText('occurrences (2)').closest('details')!
    expect(fold.open).toBe(false)
    fireEvent.click(fold.querySelector('summary')!)
    expect(fold.open).toBe(true)
    // start order regardless of check order; the done row carries its check-off
    const values = [...fold.querySelectorAll('.meta-value')].map((el) => el.textContent)
    expect(values).toEqual(['Sun 11 09:00 ✓ 09:47', 'Mon 12 09:00'])
  })

  it('no fold while the series has no materialized occurrences', async () => {
    await renderTemplateWith(makeItem({ recurrenceRule: 'FREQ=DAILY', start: `${DAY}T09:00` }), [])
    expect(screen.queryByText((_, el) => el?.tagName === 'SUMMARY')).toBeNull()
  })

  it('plain items never grow an occurrences fold', async () => {
    apiMock.show.mockResolvedValue({ type: 'item', item: makeItem(), isTemplate: false, followons: [] })
    render(withClient(<ItemDetail uid="abcd1234-test-item-uid" dates={DATES} onClose={() => {}} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    expect(screen.queryByText(/occurrences \(/)).toBeNull()
  })
})

describe('occurrence-of series link (§10.72)', () => {
  it('links to the resolved series template and opens its detail card on click', async () => {
    const template = makeItem({
      uid: '01a12762-f488-7349-bf73-feef576261d8',
      title: 'Yuzu deworming',
      recurrenceRule: 'FREQ=DAILY;INTERVAL=31',
    })
    const occ = makeItem({
      uid: '01a21a2f-1674-7555-a339-97f2351fe53b',
      title: 'Yuzu deworming',
      recurrenceOf: template.uid,
      completedAt: '2026-10-11T07:27',
    })
    apiMock.show.mockResolvedValue({ type: 'item', item: occ, isTemplate: false, followons: [], series: template })
    render(withClient(<ItemDetail uid={occ.uid} dates={DATES} onClose={() => {}} />))
    const link = await screen.findByRole('button', { name: '↻ Yuzu deworming' })
    fireEvent.click(link)
    expect(openDetailMock).toHaveBeenCalledWith(template.uid)
  })

  it('marks an ended series template while keeping the link clickable', async () => {
    const template = makeItem({
      uid: '01a12762-f488-7349-bf73-feef576261d8',
      title: 'Yuzu deworming',
      recurrenceRule: 'FREQ=DAILY;INTERVAL=31',
      status: 'cancelled',
    })
    const occ = makeItem({ title: 'Yuzu deworming', recurrenceOf: template.uid })
    apiMock.show.mockResolvedValue({ type: 'item', item: occ, isTemplate: false, followons: [], series: template })
    render(withClient(<ItemDetail uid={occ.uid} dates={DATES} onClose={() => {}} />))
    const link = await screen.findByRole('button', { name: '↻ Yuzu deworming' })
    expect(link.parentElement?.textContent).toContain('ended')
    fireEvent.click(link)
    expect(openDetailMock).toHaveBeenCalledWith(template.uid)
  })

  it('renders a dangling recurrenceOf (series: null) as missing without a dead link', async () => {
    const occ = makeItem({ recurrenceOf: '01a12762-f488-7349-bf73-feef576261d8' })
    apiMock.show.mockResolvedValue({ type: 'item', item: occ, isTemplate: false, followons: [], series: null })
    render(withClient(<ItemDetail uid={occ.uid} dates={DATES} onClose={() => {}} />))
    expect(await screen.findByText('(missing series)')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /01a12762/ })).toBeNull()
  })

  it('falls back to a clickable id link when series enrichment is absent', async () => {
    const occ = makeItem({ recurrenceOf: '01a12762-f488-7349-bf73-feef576261d8' })
    apiMock.show.mockResolvedValue({ type: 'item', item: occ, isTemplate: false, followons: [] })
    render(withClient(<ItemDetail uid={occ.uid} dates={DATES} onClose={() => {}} />))
    const link = await screen.findByRole('button', { name: '01a12762-f488-7349-bf73-feef576261d8' })
    fireEvent.click(link)
    expect(openDetailMock).toHaveBeenCalledWith('01a12762-f488-7349-bf73-feef576261d8')
  })
})
