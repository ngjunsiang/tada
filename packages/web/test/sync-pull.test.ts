import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueryClient } from '@tanstack/react-query'
import type { Item, Snapshot } from '@tada/core'
import { freshReplica, makeItem, pinClock } from './replica.js'
import { bindQueryClient, pullLatest, queueMutation, resetSyncEngine, triggerFlush } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { idbAllItems, idbAllSnapshots, outboxAll, outboxCount } from '../src/lib/offline-db.js'

/** Settle any in-flight auto-flush (queueMutation triggers one) before a
 *  test installs its own fetch stub. */
const drainAutoFlush = () => new Promise((r) => setTimeout(r, 50))

/** A minimal sync.pull full snapshot body. */
function fullSnapshot(items: Item[], snapshots: Snapshot[], cursor: number, epoch = 'epoch-1', hasMore = false, nextCursor: number | null = null) {
  return {
    ok: true,
    result: {
      type: 'sync',
      full: true,
      dbEpoch: epoch,
      syncCursor: cursor,
      hasMore,
      nextCursor,
      items,
      series: [],
      snapshots,
      deletedItems: [],
      deletedSeries: [],
      zone: 'Asia/Singapore',
    },
  }
}

function incremental(payload: Partial<{ items: Item[]; series: Item[]; snapshots: Snapshot[]; deletedItems: string[]; deletedSeries: string[]; syncCursor: number; dbEpoch: string }>) {
  return {
    ok: true,
    result: {
      type: 'sync',
      full: false,
      dbEpoch: 'epoch-1',
      syncCursor: 5,
      hasMore: false,
      nextCursor: null,
      items: [],
      series: [],
      snapshots: [],
      deletedItems: [],
      deletedSeries: [],
      zone: 'Asia/Singapore',
      ...payload,
    },
  }
}

/** Install a fetch stub that answers POST /cmd sync.pull: first-page calls
 *  (cursor args) consume `first` responses in FIFO order; continuation pages
 *  are looked up by their pageOffset. Records every sync.pull call. */
function stubPaginatedSyncPull(pages: Map<string, unknown>, first: unknown[] = []) {
  const syncPullCalls: Record<string, unknown>[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/cmd' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { op: string; args: Record<string, unknown> }
        if (body.op === 'sync.pull') {
          syncPullCalls.push(body.args)
          let payload: unknown
          if (body.args.pageOffset !== undefined) {
            const key = `page:${body.args.pageOffset}`
            if (!pages.has(key)) throw new Error(`unexpected sync.pull page: ${JSON.stringify(body.args)}`)
            payload = pages.get(key)
          } else {
            if (first.length === 0) throw new Error(`unexpected first sync.pull: ${JSON.stringify(body.args)}`)
            payload = first.shift()
          }
          return new Response(JSON.stringify(payload), { status: 200 })
        }
      }
      throw new TypeError(`unexpected fetch ${url}`)
    }),
  )
  return syncPullCalls
}

beforeEach(async () => {
  vi.unstubAllGlobals()
  resetSyncEngine()
  pinClock('2026-10-12T08:00')
  await freshReplica()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  pinClock(null)
})

