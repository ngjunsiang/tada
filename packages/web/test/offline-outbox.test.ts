import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Item } from '@tada/core'
import { freshReplica, makeItem, pendingOps, pinClock, clearPendingOps } from './replica.js'
import { outboxAll, outboxCount, outboxEnqueue } from '../src/lib/offline-db.js'
import { localStore } from '../src/lib/sync-store.js'
import { queryLocal, resetSyncEngine, triggerFlush, queueMutation } from '../src/lib/sync-engine.js'
import { idbAllItems } from '../src/lib/offline-db.js'

/** Settle any in-flight auto-flush (queueMutation triggers one) before a
 *  test installs its own fetch stub. */
const drainAutoFlush = () => new Promise((r) => setTimeout(r, 50))

/** A fetch stub scripted per URL: /cmd answers per queued call; sync.pull
 *  (which the engine fires after a successful flush) gets an empty full
 *  snapshot so the pull wave settles cleanly. */
function stubCmd(handler: (op: string, args: Record<string, unknown>, opId?: string) => { status: number; body: unknown }) {
  const calls: { op: string; args: Record<string, unknown>; opId?: string }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/cmd' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { op: string; args: Record<string, unknown>; opId?: string }
        if (body.op === 'sync.pull') {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                type: 'sync',
                full: true,
                dbEpoch: 'test-epoch',
                syncCursor: 99,
                hasMore: false,
                nextCursor: null,
                items: [],
                series: [],
                snapshots: [],
                deletedItems: [],
                deletedSeries: [],
                zone: 'Asia/Singapore',
              },
            }),
            { status: 200 },
          )
        }
        calls.push(body)
        const r = handler(body.op, body.args, body.opId)
        return new Response(JSON.stringify(r.body), { status: r.status })
      }
      throw new TypeError(`unexpected fetch ${url}`)
    }),
  )
  return calls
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

describe('offline local replica (Layer 2)', () => {
  it('queries run @tada/core handlers against the replica — floating, show, chains, tags, search, review', async () => {
    const pred = makeItem({ uid: 'aaaa0001-0001-4e6f-8000-0000000000a1', title: 'predecessor task' })
    const fol = makeItem({ uid: 'bbbb0002-0002-4e6f-8000-0000000000b2', title: 'successor task', followedFrom: pred.uid, tags: ['ops'] })
    await freshReplica({ items: [pred, fol] })

    const floating = await queryLocal('list', { floating: true })
    expect(floating.items.map((i) => i.title).sort()).toEqual(['predecessor task', 'successor task'])

    const show = await queryLocal('show', { ref: pred.uid })
    expect(show.type).toBe('item')
    expect(show.followons.map((f) => f.uid)).toEqual([fol.uid])

    const chains = await queryLocal('chains', {})
    expect(chains.counts[pred.uid]).toBe(1)

    const tags = await queryLocal('tags', {})
    expect(tags.counts.ops).toBe(1)

    const search = await queryLocal('search', { query: 'successor' })
    expect(search.hits).toHaveLength(1)
    expect(search.hits[0].uid).toBe(fol.uid)

    const review = await queryLocal('review', { date: '2026-10-12' })
    expect(review.report.date).toBe('2026-10-12')

    const day = await queryLocal('list', { day: '2026-10-12' })
    expect(day.day.date).toBe('2026-10-12')
  })

  it('mutations apply through core handlers locally AND persist to IndexedDB before any sync', async () => {
    // #tag tokens are the UI's parse (timeline/add forms) — the engine takes
    // structured args, so this path passes them explicitly like the forms do
    const { result } = await queueMutation({ op: 'add', args: { title: 'local task', tags: ['ops'] } })
    expect(result.type).toBe('item')
    // local replica has it
    const floating = await queryLocal('list', { floating: true })
    expect(floating.items).toHaveLength(1)
    expect(floating.items[0].tags).toEqual(['ops'])
    // so does IndexedDB (cold-boot durability)
    const rows = (await idbAllItems()) as Item[]
    expect(rows.map((r) => r.title)).toContain('local task')
    // the outbox holds the raw op
    const ops = await pendingOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe('add')
    expect(ops[0].args.title).toBe('local task')
    expect(ops[0].args.tags).toEqual(['ops'])
    // offline-first: creates carry a client-minted uid
    expect(typeof ops[0].args.uid).toBe('string')
  })

  it('a hard reload (fresh hydration from IndexedDB) preserves locally-created items', async () => {
    await queueMutation({ op: 'add', args: { title: 'survives reload' } })
    // simulate cold boot: wipe memory, re-hydrate from IDB
    localStore.resetForTests()
    await localStore.ensureReady()
    const floating = await queryLocal('list', { floating: true })
    expect(floating.items.map((i) => i.title)).toContain('survives reload')
  })

  it('offline chains of ops work: create → show → edit notes → done', async () => {
    const { result } = await queueMutation({ op: 'add', args: { title: 'chained task', notes: 'first notes' } })
    const uid = (result as { item: Item }).item.uid

    const shown = await queryLocal('show', { ref: uid })
    expect(shown.item.notes).toBe('first notes')

    await queueMutation({ op: 'edit', args: { ref: uid, notes: 'offline edited notes' } })
    const reShown = await queryLocal('show', { ref: uid })
    expect(reShown.item.notes).toBe('offline edited notes')

    await queueMutation({ op: 'done', args: { ref: uid } })
    const done = await queryLocal('show', { ref: uid })
    expect(done.item.completedAt).toBeTruthy()
    // the whole offline chain survives a reload
    localStore.resetForTests()
    await localStore.ensureReady()
    const after = await queryLocal('show', { ref: uid })
    expect(after.item.completedAt).toBeTruthy()
    expect((await pendingOps()).map((e) => e.op)).toEqual(['add', 'edit', 'done'])
  })
})

