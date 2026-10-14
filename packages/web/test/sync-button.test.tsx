import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SyncButton } from '../src/components/SyncButton.js'
import { api, type SyncTickTickResult } from '../src/lib/api.js'

vi.mock('../src/lib/api.js', () => ({
  api: { syncTickTick: vi.fn() },
}))
const apiMock = vi.mocked(api)

const syncResult = (over: Partial<SyncTickTickResult> = {}): SyncTickTickResult => ({
  counts: { pushed: 0, completedNew: 0, completedTransition: 0, added: 0, updated: 0, removed: 0 },
  warnings: [],
  log: '',
  ...over,
})

describe('SyncButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('runs the sync, goes busy, toasts the human summary, un-busies', async () => {
    let release!: (r: SyncTickTickResult) => void
    apiMock.syncTickTick.mockImplementation(
      () => new Promise<SyncTickTickResult>((resolve) => (release = resolve)),
    )
    const onToast = vi.fn()
    render(<SyncButton onToast={onToast} />)
    const btn = screen.getByRole('button', { name: '⟳ ticktick' })

    fireEvent.click(btn)
    expect(screen.getByRole('button', { name: 'syncing…' }).disabled).toBe(true)

    release(syncResult({ counts: { pushed: 2, completedNew: 0, completedTransition: 1, added: 3, updated: 0, removed: 0 } }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('ticktick sync: completed 1, added 3, pushed 2 check-offs'),
    )
    expect(screen.getByRole('button', { name: '⟳ ticktick' }).disabled).toBe(false)
  })

  it('zero counts collapse to "no changes"; the first warning rides along', async () => {
    apiMock.syncTickTick.mockResolvedValue(syncResult({ warnings: ['completed fetch hit the 200-record cap'] }))
    const onToast = vi.fn()
    render(<SyncButton onToast={onToast} />)
    fireEvent.click(screen.getByRole('button', { name: '⟳ ticktick' }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('ticktick sync: no changes — warning: completed fetch hit the 200-record cap'),
    )
  })

  it('a failed sync toasts the error and recovers the button', async () => {
    apiMock.syncTickTick.mockRejectedValue(new Error('a ticktick sync is already running'))
    const onToast = vi.fn()
    render(<SyncButton onToast={onToast} />)
    fireEvent.click(screen.getByRole('button', { name: '⟳ ticktick' }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('ticktick sync failed — a ticktick sync is already running'),
    )
    expect(screen.getByRole('button', { name: '⟳ ticktick' }).disabled).toBe(false)
  })

  it('a summary-less response still reports completion', async () => {
    apiMock.syncTickTick.mockResolvedValue(syncResult({ counts: null }))
    const onToast = vi.fn()
    render(<SyncButton onToast={onToast} />)
    fireEvent.click(screen.getByRole('button', { name: '⟳ ticktick' }))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('ticktick sync finished (no summary from the script)'),
    )
  })
})