describe('M1: paginated full sync accumulates all pages, applies once', () => {
  it('7 items + 3 snapshots over limit-2 pages (5 pages) all survive in memory AND IndexedDB; stale rows are gone', async () => {
    // stale replica state that the server set does NOT contain — a partial
    // apply (the M1 bug) would leave these behind or wipe live pages
    const staleItem = makeItem({ uid: 'aaaa0000-0000-4e6f-8000-000000000000', title: 'stale item' })
    const staleSnap: Snapshot = { date: '2026-01-01', timeZone: 'Asia/Singapore', entries: [] }
    const serverItems = Array.from({ length: 7 }, (_, i) =>
      makeItem({ uid: `bbbb0001-0000-4e6f-8000-00000000000${i}`, title: `server item ${i}` }),
    )
    const serverSnaps: Snapshot[] = ['2026-10-10', '2026-10-11', '2026-10-12'].map((date) => ({
      date,
      timeZone: 'Asia/Singapore',
      entries: [{ uid: serverItems[0].uid, kind: 'task' as const, title: 'x', outcome: 'done' as const, at: `${date}T09:00`, tags: [] }],
    }))
    await freshReplica({ items: [staleItem], snapshots: [staleSnap] })

    // Paginate exactly like CachedStore: sorted items, then snapshots, limit 2.
    const all = [...serverItems.sort((a, b) => a.uid.localeCompare(b.uid)), ...serverSnaps.sort((a, b) => a.date.localeCompare(b.date))]
    const pages = new Map<string, unknown>()
    const LIMIT = 2
    for (let offset = 0; offset < all.length; offset += LIMIT) {
      const slice = all.slice(offset, offset + LIMIT)
      const hasMore = offset + LIMIT < all.length
      const page = {
        items: slice.filter((r) => 'uid' in r),
        series: [],
        snapshots: slice.filter((r) => 'date' in r),
        hasMore,
        nextCursor: hasMore ? offset + LIMIT : null,
        syncCursor: 42,
      }
      if (offset === 0) pages.set('first', fullSnapshot(page.items as Item[], page.snapshots as Snapshot[], 42, 'epoch-1', hasMore, page.nextCursor))
      else pages.set(`page:${offset}`, fullSnapshot(page.items as Item[], page.snapshots as Snapshot[], 42, 'epoch-1', hasMore, page.nextCursor))
    }
    expect(pages.size).toBe(5) // genuinely multi-page

    const applySpy = vi.spyOn(localStore, 'applySyncPull')
    const calls = stubPaginatedSyncPull(pages, [pages.get('first')])
    pages.delete('first')
    await pullLatest()

    // all 5 pages were pulled in order…
    expect(calls).toHaveLength(5)
    expect(calls[0]).toMatchObject({ cursor: 0, limit: 2000 })
    expect(calls[1]).toMatchObject({ pageOffset: 2 })
    expect(calls[4]).toMatchObject({ pageOffset: 8 })
    // …but the accumulated snapshot was applied EXACTLY ONCE (the M1 bug
    // applied every page, wiping previous pages each time)
    expect(applySpy).toHaveBeenCalledTimes(1)
    expect(applySpy.mock.calls[0][0].items).toHaveLength(7)
    expect(applySpy.mock.calls[0][0].snapshots).toHaveLength(3)

    // memory holds every server row and none of the stale ones
    expect(localStore.memory.items.size).toBe(7)
    expect(localStore.memory.items.has(staleItem.uid)).toBe(false)
    expect(localStore.memory.snapshots.size).toBe(3)
    expect(localStore.memory.snapshots.has('2026-01-01')).toBe(false)
    for (const it of serverItems) expect(localStore.memory.items.get(it.uid)?.title).toBe(it.title)

    // IndexedDB agrees (cold-boot durability)
    const idbItems = (await idbAllItems()) as Item[]
    const idbSnaps = (await idbAllSnapshots()) as Snapshot[]
    expect(idbItems.map((i) => i.uid).sort()).toEqual(serverItems.map((i) => i.uid).sort())
    expect(idbSnaps.map((s) => s.date).sort()).toEqual(['2026-10-10', '2026-10-11', '2026-10-12'])

    // cursor + epoch bookkeeping saved at the END (final page's values)
    expect(localStore.syncCursor).toBe(42)
    expect(localStore.dbEpoch).toBe('epoch-1')

    // a hard reload re-hydrates the full accumulated set from IndexedDB
    localStore.resetForTests()
    await localStore.ensureReady()
    expect(localStore.memory.items.size).toBe(7)
    expect(localStore.memory.snapshots.size).toBe(3)
    expect(localStore.syncCursor).toBe(42)
  })
})

describe('S3: pulls defer while the outbox holds pending ops', () => {
  it('a pull with pending ops is skipped; the flush that empties the outbox pulls right after', async () => {
    const syncPullCalls = stubPaginatedSyncPull(new Map([['first', fullSnapshot([], [], 9, 'epoch-1')]]))
    // transient 5xx keeps the op pending
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/cmd' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { op: string; args: Record<string, unknown> }
          if (body.op === 'sync.pull') {
            syncPullCalls.push(body.args)
            return new Response(JSON.stringify(fullSnapshot([], [], 9, 'epoch-1')), { status: 200 })
          }
          return new Response(JSON.stringify({ ok: false, error: 'boom', code: 'internal' }), { status: 500 })
        }
        throw new TypeError(`unexpected fetch ${url}`)
      }),
    )

    await queueMutation({ op: 'add', args: { title: 'pending op' } })
    await drainAutoFlush()
    expect(await outboxCount()).toBe(1)

    syncPullCalls.length = 0
    await pullLatest()
    // deferred — the server pull never ran against pending optimistic state
    expect(syncPullCalls).toHaveLength(0)
    expect(localStore.snapshotState().syncStatus).toBe('pending')

    // recovery: flush succeeds → pull runs immediately after the outbox empties
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/cmd' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { op: string; args: Record<string, unknown> }
          if (body.op === 'sync.pull') {
            syncPullCalls.push(body.args)
            return new Response(JSON.stringify(fullSnapshot([], [], 9, 'epoch-1')), { status: 200 })
          }
          return new Response(JSON.stringify({ ok: true, result: { type: 'item', item: { uid: 'x' } } }), { status: 200 })
        }
        throw new TypeError(`unexpected fetch ${url}`)
      }),
    )
    syncPullCalls.length = 0
    const outcome = await triggerFlush()
    expect(outcome.flushed).toBe(1)
    expect(await outboxCount()).toBe(0)
    expect(syncPullCalls.length).toBeGreaterThanOrEqual(1)
  })

  it('a quarantined op forces a cursor reset so the post-quarantine pull is a clean full resync', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/cmd' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { op: string; args: Record<string, unknown> }
          if (body.op === 'sync.pull') {
            pullCalls.push(String(init.body))
            return new Response(JSON.stringify(fullSnapshot([], [], 77, 'epoch-2')), { status: 200 })
          }
          return new Response(JSON.stringify({ ok: false, error: 'gone', code: 'not_found' }), { status: 404 })
        }
        throw new TypeError(`unexpected fetch ${url}`)
      }),
    )
    const pullCalls: string[] = []
    // start from an advanced cursor, as if the replica had synced before
    localStore.syncCursor = 50
    localStore.dbEpoch = 'epoch-1'
    await queueMutation({ op: 'add', args: { title: 'poisoned' } })
    await drainAutoFlush() // the auto-flush pass quarantines the op
    expect(await outboxCount()).toBe(0)
    // the stale cursor was dropped and the resync pull ran against it:
    // cursor 0 and NO dbEpoch on the wire (a null client epoch forces the
    // server's full-snapshot path)
    expect(pullCalls).toContainEqual(expect.stringContaining('"cursor":0'))
    expect(pullCalls.some((b) => JSON.parse(b).args.dbEpoch !== undefined)).toBe(false)
    expect(localStore.syncCursor).toBe(77)
    expect(localStore.dbEpoch).toBe('epoch-2')
    // and the quarantine banner survived the pull's own status writes
    const state = localStore.snapshotState()
    expect(state.syncStatus).toBe('error')
    expect(state.syncError).toContain('sync rejected')
  })
})

