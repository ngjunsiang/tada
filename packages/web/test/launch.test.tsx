import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Item } from '@tada/core'
import App from '../src/App.js'
import { api } from '../src/lib/api.js'
import { setDetailHandler } from '../src/lib/detail.js'
import { itemHref, itemPath, launchAction, openAddFloating, wireLaunches } from '../src/lib/launch.js'
import { todayLocal } from '../src/lib/time.js'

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

function withClient(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
}

const dialog = () => screen.queryByRole('dialog', { name: 'add floating item' })

beforeEach(() => {
  vi.clearAllMocks()
  history.replaceState(null, '', '/')
  localStorage.clear() // drafts persist (§10.70) — keep tests isolated
  apiMock.listFloating.mockResolvedValue({ type: 'floating', date: TODAY, items: [] })
  apiMock.chains.mockResolvedValue({ type: 'chains', counts: {} })
  apiMock.listDay.mockImplementation(async (date: string) => ({
    type: 'day',
    date,
    day: { date, scheduled: [], deferred: [], occurrences: [], done: [] },
  }))
  apiMock.add.mockResolvedValue({ type: 'item', item: makeItem() })
})

describe('launchAction', () => {
  it('recognises the manifest shortcut URL in all the shapes it arrives', () => {
    expect(launchAction('https://tada.ngjunsiang.me/?add=floating')).toEqual({ view: 'add-floating' })
    expect(launchAction(`https://tada.ngjunsiang.me/?add=floating&x=1`)).toEqual({ view: 'add-floating' })
    expect(launchAction('/?add=floating')).toEqual({ view: 'add-floating' })
  })

  it('recognises the de-queried /add path form (A/B variant 2)', () => {
    expect(launchAction('https://tada.ngjunsiang.me/add')).toEqual({ view: 'add-floating' })
    expect(launchAction('/add')).toEqual({ view: 'add-floating' })
    expect(launchAction('/add?x=1')).toEqual({ view: 'add-floating' })
  })

  it('ignores everything that is not the shortcut', () => {
    expect(launchAction('https://tada.ngjunsiang.me/')).toBeNull()
    expect(launchAction('/?other=1')).toBeNull()
    expect(launchAction('/?add=deferred')).toBeNull()
    expect(launchAction('/adding')).toBeNull()
    expect(launchAction('/ADD')).toBeNull()
    expect(launchAction('not a url')).toBeNull()
  })

  it('the share target arrives as text on the /add action URL (§10.43)', () => {
    expect(launchAction('/add?text=buy%20milk')).toEqual({ view: 'add-floating', text: 'buy milk' })
    expect(launchAction('https://tada.ngjunsiang.me/add?text=hello+there')).toEqual({
      view: 'add-floating',
      text: 'hello there',
    })
    expect(launchAction('/?add=floating&text=note%20to%20self')).toEqual({
      view: 'add-floating',
      text: 'note to self',
    })
  })

  it('title and url params are ignored — text is the payload (user decision)', () => {
    expect(launchAction('/add?title=Page&url=https%3A%2F%2Fexample.com')).toEqual({ view: 'add-floating' })
    expect(launchAction('/add?x=1')).toEqual({ view: 'add-floating' })
  })
})

describe('item deep links (§10.41)', () => {
  const UID = '019a1234-7f6a-7def-8abc-1234567890ab'

  it('parses the /i/ path in relative and absolute forms', () => {
    expect(launchAction(`/i/${UID}`)).toEqual({ view: 'item', ref: UID })
    expect(launchAction(`https://tada.ngjunsiang.me/i/${UID}`)).toEqual({ view: 'item', ref: UID })
    expect(launchAction(`/i/${UID}?x=1`)).toEqual({ view: 'item', ref: UID })
  })

  it('passes occurrence refs through untouched — resolution belongs to show', () => {
    expect(launchAction(`/i/${UID}@2026-10-26T09:00`)).toEqual({
      view: 'item',
      ref: `${UID}@2026-10-26T09:00`,
    })
  })

  it('ignores bare /i/, /i and near-miss paths', () => {
    expect(launchAction('/i/')).toBeNull()
    expect(launchAction('/i')).toBeNull()
    expect(launchAction('/icon')).toBeNull()
    expect(launchAction('/item/x')).toBeNull()
  })

  it('builds the relative path and the absolute share URL', () => {
    expect(itemPath(UID)).toBe(`/i/${UID}`)
    expect(itemHref(UID)).toBe(`${window.location.origin}/i/${UID}`)
  })

  it('a cold navigation opens the item card and lands back on /', async () => {
    apiMock.show.mockResolvedValue({
      type: 'item',
      item: makeItem({ uid: UID, title: 'linked item' }),
      isTemplate: false,
      followons: [],
    })
    history.replaceState(null, '', `/i/${UID}`)
    render(withClient(<App />))
    // §10.70: the detail card is lazy now — give the chunk boundary room
    // under full-suite parallel load
    await screen.findByText('linked item', {}, { timeout: 5000 })
    expect(apiMock.show).toHaveBeenCalledWith(UID)
    expect(window.location.pathname).toBe('/')
  })

  it('an unresolvable ref still opens the card with the ref — the card owns the error', () => {
    const opened: string[] = []
    setDetailHandler((uid) => opened.push(uid))
    history.replaceState(null, '', '/i/xyz')
    wireLaunches()
    expect(opened).toEqual(['xyz'])
    expect(window.location.pathname).toBe('/')
  })
})

