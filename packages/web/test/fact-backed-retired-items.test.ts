/**
 * Fact-backed read/write path for retired Tasks (retirement recon §6 item 2,
 * slice S1 — the operator's white-modal fix, 2026-12-28).
 *
 * The live defect: after the drain retires a completed Task, the replica
 * deletes the entity row (by design — session-pull-retire pins that) while
 * the timeline keeps rendering the done row from the Event FACT under the
 * same uid (snapshotsFromFacts → TimelineView's done rows). Tapping it ran
 * core's `show` → resolve.ts:39 `CommandError: no item matches` → the white
 * detail-card modal.
 *
 * The fix under test: sync-store's dispatch retries a resolve miss against
 * the fact-backed projection overlay (fact-backed.ts) when the snapshot
 * journal holds a done/cancelled entry under the missed uid — `show`
 * resolves the history card, mutations get core's own alreadyDone / frozen
 * verdicts, and linking FROM history composes (never a raw not_found,
 * never a resurrection). The wire is the deletion-regression harness
 * (session-pull-retire fixtures) with the mock drain extended to apply
 * amends and Task creates faithfully.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandError, type Item, type Snapshot } from '@tada/core'
import { setWebappModeForTests } from '../src/lib/base.js'
import { flushSessionLane, resetSessionLane, sessionLane, sessionPull } from '../src/lib/session-lane.js'
import { queueMutation, queryLocal, resetSyncEngine, triggerFlush } from '../src/lib/sync-engine.js'
import { setWriteLaneForTests } from '../src/lib/write-lane.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, pinClock, pendingOps } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'

function jsonResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    type: 'default',
    statusText: status === 200 ? 'OK' : 'ERR',
    text: async () => text,
    json: async () => body,
  } as unknown as Response
}

const DAY = '2026-12-15'
/** The pinned clock (Asia/Singapore) — the done's completedAt / the fact's
 *  resolved_at naive projection land on the same minute. */
const DONE_AT = `${DAY}T10:00`

/** uuid-shaped source ids (isUuid gates the adapter projection). */
function uid(n: number): string {
  return `abcd1234-4d5a-4e6f-8000-${String(n).padStart(12, '0')}`
}

interface FactSpec {
  soilUuid: string
  sourceId: string
  title: string
  day?: string
  status?: string
}

/** One Event fact EXACTLY as the api's _row_to_fact_response returns it. */
function eventFactRow(spec: FactSpec): Record<string, unknown> {
  return {
    uuid: spec.soilUuid,
    type: 'Event',
    data: {
      source_id: spec.sourceId,
      title: spec.title,
      kind: 'task',
      start_at: null,
      tags: [],
    },
    metadata: {
      source: 'tada',
      day: spec.day ?? DAY,
      status: spec.status ?? 'completed',
      resolved_at: `${spec.day ?? DAY}T02:00:00+00:00`,
    },
    integrity_hash: `sha256:${spec.soilUuid}`,
    fidelity: 'primary',
    realized_at: `${spec.day ?? DAY}T02:00:00+00:00`,
    canonical_at: `${spec.day ?? DAY}T02:00:00+00:00`,
    superseded_by: null,
    superseded_at: null,
  }
}

/** One drained entity row in the /mg query answer shape — a FLOATING task. */
function entityRow(coreUuid: string, sourceId: string, title: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uuid: coreUuid,
    type: 'Task',
    data: {
      source_id: sourceId,
      title,
      kind: 'task',
      status: 'confirmed',
      start_at: null,
      duration: null,
      time_zone: 'Asia/Singapore',
      appear_after: null,
      notify: null,
      focus: null,
      tags: [],
      recurrence_of: null,
      follows_from: null,
      refs: { tada: sourceId },
      ...over,
    },
    metadata: null,
    created_at: '2026-12-14T02:00:00Z',
    updated_at: '2026-12-14T02:00:00Z',
  }
}

interface MgState {
  tasks: Array<Record<string, unknown>>
  recurrences: Array<Record<string, unknown>>
  facts: Array<Record<string, unknown>>
}

/** The mock /mg wire (session-pull-retire's harness), extended: the drain leg
 *  also APPLIES amends (data merge) and Task creates (row with refs.tada =
 *  the internal uuid), so a follow-on's link survives the post-flush walk
 *  exactly as the real server's would. */
