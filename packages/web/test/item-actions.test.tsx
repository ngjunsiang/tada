import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item } from '@tada/core'
import { ItemDetail } from '../src/components/ItemDetail.js'
import { api } from '../src/lib/api.js'

vi.mock('../src/lib/api.js', () => ({
  api: {
    listFloating: vi.fn(),
    done: vi.fn(),
    focus: vi.fn(),
    schedule: vi.fn(),
    unschedule: vi.fn(),
    defer: vi.fn(),
    cancel: vi.fn(),
    edit: vi.fn(),
    tag: vi.fn(),
    add: vi.fn(),
    show: vi.fn(),
    listDay: vi.fn(),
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

const DAY = '2026-10-13'
const DATES = [DAY, '2026-10-14', '2026-10-15']

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

async function renderDetail(item: Item, isTemplate = false) {
  apiMock.show.mockResolvedValue({ type: 'item', item, isTemplate })
  render(withClient(<ItemDetail uid={item.uid} dates={DATES} onClose={() => {}} />))
  await screen.findByText(item.title)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('unified item detail card', () => {
  it('floating task: holds schedule + defer + remove in one card', async () => {
    await renderDetail(makeItem())
    expect(screen.getByLabelText('time')).toBeDefined()
    expect(screen.getByLabelText('duration')).toBeDefined()
    expect(screen.getByLabelText('day')).toBeDefined()
    expect(screen.getByRole('button', { name: 'schedule' })).toBeDefined()
    expect(screen.getByLabelText('hidden until')).toBeDefined()
    expect(screen.getByRole('button', { name: 'defer' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'remove from frame' })).toBeDefined()
    expect(screen.queryByRole('button', { name: /unschedule/ })).toBeNull()
  })

  it('floating task: schedules with typed time/duration onto the picked day', async () => {
    await renderDetail(makeItem())
    fireEvent.change(screen.getByLabelText('time'), { target: { value: '09:30' } })
    fireEvent.change(screen.getByLabelText('duration'), { target: { value: '45m' } })
    fireEvent.change(screen.getByLabelText('day'), { target: { value: '2026-10-15' } })
    fireEvent.click(screen.getByRole('button', { name: 'schedule' }))
    await waitFor(() => expect(apiMock.schedule).toHaveBeenCalledWith('abcd1234-test-item-uid', '2026-10-15T09:30', '45m'))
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
    await waitFor(() => expect(apiMock.unschedule).toHaveBeenCalledWith('abcd1234-test-item-uid'))
  })

  it('series template: read-only card, no actions at all', async () => {
    await renderDetail(makeItem({ recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO' }), true)
    expect(screen.queryByLabelText('time')).toBeNull()
    expect(screen.queryByRole('button', { name: 'remove from frame' })).toBeNull()
  })

  it('done item: no actions, keep the done chip', async () => {
    await renderDetail(makeItem({ completedAt: '2026-10-13T07:18' }))
    expect(screen.queryByLabelText('time')).toBeNull()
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
    expect(apiMock.cancel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'really remove' }))
    await waitFor(() => expect(apiMock.cancel).toHaveBeenCalledWith('abcd1234-test-item-uid'))
  })

  it('cancelling auto-closes the card', async () => {
    apiMock.show.mockResolvedValue({ type: 'item', item: makeItem(), isTemplate: false })
    const onClose = vi.fn()
    render(withClient(<ItemDetail uid="abcd1234-test-item-uid" dates={DATES} onClose={onClose} />))
    await screen.findByText('Finish EOY P1 Q3 marking')
    fireEvent.click(screen.getByRole('button', { name: 'remove from frame' }))
    fireEvent.click(screen.getByRole('button', { name: 'really remove' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('tada-created item: edit opens the inline form, prefilled, and saves', async () => {
    await renderDetail(makeItem({ notes: 'original note' }))
    fireEvent.click(screen.getByRole('button', { name: 'edit title and notes' }))
    expect((screen.getByLabelText('edit title') as HTMLInputElement).value).toBe('Finish EOY P1 Q3 marking')
    expect((screen.getByLabelText('edit notes') as HTMLTextAreaElement).value).toBe('original note')
    fireEvent.change(screen.getByLabelText('edit title'), { target: { value: 'Renamed task' } })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() =>
      expect(apiMock.edit).toHaveBeenCalledWith('abcd1234-test-item-uid', { title: 'Renamed task', notes: 'original note' }),
    )
  })

  it('ticktick-imported item: provenance chip, no edit affordance', async () => {
    await renderDetail(makeItem({ source: 'ticktick' }))
    expect(screen.getByText('from ticktick')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'edit title and notes' })).toBeNull()
  })

  it('tada-created item: tags gain a remove × and an add-tag input', async () => {
    await renderDetail(makeItem({ tags: ['buy', 'errand'] }))
    fireEvent.click(screen.getByRole('button', { name: 'remove tag buy' }))
    await waitFor(() => expect(apiMock.tag).toHaveBeenCalledWith('abcd1234-test-item-uid', 'remove', 'buy'))
    fireEvent.change(screen.getByLabelText('add tag'), { target: { value: 'home' } })
    fireEvent.submit(screen.getByLabelText('add tag').closest('form')!)
    await waitFor(() => expect(apiMock.tag).toHaveBeenCalledWith('abcd1234-test-item-uid', 'add', 'home'))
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
})