describe('the add-floating view (§10.39)', () => {
  it('opens on the shortcut query and strips it so reload/back never re-triggers', async () => {
    history.replaceState(null, '', '/?add=floating')
    render(withClient(<App />))
    await screen.findByRole('dialog', { name: 'add floating item' })
    expect(window.location.pathname + window.location.search).toBe('/')
  })

  it('opens on the /add path and lands back on / so reload never re-triggers', async () => {
    history.replaceState(null, '', '/add')
    render(withClient(<App />))
    await screen.findByRole('dialog', { name: 'add floating item' })
    expect(window.location.pathname + window.location.search).toBe('/')
  })

  it('a second launcher tap neither stacks another card nor clears the draft', async () => {
    render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    fireEvent.change(screen.getByLabelText('new floating item'), { target: { value: 'milk #bu' } })
    act(() => openAddFloating())
    expect(screen.getAllByRole('dialog', { name: 'add floating item' })).toHaveLength(1)
    const input = screen.getByLabelText('new floating item') as HTMLInputElement
    expect(input.value).toBe('milk #bu')
  })

  it('a cold share navigation opens the card prefilled and lands back on / (§10.43)', async () => {
    history.replaceState(null, '', '/add?text=call%20the%20plumber')
    render(withClient(<App />))
    await screen.findByRole('dialog', { name: 'add floating item' })
    const input = screen.getByLabelText('new floating item') as HTMLInputElement
    expect(input.value).toBe('call the plumber')
    expect(window.location.pathname + window.location.search).toBe('/')
  })

  it('a share landing while the card is open swaps the draft; a bare re-tap keeps it (§10.43)', async () => {
    render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    fireEvent.change(screen.getByLabelText('new floating item'), { target: { value: 'draft in progress' } })
    act(() => openAddFloating('shared note'))
    expect(screen.getAllByRole('dialog', { name: 'add floating item' })).toHaveLength(1)
    const input = screen.getByLabelText('new floating item') as HTMLInputElement
    expect(input.value).toBe('shared note')
    act(() => openAddFloating())
    expect((screen.getByLabelText('new floating item') as HTMLInputElement).value).toBe('shared note')
  })

  it('submit lifts #tag tokens, posts the add, and pops back to the timeline', async () => {
    render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    fireEvent.change(screen.getByLabelText('new floating item'), { target: { value: 'milk #buy' } })
    fireEvent.click(within(screen.getByRole('dialog', { name: 'add floating item' })).getByRole('button', { name: 'add' }))
    await waitFor(() => expect(apiMock.add).toHaveBeenCalledWith({ title: 'milk', tags: ['buy'] }))
    await waitFor(() => expect(dialog()).toBeNull())
  })

  it('cancel pops back without posting', async () => {
    render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    fireEvent.click(screen.getByRole('button', { name: 'close add view' }))
    await waitFor(() => expect(dialog()).toBeNull())
    expect(apiMock.add).not.toHaveBeenCalled()
  })
})

describe('quick-add launch speed + keyboard (§10.70)', () => {
  it('a pre-consumed launch renders the card with no /add URL present — first-commit, not wireLaunches', () => {
    render(withClient(<App initialLaunch={{ view: 'add-floating' }} />))
    // synchronous assertion: the card exists right after render, and the URL
    // never carried the launch (it arrives as a prop from main.tsx)
    expect(screen.getByRole('dialog', { name: 'add floating item' })).not.toBeNull()
    expect(window.location.pathname + window.location.search).toBe('/')
  })

  it('the pre-consumed share payload seeds the card and the URL still gets rewritten', async () => {
    history.replaceState(null, '', '/add?text=shared')
    render(withClient(<App initialLaunch={{ view: 'add-floating', text: 'shared' }} />))
    expect((screen.getByLabelText('new floating item') as HTMLInputElement).value).toBe('shared')
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/'))
  })

  it('the first tap anywhere focuses the input (the Android keyboard gesture)', async () => {
    history.replaceState(null, '', '/add')
    render(withClient(<App />))
    await screen.findByRole('dialog', { name: 'add floating item' })
    const input = screen.getByLabelText('new floating item')
    input.blur() // autoFocus landed it; clear the board before the tap
    expect(document.activeElement).not.toBe(input)
    fireEvent.click(document.body)
    expect(document.activeElement).toBe(input)
  })

  it('the draft survives an unmount/remount — the reload lane restores it on a bare open', async () => {
    const { unmount } = render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    fireEvent.change(screen.getByLabelText('new floating item'), { target: { value: 'survives reloads' } })
    unmount() // a reload, not a close: no discard intent
    render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    expect((screen.getByLabelText('new floating item') as HTMLInputElement).value).toBe('survives reloads')
  })

  it('an explicit close discards the draft', async () => {
    render(withClient(<App />))
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    fireEvent.change(screen.getByLabelText('new floating item'), { target: { value: 'to be discarded' } })
    fireEvent.click(screen.getByRole('button', { name: 'close add view' }))
    await waitFor(() => expect(dialog()).toBeNull())
    act(() => openAddFloating())
    await screen.findByRole('dialog', { name: 'add floating item' })
    expect((screen.getByLabelText('new floating item') as HTMLInputElement).value).toBe('')
  })
})