function mgMock(state: MgState) {
  const calls: Array<Record<string, unknown>> = []
  const drainBodies: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/-/health') {
      return jsonResponse(200, { status: 'ok', apps: { tada: { write_lane: true } } })
    }
    if (url === '/mg/drain') {
      const body = JSON.parse(String(init?.body)) as {
        batch_id: string
        records: Array<{ internal_uuid: string; type: string; op: string; payload: Record<string, unknown> }>
      }
      drainBodies.push(body as unknown as Record<string, unknown>)
      const results = body.records.map((rec) => {
        if (rec.op === 'retire') {
          const key = rec.internal_uuid.startsWith('core_')
            ? rec.internal_uuid
            : `core_${rec.internal_uuid.slice(0, 8)}`
          const byRef = state.tasks.findIndex(
            (t) =>
              (t.data as Record<string, unknown>)['refs'] &&
              ((t.data as Record<string, unknown>)['refs'] as Record<string, string>)['tada'] === rec.internal_uuid,
          )
          if (byRef >= 0) {
            state.tasks.splice(byRef, 1)
            return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: key }
          }
          const byUuid = state.tasks.findIndex((t) => t.uuid === rec.internal_uuid)
          if (byUuid >= 0) {
            state.tasks.splice(byUuid, 1)
            return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: rec.internal_uuid }
          }
          return {
            internal_uuid: rec.internal_uuid,
            status: 'rejected',
            reason: 'retire for unknown internal uuid (no prior drained create)',
          }
        }
        if (rec.op === 'amend' && rec.type === 'Task') {
          const byRef = state.tasks.findIndex(
            (t) =>
              (t.data as Record<string, unknown>)['refs'] &&
              ((t.data as Record<string, unknown>)['refs'] as Record<string, string>)['tada'] === rec.internal_uuid,
          )
          const byUuid = byRef < 0 ? state.tasks.findIndex((t) => t.uuid === rec.internal_uuid) : byRef
          if (byUuid >= 0) {
            Object.assign(state.tasks[byUuid]!['data'] as Record<string, unknown>, rec.payload)
            return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: state.tasks[byUuid]!['uuid'] }
          }
          // a retired target stays a REJECT (dead-target; api drain.py amends
          // resolve live rows only — the 47272c2 fallback is relations-only)
          return {
            internal_uuid: rec.internal_uuid,
            status: 'rejected',
            reason: 'amend for unknown internal uuid (no prior drained create)',
          }
        }
        if (rec.op === 'create' && rec.type === 'Task') {
          const { relations: _relations, ...data } = rec.payload as Record<string, unknown>
          const sourceId = String(data['source_id'])
          state.tasks.push(entityRow(`core_${rec.internal_uuid.slice(0, 8)}`, sourceId, String(data['title']), data))
          return {
            internal_uuid: rec.internal_uuid,
            status: 'mapped',
            global_uuid: `core_${rec.internal_uuid.slice(0, 8)}`,
          }
        }
        if (rec.op === 'create' && (rec.type === 'Event' || rec.type === 'Note')) {
          const payload = rec.payload as { data?: Record<string, unknown>; metadata?: Record<string, unknown> }
          if (rec.type === 'Event') {
            state.facts.push(
              eventFactRow({
                soilUuid: `soil_${rec.internal_uuid.slice(0, 8)}`,
                sourceId: String(payload.data?.['source_id']),
                title: String(payload.data?.['title']),
                day: String(payload.metadata?.['day']),
                status: String(payload.metadata?.['status']),
              }),
            )
          }
          return {
            internal_uuid: rec.internal_uuid,
            status: 'mapped',
            global_uuid: `soil_${rec.internal_uuid.slice(0, 8)}`,
          }
        }
        return { internal_uuid: rec.internal_uuid, status: 'mapped', global_uuid: `core_${rec.internal_uuid.slice(0, 8)}` }
      })
      return jsonResponse(200, { batch_id: body.batch_id, results })
    }
    if (url !== '/mg') throw new Error(`unexpected fetch ${url}`)
    const body = JSON.parse(String(init?.body)) as {
      op: string
      type?: string
      target_type?: string
      count?: number
      start_index?: number
    }
    expect(body.op).toBe('query')
    calls.push(body)
    let rows: Array<Record<string, unknown>>
    if (body.target_type === 'fact') rows = state.facts
    else if (body.type === 'Task') rows = state.tasks
    else if (body.type === 'Recurrence') rows = state.recurrences
    else rows = []
    const start = body.start_index ?? 0
    const page = rows.slice(start, start + (body.count ?? 100))
    return jsonResponse(200, {
      ok: true,
      result: { results: page, total: rows.length, start_index: start, count: page.length },
    })
  })
  return { fetchMock, calls, drainBodies }
}