describe('S9: expired Access session during pull transitions to auth-expired and recovers', () => {
  function stubWithHealth(health: () => Response | { status: number; type: string }, cmd: (body: { op: string }) => unknown) {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url === '/health') {
          calls.push('/health')
          return health()
        }
        if (url === '/cmd' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { op: string }
          calls.push(body.op)
          return cmd(body)
        }
        throw new TypeError(`unexpected fetch ${url}`)
      }),
    )
    return calls
  }

  it('a sync.pull network death with a dead session lands on auth-expired (Sign-in chip), not generic error', async () => {
    stubWithHealth(
      () => ({ status: 0, type: 'opaqueredirect' }) as unknown as Response,
      () => {
        throw new TypeError('Failed to fetch')
      },
    )
    await pullLatest()
    expect(localStore.snapshotState().syncStatus).toBe('auth-expired')
    expect(localStore.snapshotState().syncError).toBeNull()
  })

  it('focus/visibility/online triggers recover auth-expired to idle when /health answers 200', async () => {
    const calls = stubWithHealth(
      () => new Response('{}', { status: 200 }),
      (body) => {
        if (body.op === 'sync.pull') return new Response(JSON.stringify(fullSnapshot([], [], 3, 'epoch-9')), { status: 200 })
        throw new TypeError('unexpected op')
      },
    )
    localStore.setSyncStatus('auth-expired')
    await triggerFlush()
    // probed /health, came back alive, caught up with a pull, ended idle
    expect(calls).toContain('/health')
    expect(calls).toContain('sync.pull')
    expect(localStore.snapshotState().syncStatus).toBe('idle')
    expect(localStore.snapshotState().syncError).toBeNull()
  })

  it('a still-dead session stays paused: no pull, auth-expired preserved', async () => {
    const calls = stubWithHealth(
      () => ({ status: 0, type: 'opaqueredirect' }) as unknown as Response,
      () => new Response(JSON.stringify(fullSnapshot([], [], 3)), { status: 200 }),
    )
    localStore.setSyncStatus('auth-expired')
    const outcome = await triggerFlush()
    expect(outcome.authExpired).toBe(true)
    expect(calls).toContain('/health')
    expect(calls).not.toContain('sync.pull')
    expect(localStore.snapshotState().syncStatus).toBe('auth-expired')
  })
})

describe('S6: zero-delta pulls skip emit + query invalidation', () => {
  it('applySyncPull returns false on an empty incremental delta and updates only the cursor meta', async () => {
    const listener = vi.fn()
    const unsubscribe = localStore.subscribe(listener)
    try {
      const payload = incremental({ syncCursor: 7, dbEpoch: 'epoch-1' }).result as Parameters<typeof localStore.applySyncPull>[0]
      const changed = await localStore.applySyncPull(payload)
      expect(changed).toBe(false)
      expect(localStore.syncCursor).toBe(7)
      expect(localStore.dbEpoch).toBe('epoch-1')
      expect(listener).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
    }
  })

  it('pullSync with a zero-delta payload does not invalidate the QueryClient; a real delta does', async () => {
    const invalidate = vi.fn()
    bindQueryClient({ invalidateQueries: invalidate } as unknown as QueryClient)
    const zeroDelta = incremental({ syncCursor: 5 })
    const realDelta = incremental({ items: [makeItem({ uid: 'cccc0003-0003-4e6f-8000-000000000003', title: 'fresh' })], syncCursor: 6 })
    const syncPullCalls = stubPaginatedSyncPull(new Map(), [zeroDelta, realDelta])
    await pullLatest()
    expect(syncPullCalls).toHaveLength(1)
    expect(invalidate).not.toHaveBeenCalled()
    expect(localStore.syncCursor).toBe(5)

    await pullLatest()
    expect(syncPullCalls).toHaveLength(2)
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(localStore.memory.items.has('cccc0003-0003-4e6f-8000-000000000003')).toBe(true)
    expect(localStore.syncCursor).toBe(6)
  })
})
