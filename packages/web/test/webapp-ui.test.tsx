/** The companion webapp's UI posture (slice 5.1b): the LoginPanel sign-in
 *  surface, and the read-only mutation neutralization (affordances inert
 *  before the optimistic hooks can touch the replica; queueMutation's
 *  ReadOnlyViewerError as the data-layer backstop). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { LoginPanel } from '../src/components/LoginPanel.js'
import { setWebappModeForTests } from '../src/lib/base.js'
import { queueMutation, ReadOnlyViewerError, resetSyncEngine } from '../src/lib/sync-engine.js'
import { useDoneMutation } from '../src/hooks.js'
import { freshReplica, makeItem, pendingOps } from './replica.js'
import { setToastHandler } from '../src/lib/toast.js'
import { idbReads } from '../src/lib/sync-store.js'

function jsonResponse(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, type: 'default', json: async () => body } as unknown as Response
}

let wrapper: (props: { children: ReactNode }) => ReactNode

beforeEach(() => {
  setWebappModeForTests(true)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  wrapper = ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetSyncEngine()
  setWebappModeForTests(null)
})

describe('LoginPanel — the BFF sign-in surface', () => {
  it('posts credentials to /auth/session and reports success (never a redirect)', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ url: String(input), init })
        return jsonResponse(200, { user: { id: 'usr_1', username: 'operator' }, csrf_token: 'tok' })
      }),
    )
    const onSignedIn = vi.fn()
    render(<LoginPanel onSignedIn={onSignedIn} />)
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'hunter2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(seen[0].url).toBe('/auth/session')
    expect(seen[0].init?.method).toBe('POST')
    expect(JSON.parse(String(seen[0].init?.body))).toEqual({ username: 'operator', password: 'hunter2' })
  })

  it('bad credentials show the exact inline error and stay on the panel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(401, { error: { message: 'Invalid username or password' } })),
    )
    const onSignedIn = vi.fn()
    render(<LoginPanel onSignedIn={onSignedIn} />)
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'operator' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(screen.getByTestId('login-error').textContent).toBe('Invalid username or password.'))
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('the submit stays disabled without a username', () => {
    render(<LoginPanel onSignedIn={() => {}} />)
    expect((screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('read-only mutations — the viewer posture', () => {
  it('done in webapp mode: toast fires, replica and outbox stay untouched', async () => {
    const toasts: string[] = []
    setToastHandler((m) => toasts.push(m))
    const item = makeItem()
    await freshReplica({ items: [item] })
    const { result } = renderHook(() => useDoneMutation(), { wrapper })
    result.current.mutate(item.uid)
    await vi.waitFor(() => expect(toasts.join(' ')).toContain('read-only viewer'))
    expect(await pendingOps()).toHaveLength(0) // no outbox entry — nothing queued
    // the replica never saw the done: no optimistic onMutate ran, and the
    // persisted cache row is untouched
    const raw = (await idbReads.idbGetItem(item.uid)) as { completedAt?: string } | null
    expect(raw).not.toBeNull()
    expect(raw!.completedAt).toBeUndefined()
  })

  it('queueMutation itself is the backstop: ReadOnlyViewerError, no enqueue', async () => {
    await freshReplica({ items: [] })
    await expect(queueMutation({ op: 'add', args: { title: 'ghost' } })).rejects.toBeInstanceOf(ReadOnlyViewerError)
    expect(await pendingOps()).toHaveLength(0)
  })
})