/** done → drain (retire + facts) → walk: the state every test below starts
 *  from — the row is deleted locally, the done rail still renders it. */
async function retiredTreeState() {
  const treeUid = uid(1225)
  const survivorUid = uid(1226)
  const state: MgState = {
    tasks: [entityRow('core_tree', treeUid, 'Set up Christmas tree'), entityRow('core_surv', survivorUid, 'survivor')],
    recurrences: [],
    facts: [],
  }
  const { fetchMock, drainBodies } = mgMock(state)
  vi.stubGlobal('fetch', fetchMock)
  await sessionPull()
  await queueMutation({ op: 'done', args: { ref: treeUid } })
  await flushSessionLane()
  await sessionPull()
  // the precondition the recon pins: the row is GONE, the fact remains
  expect(localStore.memory.items.has(treeUid)).toBe(false)
  expect((await queryLocal('list', { day: DAY }) as { day: { done: Array<{ uid: string }> } }).day.done.map((e) => e.uid)).toContain(treeUid)
  expect(drainBodies.length).toBeGreaterThan(0)
  return { treeUid, survivorUid, state, drainBodies }
}

beforeEach(async () => {
  setWebappModeForTests(true)
  setWriteLaneForTests(true)
  resetSyncEngine()
  resetSessionLane()
  await deleteSessionDatabase()
  await freshReplica()
  pinClock('2026-12-15T10:00')
})