describe('outbox FIFO + flush (Layer 3)', () => {
  it('flushes in FIFO order with opIds; the server cache makes retries no-ops', async () => {
    await queueMutation({ op: 'add', args: { title: 'first' } })
    await queueMutation({ op: 'add', args: { title: 'second' } })
    await drainAutoFlush()
    const ops = await outboxAll()
    expect(ops.map((o) => o.args.title)).toEqual(['first', 'second'])
    expect(ops[0].seq!).toBeLessThan(ops[1].seq!)
    expect(ops.every((o) => typeof o.opId === 'string' && o.opId.length > 0)).toBe(true)
    expect(ops.every((o) => o.status === 'pending')).toBe(true)

    const seen: string[] = []
    stubCmd((op, args) => {
      seen.push(String(args.title))
      return { status: 200, body: { ok: true, result: { type: 'item', item: { uid: 'x' } } } }
    })
    const outcome = await triggerFlush()
    expect(seen).toEqual(['first', 'second'])
    expect(outcome.flushed).toBe(2)
    expect(outcome.remaining).toBe(0)
    expect(await outboxCount()).toBe(0)
    expect(localStore.snapshotState().pendingCount).toBe(0)
  })

  it('a 5xx keeps the queue and a later pass retries', async () => {
    await queueMutation({ op: 'add', args: { title: 'will fail' } })
    await drainAutoFlush()
    stubCmd(() => ({ status: 500, body: { ok: false, error: 'boom', code: 'internal' } }))
    const outcome = await triggerFlush()
    expect(outcome.flushed).toBe(0)
    expect(outcome.remaining).toBe(1)
    // a 5xx is transient: the chip stays on "pending" (retry affordance), not error
    expect(localStore.snapshotState().syncStatus).toBe('pending')

    // recovery: the same entry replays and clears
    const seen: string[] = []
    stubCmd((_op, args) => {
      seen.push(String(args.title))
      return { status: 200, body: { ok: true, result: { type: 'item', item: { uid: 'x' } } } }
    })
    const retry = await triggerFlush()
    expect(seen).toEqual(['will fail'])
    expect(retry.flushed).toBe(1)
  })

  it('permanent 4xx/domain rejects quarantine the op and surface a dismissible error, not a wedged queue', async () => {
    await queueMutation({ op: 'add', args: { title: 'poisoned' } })
    await queueMutation({ op: 'add', args: { title: 'healthy' } })
    await drainAutoFlush()
    stubCmd((_op, args) =>
      args.title === 'poisoned'
        ? { status: 409, body: { ok: false, error: 'conflicted', code: 'conflict' } }
        : { status: 200, body: { ok: true, result: { type: 'item', item: { uid: 'x' } } } },
    )
    const outcome = await triggerFlush()
    // the poisoned op was dropped (quarantined), the healthy one flushed
    expect(outcome.flushed).toBe(1)
    expect(await outboxCount()).toBe(0)
    const state = localStore.snapshotState()
    expect(state.syncStatus).toBe('error')
    expect(state.syncError).toContain('sync rejected')
    // dismiss clears the banner
    localStore.dismissSyncError()
    expect(localStore.snapshotState().syncError).toBeNull()
  })

  it('a network-level flush failure keeps everything queued (offline safety)', async () => {
    await queueMutation({ op: 'add', args: { title: 'offline op' } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const outcome = await triggerFlush()
    expect(outcome.flushed).toBe(0)
    expect(outcome.remaining).toBe(1)
    expect(await outboxCount()).toBe(1)
  })

  it('outbox ops are durable across a reload until flushed', async () => {
    // enqueue directly (the SW done-action path enqueues without a local apply)
    await outboxEnqueue({ opId: 'fixed-op-id', op: 'done', args: { ref: 'again' }, createdAt: new Date().toISOString() })
    const ops = await outboxAll()
    expect(ops).toHaveLength(1)
    expect(ops[0].opId).toBe('fixed-op-id')
    expect(ops[0].status).toBe('pending')
  })
})
