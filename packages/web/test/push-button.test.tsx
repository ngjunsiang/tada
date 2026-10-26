import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PushButton } from '../src/components/PushButton.js'
import { disablePush, enablePush, heartbeatPush, pushState, type PushState } from '../src/lib/push.js'

vi.mock('../src/lib/push.js', () => ({
  pushState: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  heartbeatPush: vi.fn(),
}))
const pushMock = vi.mocked({ pushState, enablePush, disablePush, heartbeatPush })

describe('PushButton', () => {
  const onToast = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    // the effect beats on mount; the default mock must honor the Promise<void> contract
    pushMock.heartbeatPush.mockResolvedValue()
  })

  it('subscribed device sees the 🔕 off affordance; clicking unsubscribes and flips to the enable button', async () => {
    pushMock.pushState.mockResolvedValue('on' as PushState)
    pushMock.disablePush.mockResolvedValue()
    const { container } = render(<PushButton onToast={onToast} />)

    const off = await screen.findByRole('button', { name: 'turn off reminders on this device' })
    expect(off.textContent).toBe('🔕')

    fireEvent.click(off)
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('reminders off on this device'))
    expect(pushMock.disablePush).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '🔔 reminders' })).toBeTruthy()
    expect(container.querySelectorAll('button')).toHaveLength(1)
  })

  it('unsubscribed device sees the enable button; enabling flips to 🔕 without re-rendering both', async () => {
    pushMock.pushState.mockResolvedValue('off' as PushState)
    pushMock.enablePush.mockResolvedValue()
    const { container } = render(<PushButton onToast={onToast} />)

    fireEvent.click(await screen.findByRole('button', { name: '🔔 reminders' }))
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("notifications on — you'll be pinged when scheduled items start"))
    const off = screen.getByRole('button', { name: 'turn off reminders on this device' })
    expect(off.textContent).toBe('🔕')
    expect(container.querySelectorAll('button')).toHaveLength(1)
  })

  it('the off click is guarded while the unsubscribe is in flight', async () => {
    pushMock.pushState.mockResolvedValue('on' as PushState)
    let release!: () => void
    pushMock.disablePush.mockImplementation(() => new Promise<void>((r) => (release = r)))
    render(<PushButton onToast={onToast} />)

    fireEvent.click(await screen.findByRole('button', { name: 'turn off reminders on this device' }))
    expect(screen.getByRole('button', { name: 'turn off reminders on this device' }).disabled).toBe(true)

    release()
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('reminders off on this device'))
  })

  it('a failed unsubscribe toasts the error and stays subscribed', async () => {
    pushMock.pushState.mockResolvedValue('on' as PushState)
    pushMock.disablePush.mockRejectedValue(new Error('permission denied'))
    render(<PushButton onToast={onToast} />)

    fireEvent.click(await screen.findByRole('button', { name: 'turn off reminders on this device' }))
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('permission denied'))
    expect(screen.getByRole('button', { name: 'turn off reminders on this device' })).toBeTruthy()
  })

  it.each(['unsupported', 'denied'] as const)('%s devices render nothing', async (state) => {
    pushMock.pushState.mockResolvedValue(state as PushState)
    const { container } = render(<PushButton onToast={onToast} />)
    await waitFor(() => expect(container.querySelectorAll('button')).toHaveLength(0))
  })

  it('a subscribable device checks in on mount (liveness), whatever its state', async () => {
    pushMock.pushState.mockResolvedValue('on' as PushState)
    pushMock.heartbeatPush.mockResolvedValue()
    render(<PushButton onToast={onToast} />)
    await screen.findByRole('button', { name: 'turn off reminders on this device' })
    await waitFor(() => expect(pushMock.heartbeatPush).toHaveBeenCalledTimes(1))
  })
})