afterEach(async () => {
  vi.unstubAllGlobals()
  resetSyncEngine()
  resetSessionLane()
  setWriteLaneForTests(null)
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

describe('fact-backed show on a retired uid (the white-modal fix)', () => {
  it('show on the dead uid RESOLVES the fact-backed item — full fields, no CommandError', async () => {
    const { treeUid, drainBodies } = await retiredTreeState()

    // THE FIX: this used to throw `CommandError: no item matches "<uid>"`
    // (resolve.ts:39 → ItemDetail's error line). It now resolves the history
    // card from the Event fact under the same uid.
    const shown = (await queryLocal('show', { ref: treeUid })) as {
      type: string
      item: Item
      isTemplate?: boolean
      followons?: Item[]
    }
    expect(shown.type).toBe('item')
    expect(shown.item.uid).toBe(treeUid)
    expect(shown.item.title).toBe('Set up Christmas tree')
    expect(shown.item.kind).toBe('task')
    expect(shown.item.status).toBe('confirmed')
    expect(shown.item.completedAt).toBe(DONE_AT)
    expect(shown.isTemplate).toBe(false)
    expect(Array.isArray(shown.followons)).toBe(true)
    // NO RESURRECTION: nothing persisted behind the projection
    expect(localStore.memory.items.has(treeUid)).toBe(false)
    expect((await localStore.idbCounts()).items).toBe(1) // the survivor only
  })

  it('the fact-backed card enriches like a live one — its follow-ons resolve', async () => {
    const { treeUid, drainBodies } = await retiredTreeState()
    // a live successor already links FROM history (created by the fix below)
    const succ = uid(2000)
    localStore.memory.items.set(succ, {
      uid: succ,
      kind: 'task',
      title: 'untangle the lights',
      timeZone: 'Asia/Singapore',
      status: 'confirmed',
      tags: [],
      refs: [],
      recoveries: [],
      reschedules: [],
      followedFrom: treeUid,
      createdAt: DONE_AT,
      updatedAt: DONE_AT,
    })
    const shown = (await queryLocal('show', { ref: treeUid })) as { followons?: Item[] }
    expect(shown.followons?.map((f) => f.uid)).toContain(succ)
  })

  it('cold boot, never-hydrated uid: a seeded done entry still resolves', async () => {
    // no lane, no items — just the snapshot journal a previous session left
    const deadUid = uid(3000)
    const snap: Snapshot = {
      date: '2026-12-10',
      timeZone: 'Asia/Singapore',
      entries: [
        {
          uid: deadUid,
          kind: 'task',
          title: 'wrap gifts',
          notes: 'ribbon is in the drawer',
          start: '2026-12-10T08:00',
          duration: 'PT30M',
          outcome: 'done',
          at: '2026-12-10T09:00',
          tags: ['xmas'],
        },
      ],
    }
    await freshReplica({ snapshots: [snap] })
    const shown = (await queryLocal('show', { ref: deadUid })) as { item: Item }
    expect(shown.item.uid).toBe(deadUid)
    expect(shown.item.title).toBe('wrap gifts')
    expect(shown.item.notes).toBe('ribbon is in the drawer')
    expect(shown.item.start).toBe('2026-12-10T08:00')
    expect(shown.item.duration).toBe('PT30M')
    expect(shown.item.tags).toEqual(['xmas'])
    expect(shown.item.completedAt).toBe('2026-12-10T09:00')
  })
})

describe('fact-backed mutations on a retired uid (honest verdicts)', () => {
  it('done on the dead uid → idempotent alreadyDone — no error, no new effects, no resurrection', async () => {
    const { treeUid, drainBodies } = await retiredTreeState()
    const batchesBefore = drainBodies.length

    const { result } = await queueMutation({ op: 'done', args: { ref: treeUid } })
    expect(result).toMatchObject({ type: 'done', alreadyDone: true })
    expect((result as { item: { uid: string } }).item.uid).toBe(treeUid)

    const outcome = await flushSessionLane()
    expect(outcome.flushed).toBe(0) // the retire already drained — nothing to send
    expect(drainBodies.length).toBe(batchesBefore) // no drain POST at all
    expect(await pendingOps()).toHaveLength(0)
    expect(localStore.memory.items.has(treeUid)).toBe(false)
    expect((await localStore.idbCounts()).items).toBe(1)
  })

  it('followon {ref: live, after: dead} composes — the successor carries followedFrom = the dead uid and the amend drains it', async () => {
    const { treeUid, survivorUid, drainBodies } = await retiredTreeState()

    const { result } = await queueMutation({ op: 'followon', args: { ref: survivorUid, after: treeUid } })
    expect((result as { item: Item }).item.followedFrom).toBe(treeUid)
    const shown = (await queryLocal('show', { ref: survivorUid })) as { item: Item }
    expect(shown.item.followedFrom).toBe(treeUid)

    await flushSessionLane()
    const records = drainBodies.flatMap((b) => b['records'] as Array<Record<string, unknown>>)
    const amend = records.find((r) => r['op'] === 'amend' && (r['payload'] as Record<string, unknown>)['source_id'] === survivorUid)
    expect(amend).toBeDefined()
    expect((amend!['payload'] as Record<string, unknown>)['follows_from']).toBe(treeUid)

    // the post-flush walk keeps the link (the mock amend applied server-side)
    // and STILL no resurrection of the retired row
    await sessionPull()
    const after = (await queryLocal('show', { ref: survivorUid })) as { item: Item }
    expect(after.item.followedFrom).toBe(treeUid)
    expect(localStore.memory.items.has(treeUid)).toBe(false)
  })

  it('followon whose SUCCESSOR is retired composes a NEW live successor from the projection', async () => {
    const { treeUid, survivorUid, drainBodies } = await retiredTreeState()

    // e.g. "link a predecessor…" on the fact-backed card, or picking the done
    // row in follow-on mode: the dead uid has no row to amend — a new live
    // successor is composed from its projection, following the op's anchor.
    const { result } = await queueMutation({ op: 'followon', args: { ref: treeUid, after: survivorUid } })
    const composed = (result as { item: Item }).item
    expect(composed.uid).not.toBe(treeUid) // a NEW uid — the dead one stays history
    expect(composed.title).toBe('Set up Christmas tree')
    expect(composed.followedFrom).toBe(survivorUid)
    expect(composed.completedAt).toBeUndefined()
    expect(localStore.memory.items.has(composed.uid)).toBe(true)
    expect(localStore.memory.items.has(treeUid)).toBe(false)

    await flushSessionLane()
    const records = drainBodies.flatMap((b) => b['records'] as Array<Record<string, unknown>>)
    const create = records.find((r) => r['op'] === 'create' && (r['payload'] as Record<string, unknown>)['source_id'] === composed.uid)
    expect(create).toBeDefined()
    expect(create!['type']).toBe('Task')
    // the drained create carries follows_from — the server resolves retired
    // relation targets (47272c2); here the anchor is live anyway
    expect((create!['payload'] as Record<string, unknown>)['follows_from']).toBe(survivorUid)
    // no amend against the retired entity ever went on the wire
    expect(records.some((r) => r['op'] === 'amend' && (r['payload'] as Record<string, unknown>)['source_id'] === treeUid)).toBe(false)
  })

  it('PWA lane parity: the composed followon queues as the `add` it became', async () => {
    const { treeUid, survivorUid, drainBodies } = await retiredTreeState()
    setWebappModeForTests(false)
    await queueMutation({ op: 'followon', args: { ref: treeUid, after: survivorUid } })
    const ops = await pendingOps()
    expect(ops).toHaveLength(1)
    expect(ops[0]!['op']).toBe('add')
    const args = ops[0]!['args'] as Record<string, unknown>
    expect(args['followsFrom']).toBe(survivorUid)
    expect(typeof args['uid']).toBe('string') // minted — the create identity
    expect(args['title']).toBe('Set up Christmas tree')
    // the local apply landed the composed successor; the retired uid stays dead
    const minted = args['uid'] as string
    expect(localStore.memory.items.get(minted)?.followedFrom).toBe(survivorUid)
    expect(localStore.memory.items.has(treeUid)).toBe(false)
    await triggerFlush() // the /cmd replay fails against this mock — harmless; the op stays queued
    expect(await pendingOps()).toHaveLength(1)
  })

  it.each([
    ['edit', { ref: uid(1225), title: 'x' }],
    ['defer', { ref: uid(1225), date: '2026-12-16' }],
    ['cancel', { ref: uid(1225) }],
  ])('%p on the dead uid answers core\'s frozen conflict — never not_found, nothing queued', async (op, args) => {
    const { treeUid, drainBodies } = await retiredTreeState()
    const err = await queueMutation({ op, args: { ...args, ref: treeUid } }).then(
      () => null,
      (e) => e,
    )
    expect(err).toBeInstanceOf(CommandError)
    const cmdErr = err as CommandError
    expect(cmdErr.code).toBe('conflict')
    expect(cmdErr.message).toBe(`item ${treeUid} is done and frozen`)
    expect(await pendingOps()).toHaveLength(0)
    expect(localStore.memory.items.has(treeUid)).toBe(false)
  })

  it('a hand-dispatched followon on a dead successor hits the overlay write guard — the frozen conflict, not a resurrected row', async () => {
    const { treeUid, survivorUid, drainBodies } = await retiredTreeState()
    // bypass the engine's rewrite: the seam's backstop must refuse to persist
    // a projection (NO RESURRECTION) with core's own verdict
    await expect(
      localStore.dispatchLocal({ op: 'followon', args: { ref: treeUid, after: survivorUid } } as never),
    ).rejects.toMatchObject({ code: 'conflict', message: `item ${treeUid} is done and frozen` })
    expect(localStore.memory.items.has(treeUid)).toBe(false)
    expect(localStore.memory.items.get(survivorUid)?.followedFrom).toBeUndefined()
  })
})

describe('cancelled fact entries present cancelled', () => {
  it('show projects status cancelled; mutations answer the cancelled conflict', async () => {
    const deadUid = uid(3100)
    const snap: Snapshot = {
      date: '2026-12-10',
      timeZone: 'Asia/Singapore',
      entries: [
        {
          uid: deadUid,
          kind: 'task',
          title: 'skip me',
          outcome: 'cancelled',
          at: '2026-12-10T09:00',
          tags: [],
        },
      ],
    }
    await freshReplica({ snapshots: [snap] })
    const shown = (await queryLocal('show', { ref: deadUid })) as { item: Item }
    expect(shown.item.status).toBe('cancelled')
    expect(shown.item.completedAt).toBeUndefined() // a cancelled item never carries completedAt
    for (const [op, args] of [
      ['edit', { ref: deadUid, title: 'x' }],
      ['done', { ref: deadUid }],
    ] as const) {
      const err = await queueMutation({ op, args }).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(CommandError)
      expect((err as CommandError).code).toBe('conflict')
      expect((err as CommandError).message).toBe(`item ${deadUid} is cancelled and frozen`)
    }
    expect(localStore.memory.items.has(deadUid)).toBe(false)
  })
})

describe('the walk-deletion invariants stay the law (spot check)', () => {
  it('a full walk re-asserts deletion while the done rail keeps the fact row', async () => {
    const { treeUid, drainBodies } = await retiredTreeState()
    // the walk inside retiredTreeState already dropped the row; a SECOND walk
    // (delta again) must not resurrect it through the new seam
    await sessionPull()
    expect(localStore.memory.items.has(treeUid)).toBe(false)
    expect((await queryLocal('show', { ref: treeUid }) as { item: Item }).item.uid).toBe(treeUid)
    const { replica } = sessionLane()
    expect(await replica.get('core_tree')).toBeNull()
  })
})
