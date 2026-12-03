import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InMemoryStore, dispatch, defaultZone, type Item, type Snapshot } from '@tada/core'
import { freshReplica, pinClock } from './replica.js'
import { queueMutation, queryLocal, resetSyncEngine, triggerFlush } from '../src/lib/sync-engine.js'
import { pendingOps } from './replica.js'

/** A series whose weekly occurrence includes the anchor itself. */
const SERIES: Item = {
  uid: 'cccc0001-0001-4e6f-8000-000000000001',
  kind: 'task',
  title: 'weekly review',
  timeZone: 'Asia/Singapore',
  status: 'confirmed',
  tags: [],
  refs: [],
  recoveries: [],
  reschedules: [],
  recurrenceRule: 'FREQ=WEEKLY',
  start: '2026-10-12T08:00',
  createdAt: '2026-10-01T08:00',
  updatedAt: '2026-10-01T08:00',
}

const OCC_START = '2026-10-12T08:00'

/** The replaying server's dispatch clock, pinned to the same instant the
 *  local apply used so the snapshot day matches. */
function serverCtx() {
  return { zone: defaultZone(), now: '2026-10-12T08:00' }
}

beforeEach(async () => {
  vi.unstubAllGlobals()
  resetSyncEngine()
  pinClock('2026-10-12T08:00')
  await freshReplica({ series: [SERIES] })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  pinClock(null)
})

describe('M7: offline occurrence done carries a client-minted uid end to end', () => {
  it('done <seriesUid>@<start> materializes the SAME uid locally and on the server replay — zero duplicates', async () => {
    // the offline tap (identical to the SW Done action's args)
    const ref = `${SERIES.uid}@${OCC_START}`
    const { result } = await queueMutation({ op: 'done', args: { ref } })
    const localItem = (result as { item: Item }).item
    expect(localItem.recurrenceOf).toBe(SERIES.uid)
    expect(localItem.start).toBe(OCC_START)
    expect(localItem.completedAt).toBeTruthy()

    // the queued op carries the client-minted uid
    const ops = await pendingOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].op).toBe('done')
    expect(ops[0].args.ref).toBe(ref)
    expect(ops[0].args.uid).toBe(localItem.uid)

    // local replica: exactly ONE occurrence materialized, no phantom
    const localShow = (await queryLocal('show', { ref: SERIES.uid })) as { occurrences?: Item[] }
    expect(localShow.occurrences).toHaveLength(1)
    expect(localShow.occurrences![0].uid).toBe(localItem.uid)

    // server replay: a fresh server store seeded with the same series replays
    // the outbox op verbatim — the materialized occurrence must land on the
    // SAME uid (opId idempotency also means this op replays exactly once)
    const server = new InMemoryStore()
    await server.putTemplate(SERIES)
    const replay = (await dispatch(server, { op: 'done', args: { ref, uid: ops[0].args.uid as string } }, serverCtx())) as { type: string; item: Item }
    expect(replay.type).toBe('done')
    expect(replay.item.uid).toBe(localItem.uid)

    // server state: exactly one occurrence item, one snapshot entry — no
    // duplicate/phantom row under a different uid
    const serverItems = await server.listItems()
    expect(serverItems).toHaveLength(1)
    expect(serverItems[0].uid).toBe(localItem.uid)
    const serverSnap: Snapshot | null = await server.getSnapshot('2026-10-12')
    expect(serverSnap?.entries.map((e) => e.uid)).toEqual([localItem.uid])
  })

  it('a plain done (no @ occurrence) does NOT mint a uid', async () => {
    const { recurrenceRule: _rr, start: _st, ...plain } = { ...SERIES, uid: 'cccc0002-0002-4e6f-8000-000000000002' }
    await freshReplica({ items: [plain as Item] })
    await queueMutation({ op: 'done', args: { ref: plain.uid } })
    const ops = await pendingOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].args.uid).toBeUndefined()
  })
})

/** Flush sanity: the done op replays over /cmd with the SAME args (uid
 *  included) and its opId — the server's idempotent answer clears the queue. */
describe('flush replay keeps the client uid', () => {
  it('the outbox flush posts done with args.uid + opId intact', async () => {
    const seen: { op: string; args: Record<string, unknown>; opId?: string }[] = []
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
                result: { type: 'sync', full: true, dbEpoch: 'e', syncCursor: 1, hasMore: false, nextCursor: null, items: [SERIES], series: [SERIES], snapshots: [], deletedItems: [], deletedSeries: [], zone: 'Asia/Singapore' },
              }),
              { status: 200 },
            )
          }
          seen.push(body)
          return new Response(JSON.stringify({ ok: true, result: { type: 'done', item: {}, snapshotDate: '2026-10-12', alreadyDone: false, materialized: true } }), { status: 200 })
        }
        throw new TypeError(`unexpected fetch ${url}`)
      }),
    )
    await queueMutation({ op: 'done', args: { ref: `${SERIES.uid}@${OCC_START}` } })
    const outcome = await triggerFlush()
    expect(outcome.flushed).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0].op).toBe('done')
    expect(typeof seen[0].args.uid).toBe('string')
    expect(typeof seen[0].opId).toBe('string')
  })
})
