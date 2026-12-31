/** The webapp write lane (slice 5.1c C4; spec §5.2/§7.2/§7.3): the flip
 *  flag contract (absent = 5.1b viewer bit-for-bit; advertised = capture
 *  surfaces + outbox), the platform-mode dead-code gates (NO /cmd or
 *  sync.pull request may fire from a platform page), the op→effect
 *  translation (create / full-mirror amend / Event-Note fact pair), replay
 *  through a MOCKED session-drain wire (no live platform), the offline
 *  queue + reconnect replay, and the auth-death pause. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import {
  getWriteLaneState,
  LANE_SEEN_ACTIVE_KEY,
  refreshWriteLaneFlag,
  setWriteLaneForTests,
  subscribeWriteLane,
  writeLaneActive,
  writeLaneFromHealth,
} from '../src/lib/write-lane.js'
import {
  discardDeadLetters,
  enqueueEffects,
  flushSessionLane,
  naiveToUtcIso,
  resetSessionLane,
  sessionLane,
  sessionPull,
  snapshotsFromFacts,
  taskPayload,
  translateMutation,
} from '../src/lib/session-lane.js'
import { queryLocal, queueMutation, ReadOnlyViewerError, resetSyncEngine, triggerFlush } from '../src/lib/sync-engine.js'
import { pullCompanion } from '../src/lib/companion.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, makeItem, pinClock } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'
import { buildCreateEffect, OutboxClient } from '@memogarden/appkit/session'
import type { ReplicaRecord } from '@memogarden/appkit/session'
import type { Item } from '@tada/core'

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

interface Wire {
  urls: string[]
  drainBodies: Array<Record<string, unknown>>
  queryAnswers: Array<Record<string, unknown>>
}

/** A mock platform wire: GET /-/health, POST /mg (query), POST /mg/drain.
 *  ANY other URL (esp. /cmd, sync.pull) FAILS THE TEST — the platform page
 *  speaks /mg + /mg/drain only. */
function makePlatformWire(opts: { health?: unknown; failDrain?: boolean } = {}): { wire: Wire; fetchMock: ReturnType<typeof vi.fn> } {
  const wire: Wire = { urls: [], drainBodies: [], queryAnswers: [] }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    wire.urls.push(url)
    if (url === '/-/health') return jsonResponse(200, opts.health ?? {})
    if (url === '/mg') {
      const body = JSON.parse(String(init?.body)) as { op: string; type?: string; target_type?: string }
      if (body.op !== 'query') throw new Error(`unexpected /mg op ${body.op}`)
      const answer = wire.queryAnswers.shift() ?? { ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } }
      return jsonResponse(200, answer)
    }
    if (url === '/mg/drain') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      wire.drainBodies.push(body)
      if (opts.failDrain) throw new TypeError('network down')
      const records = body.records as Array<{ internal_uuid: string; type: string; op: string }>
      const results = records.map((r) => ({
        internal_uuid: r.internal_uuid,
        status: 'mapped',
        // fact-lane records (Event/Note facts + the tada#7 Relation retarget) mint soil_ globals
        global_uuid:
          r.type === 'Event' || r.type === 'Note' || r.type === 'Relation'
            ? `soil_${r.internal_uuid.slice(0, 8)}`
            : `core_${r.internal_uuid.slice(0, 8)}`,
      }))
      // the drain wire answers the BARE {batch_id, results} report (api/handlers/drain.py)
      return jsonResponse(200, { batch_id: body.batch_id, results })
    }
    throw new Error(`platform page fired a forbidden request: ${url}`)
  })
  return { wire, fetchMock }
}

/** One drained Task entity row in the /mg query answer shape. */
function taskRow(sourceId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uuid: `core_${sourceId.slice(0, 8)}`,
    type: 'Task',
    data: {
      source_id: sourceId,
      title: 'From Core',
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
    },
    metadata: null,
    created_at: '2026-12-14T02:00:00Z',
    updated_at: '2026-12-14T02:00:00Z',
    ...over,
  }
}


/** jsdom-safe onLine stub (defineProperty; restore after each test). */
let onLinePatched = false
const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine')
function setOnLine(v: boolean): void {
  Object.defineProperty(navigator, 'onLine', { value: v, configurable: true })
  onLinePatched = true
}
function restoreOnLine(): void {
  if (onLinePatched) {
    delete (navigator as { onLine?: unknown }).onLine
    onLinePatched = false
  }
}

beforeEach(async () => {
  setWebappModeForTests(true)
  setWriteLaneForTests(null)
  resetSyncEngine()
  resetSessionLane()
  await deleteSessionDatabase()
  await freshReplica()
})

afterEach(async () => {
  restoreOnLine()
  vi.unstubAllGlobals()
  resetSyncEngine()
  resetSessionLane()
  setWriteLaneForTests(null)
  setWebappModeForTests(null)
  resetSessionDbConnection()
})

// ============================================================================
// The flip flag (write-lane.ts)
// ============================================================================

describe('writeLaneFromHealth — the advertisement contract', () => {
  it('true only for apps.tada.write_lane === true', () => {
    expect(writeLaneFromHealth({ apps: { tada: { write_lane: true } } })).toBe(true)
    expect(writeLaneFromHealth({ apps: { tada: { write_lane: false } } })).toBe(false)
    expect(writeLaneFromHealth({ apps: { tada: {} } })).toBe(false)
    expect(writeLaneFromHealth({ apps: {} })).toBe(false)
    expect(writeLaneFromHealth({})).toBe(false) // pre-C4 payload — no apps key
    expect(writeLaneFromHealth({ apps: { billy: { write_lane: true } } })).toBe(false)
    expect(writeLaneFromHealth(null)).toBe(false)
    expect(writeLaneFromHealth('garbage')).toBe(false)
  })
})

describe('refreshWriteLaneFlag — boot + comeback probe', () => {
  it('webapp mode: /-/health advertises the lane → active + subscribers notified', async () => {
    const { fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', fetchMock)
    const seen: boolean[] = []
    subscribeWriteLane(() => seen.push(getWriteLaneState().active))
    expect(await refreshWriteLaneFlag()).toBe(true)
    expect(getWriteLaneState()).toEqual({ active: true, ready: true })
    expect(seen).toEqual([true])
  })

  it('absent flag (pre-C4 payload): probe settles ready with active=false', async () => {
    const { fetchMock } = makePlatformWire({ health: { status: 'ok' } })
    vi.stubGlobal('fetch', fetchMock)
    expect(await refreshWriteLaneFlag()).toBe(false)
    expect(getWriteLaneState()).toEqual({ active: false, ready: true })
  })

  it('network failure keeps the previous verdict and still settles ready', async () => {
    const { fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', fetchMock)
    await refreshWriteLaneFlag()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('down')
      }),
    )
    expect(await refreshWriteLaneFlag()).toBe(true) // previous verdict stands
  })

  it('OF-41: a non-ok probe (a CF 530 error page) keeps the previous verdict — it never un-sets a live flag', async () => {
    const { fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', fetchMock)
    await refreshWriteLaneFlag() // booted online: the flag settled true
    // the origin drops behind Cloudflare: the probe "succeeds" with an error page
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(530, '<html>cloudflare error</html>')))
    expect(await refreshWriteLaneFlag()).toBe(true) // transport failure, not an un-advertisement
    expect(getWriteLaneState()).toEqual({ active: true, ready: true })
    expect(localStorage.getItem(LANE_SEEN_ACTIVE_KEY)).toBe('1') // marker untouched
  })

  it('OF-41: a non-ok probe on a fresh profile still settles ready with active=false (fail-closed viewer)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(530, '<html>cloudflare error</html>')))
    expect(await refreshWriteLaneFlag()).toBe(false)
    expect(getWriteLaneState()).toEqual({ active: false, ready: true })
    expect(writeLaneActive()).toBe(false) // no marker → the safe default holds
  })

  it('non-webapp builds never probe (no platform origin)', async () => {
    setWebappModeForTests(false)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    expect(await refreshWriteLaneFlag()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(getWriteLaneState().ready).toBe(false)
  })
})

// ============================================================================
// OF-29 — the lane-seen-active marker: a probe confirming the lane persists
// `tada.lane-seen-active=1` (localStorage, NOT IndexedDB), and a used device
// cold-booting OFFLINE keeps the lane open on that marker alone — the write
// queues for the reconnect drain instead of dying in ReadOnlyViewerError.
// ============================================================================

describe('OF-29 — the lane-seen-active marker', () => {
  it('a probe confirming the lane persists the marker', async () => {
    const { fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', fetchMock)
    expect(localStorage.getItem(LANE_SEEN_ACTIVE_KEY)).toBeNull()
    await refreshWriteLaneFlag()
    expect(localStorage.getItem(LANE_SEEN_ACTIVE_KEY)).toBe('1')
  })

  it('an unadvertised probe never persists the marker', async () => {
    const { fetchMock } = makePlatformWire({ health: { status: 'ok' } })
    vi.stubGlobal('fetch', fetchMock)
    await refreshWriteLaneFlag()
    expect(localStorage.getItem(LANE_SEEN_ACTIVE_KEY)).toBeNull()
    expect(writeLaneActive()).toBe(false)
  })

  it('the marker alone keeps writeLaneActive() true on a cold boot (no live verdict yet)', () => {
    expect(writeLaneActive()).toBe(false) // fresh profile: no probe, no marker
    localStorage.setItem(LANE_SEEN_ACTIVE_KEY, '1')
    expect(writeLaneActive()).toBe(true)
    expect(getWriteLaneState()).toEqual({ active: false, ready: false }) // live verdict untouched
  })

  it('marker set → offline cold boot does NOT throw: the write queues, the chip shows offline', async () => {
    // the cold boot's probe dies on the dead network…
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('down')
      }),
    )
    // …but this is a USED device: the marker from its last live session stands
    localStorage.setItem(LANE_SEEN_ACTIVE_KEY, '1')
    await refreshWriteLaneFlag() // fails → verdict stays false, ready settles, marker kept
    expect(getWriteLaneState()).toEqual({ active: false, ready: true })
    expect(writeLaneActive()).toBe(true) // marker ORs the lane open
    pinClock('2026-12-26T10:00')
    setOnLine(false)
    const { result } = await queueMutation({ op: 'add', args: { title: 'offline capture' } })
    expect((result as { item: { uid: string } }).item.uid).toBeTruthy()
    expect((await sessionLane().outbox.pending()).length).toBe(1) // queued, not refused
    await triggerFlush()
    expect(localStore.snapshotState().syncStatus).toBe('offline') // the sync-pending posture
  })

  it('no marker → current behavior preserved: the offline cold boot still throws ReadOnlyViewerError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('down')
      }),
    )
    await refreshWriteLaneFlag()
    expect(writeLaneActive()).toBe(false)
    await freshReplica({ items: [makeItem()] })
    await expect(queueMutation({ op: 'focus', args: { ref: makeItem().uid, on: true } })).rejects.toBeInstanceOf(
      ReadOnlyViewerError,
    )
    expect((await sessionLane().outbox.pending()).length).toBe(0) // nothing enqueued behind the throw
  })
})

// ============================================================================
// Gating: viewer bit-for-bit vs the live lane
// ============================================================================

describe('gating — absent flag is the 5.1b viewer, advertised flag opens the lane', () => {
  it('absent flag: queueMutation rejects ReadOnlyViewerError and nothing is written', async () => {
    const { fetchMock } = makePlatformWire()
    vi.stubGlobal('fetch', fetchMock)
    await freshReplica({ items: [makeItem()] })
    await expect(queueMutation({ op: 'focus', args: { ref: makeItem().uid, on: true } })).rejects.toBeInstanceOf(
      ReadOnlyViewerError,
    )
    expect((await localStore.memory.getItem(makeItem().uid))?.focus).toBeUndefined()
    expect((await sessionLane().outbox.pending()).length).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled() // the backstop rejects before any wire traffic
  })

  it('advertised flag: an add applies locally AND enqueues a Task create effect', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    wire.queryAnswers.push({ ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    const { result } = await queueMutation({ op: 'add', args: { title: 'phone capture' } })
    const item = (result as { item: { uid: string } }).item
    expect(item.uid).toBeTruthy()
    expect(await localStore.memory.getItem(item.uid)).not.toBeNull() // optimistic UI apply
    const pending = await sessionLane().outbox.pending()
    expect(pending.length).toBe(1)
    expect(pending[0].kind).toBe('entity-create')
    expect(pending[0].records[0].internal_uuid).toBe(item.uid)
    // replay through the session-drain lane — never /cmd
    await triggerFlush()
    expect(wire.drainBodies.length).toBe(1)
    expect(wire.drainBodies[0]['app_id']).toBe('tada')
    const record = (wire.drainBodies[0]['records'] as Array<Record<string, unknown>>)[0]
    expect(record['op']).toBe('create')
    expect(record['type']).toBe('Task')
    expect((record['payload'] as Record<string, unknown>)['source_id']).toBe(item.uid)
    expect(wire.urls.every((u) => u === '/-/health' || u === '/mg' || u === '/mg/drain')).toBe(true)
  })

  it('the dead-code gates: no /cmd or sync.pull request can fire in platform mode', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    wire.queryAnswers.push({ ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    await triggerFlush() // lane path: drain + query only
    await triggerFlush() // viewer-path call shape too (flag off is covered above)
    expect(wire.urls.filter((u) => u === '/cmd')).toEqual([])
    expect(JSON.stringify(wire.urls)).not.toContain('/cmd')
  })
})

// ============================================================================
// Op → effect translation
// ============================================================================

describe('translateMutation — the drain-wire shapes', () => {
  it('done: Event fact pair FIRST (metadata.status/resolved_at, canonical_at) + RETIRE LAST (Task ends by conversion, NO amend — the ordering contract)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem({ notes: 'shaped notes', start: '2026-12-15T09:00', duration: 'PT1H' })
    await freshReplica({ items: [item] })
    pinClock('2026-12-15T10:00')
    const result = { type: 'done', item, snapshotDate: '2026-12-15', alreadyDone: false, materialized: false }
    // mirror the dispatcher: done writes the snapshot entry the pair is built from
    await localStore.memory.appendSnapshotEntries('2026-12-15', [
      { uid: item.uid, kind: 'task', title: item.title, outcome: 'done', at: '2026-12-15T10:00', tags: [], start: '2026-12-15T09:00', duration: 'PT1H', notes: 'shaped notes' },
    ], 'Asia/Singapore')
    const effects = await translateMutation('done', { ref: item.uid }, [], result)
    // the fixture models the unflushed window (no drained replica row, no
    // journal create) → the tada#10 prepend legitimately fires ahead of the
    // conversion records
    expect(effects.map((e) => e.kind)).toEqual(['entity-create', 'fact-pair', 'entity-retire'])
    const [create, pair, retire] = effects
    // the prepended create: the minted branch's builder — op=create, the
    // Task type, the item's uid identity, the full-mirror payload (source_id
    // = the uid), the item's own client timestamps
    expect(create.records[0].op).toBe('create')
    expect(create.records[0].type).toBe('Task')
    expect(create.records[0].internal_uuid).toBe(item.uid)
    expect((create.records[0].payload as Record<string, unknown>)['source_id']).toBe(item.uid)
    expect(typeof create.records[0].client_created_at).toBe('string')
    expect(typeof create.records[0].client_updated_at).toBe('string')
    // the conversion ordering contract: the Event fact is yielded BEFORE
    // the retire (task.yaml:153–156 — a retired Task with no Event record
    // is the unrecoverable direction); the retire is the entity grammar
    // half — not an amend, a Task never records that anything happened
    expect(pair.kind).toBe('fact-pair')
    expect(retire.kind).toBe('entity-retire')
    expect(retire.records[0].op).toBe('retire')
    expect(retire.records[0].type).toBe('Task')
    expect(retire.records[0].internal_uuid).toBe(item.uid)
    expect(retire.records[0].payload).toEqual({})
    // the retire's client_created_at stamp is what keeps the batch
    // fact-first through the flush's topo tie-break (the unstamped facts
    // sort on the '' key, ahead of any stamp; the prepended create now also
    // carries a stamp — the item's own — so it precedes the stamped retire
    // on the wire too)
    expect(typeof retire.records[0].client_created_at).toBe('string')
    const event = pair.records[0]
    expect(event.type).toBe('Event')
    expect(event.internal_uuid).toBe(`${item.uid}::2026-12-15`)
    const eventPayload = event.payload as Record<string, unknown>
    expect(eventPayload['metadata']).toEqual({
      source: 'tada',
      day: '2026-12-15',
      status: 'completed',
      resolved_at: naiveToUtcIso('2026-12-15T10:00', 'Asia/Singapore'),
    })
    expect(typeof eventPayload['canonical_at']).toBe('string')
    // notes ride the Note half with the contained_by relation
    expect(pair.records.length).toBe(2)
    const note = pair.records[1]
    expect(note.type).toBe('Note')
    expect((note.payload as Record<string, unknown>)['data']).toEqual({ description: 'shaped notes' })
    expect((note.payload as Record<string, unknown>)['relations']).toEqual([
      { relation_type: 'contained_by', target: `${item.uid}::2026-12-15` },
    ])
  })

  it('done on an already-done item: drains nothing (the first done owns the retirement)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem()
    await freshReplica({ items: [item] })
    const effects = await translateMutation(
      'done',
      { ref: item.uid },
      [],
      { type: 'done', item, snapshotDate: '2026-12-15', alreadyDone: true, materialized: false },
    )
    expect(effects.length).toBe(0) // no retire replay, no duplicate fact
  })

  it('add with rrule: a Recurrence create; the minted uid is the create identity', async () => {
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    const { result } = await queueMutation({ op: 'add', args: { title: 'water ferns', rrule: 'FREQ=DAILY;INTERVAL=2' } })
    const template = (result as { item: { uid: string }; isTemplate?: boolean }).item
    const pending = await sessionLane().outbox.pending()
    expect(pending.length).toBe(1)
    expect(pending[0].records[0].type).toBe('Recurrence')
    expect((pending[0].records[0].payload as Record<string, unknown>)['rrule']).toBe('FREQ=DAILY;INTERVAL=2')
    expect(pending[0].records[0].internal_uuid).toBe(template.uid)
  })

  it('cancel on a plain item: cancelled fact pair FIRST + RETIRE LAST (a Task never carries cancelled)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem()
    await freshReplica({ items: [item] })
    pinClock('2026-12-15T10:00')
    await localStore.memory.appendSnapshotEntries('2026-12-15', [
      { uid: item.uid, kind: 'task', title: item.title, outcome: 'cancelled', at: '2026-12-15T10:00', tags: [] },
    ], 'Asia/Singapore')
    // mirror the dispatcher: cancel wrote the cancelled item + the snapshot entry
    const cancelledItem = { ...item, status: 'cancelled' as const, updatedAt: '2026-12-15T10:00' }
    await localStore.memory.putItem(cancelledItem)
    const effects = await translateMutation(
      'cancel',
      { ref: item.uid },
      [],
      { type: 'item', item: cancelledItem, snapshotDate: '2026-12-15' },
    )
    // the unflushed-window fixture → the tada#10 prepend legitimately fires
    // ahead of the conversion records (create first, then pair, then retire)
    expect(effects.map((e) => e.kind)).toEqual(['entity-create', 'fact-pair', 'entity-retire'])
    expect(effects[0].records[0].op).toBe('create')
    expect(effects[0].records[0].internal_uuid).toBe(item.uid)
    // conversion, not a status amend — the Task schema enum admits only
    // confirmed|tentative ("no completed/cancelled here: those are
    // conversions"); the fact pair leads the retire, the retire is last
    expect(effects[1].kind).toBe('fact-pair')
    expect(effects[2].kind).toBe('entity-retire')
    expect(effects[2].records[0].op).toBe('retire')
    expect(effects[2].records[0].internal_uuid).toBe(item.uid)
    expect((effects[1].records[0].payload as Record<string, unknown>)['metadata']).toMatchObject({
      source: 'tada',
      day: '2026-12-15',
      status: 'cancelled',
    })
  })

  it('cancel on a series TEMPLATE: the Recurrence amend stamps source_status: ended (no retire)', async () => {
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    const { result } = await queueMutation({ op: 'add', args: { title: 'water ferns', rrule: 'FREQ=DAILY;INTERVAL=2' } })
    const template = (result as { item: { uid: string } }).item
    // mirror the dispatcher: the series end cancelled the template
    const cancelledTemplate = { ...template, status: 'cancelled' as const, updatedAt: '2026-12-15T10:00' }
    await localStore.memory.putTemplate(cancelledTemplate)
    const effects = await translateMutation(
      'cancel',
      { ref: template.uid },
      [],
      { type: 'item', item: cancelledTemplate },
    )
    expect(effects.length).toBe(1)
    expect(effects[0].kind).toBe('entity-edit') // STAMPING, not conversion
    expect(effects[0].records[0].type).toBe('Recurrence')
    expect(effects[0].records[0].op).toBe('amend')
    const set = effects[0].records[0].payload as Record<string, unknown>
    expect(set['source_status']).toBe('ended')
    // a live template never carries the stamp: an open template's amend omits it
    const openTemplate = { ...template }
    await localStore.memory.putTemplate(openTemplate)
    const liveEffects = await translateMutation('edit', { ref: template.uid, title: 'renamed' }, [], {
      type: 'item',
      item: openTemplate,
    })
    const liveSet = liveEffects[0].records[0].payload as Record<string, unknown>
    expect(liveSet['source_status']).toBeUndefined()
    expect(JSON.stringify(liveSet)).not.toContain('source_status')
  })

  it('done: the Event metadata carries the chain links from the completed item (follows_from / recurrence_of, absent when the item has none)', async () => {
    setWriteLaneForTests(true)
    // a series occurrence that is also a follow-on: recurrence_of = the
    // template uid (the same value the entity payload's recurrence_of
    // field carries), follows_from = the chain predecessor — event.yaml
    // :374–375 "carried into memory at conversion", the importer's
    // metadata key style (translate.py)
    const item = makeItem({ recurrenceOf: 'series-uid-1', followedFrom: 'predecessor-uid-1' })
    await freshReplica({ items: [item] })
    pinClock('2026-12-15T10:00')
    const result = { type: 'done', item, snapshotDate: '2026-12-15', alreadyDone: false, materialized: true }
    await localStore.memory.appendSnapshotEntries('2026-12-15', [
      { uid: item.uid, kind: 'task', title: item.title, outcome: 'done', at: '2026-12-15T10:00', tags: [], notes: 'why done' },
    ], 'Asia/Singapore')
    const effects = await translateMutation('done', { ref: item.uid }, [], result)
    expect(effects.length).toBe(2)
    const [pair] = effects
    expect((pair.records[0].payload as Record<string, unknown>)['metadata']).toMatchObject({
      source: 'tada',
      day: '2026-12-15',
      status: 'completed',
      follows_from: 'predecessor-uid-1',
      recurrence_of: 'series-uid-1',
    })
    // the Note half does not carry the links (they are the Event's memory)
    expect(pair.records[1]).toBeDefined()
    expect((pair.records[1].payload as Record<string, unknown>)['metadata']).not.toHaveProperty('follows_from')
    expect((pair.records[1].payload as Record<string, unknown>)['metadata']).not.toHaveProperty('recurrence_of')
  })

  it('the done batch drains fact-first on the WIRE: [Event, Note, create, retire] per done', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    const item = makeItem({ notes: 'wired notes' })
    await freshReplica({ items: [item] })
    pinClock('2026-12-15T10:00')
    // the real lane: the dispatcher applies the done, the translation
    // enqueues pair-then-retire, the flush topo-orders the batch
    await queueMutation({ op: 'done', args: { ref: item.uid } })
    await flushSessionLane()
    expect(wire.drainBodies.length).toBe(1)
    const records = wire.drainBodies[0]['records'] as Array<{
      type: string
      op: string
      internal_uuid: string
      client_created_at?: string
    }>
    // the conversion ordering contract ON THE WIRE: the Event fact leads,
    // its Note rides second, the retire is LAST. The flush's tie-break
    // would sort the bare-uid retire first on the internal-uuid key —
    // the retire's client_created_at stamp (the facts stay unstamped, ''
    // keys) is what keeps the facts ahead of it. tada#10: this fixture is
    // the unflushed window, so the prepend legitimately fires — the create
    // joins the batch carrying the item's own (earlier) stamp, and the
    // actual wire order reads facts → create → retire (create precedes
    // retire; the #10 heal).
    expect(records.map((r) => `${r.type}:${r.op}`)).toEqual([
      'Event:create',
      'Note:create',
      'Task:create',
      'Task:retire',
    ])
    expect(records[0]!.internal_uuid).toBe(`${item.uid}::2026-12-15`)
    expect(records[2]!.op).toBe('create')
    expect(records[2]!.internal_uuid).toBe(item.uid)
    expect(typeof records[2]!.client_created_at).toBe('string')
    expect(records[3]!.internal_uuid).toBe(item.uid)
    expect(typeof records[3]!.client_created_at).toBe('string')
    expect(records[0]!.client_created_at).toBeUndefined()
  })

  it('amend addressing: refs-preferred, core_-fallback, pending-internal for offline creates', async () => {
    setWriteLaneForTests(true)
    // a hydrated record WITH the drain mapping → refs-preferred
    const drainedRow: ReplicaRecord = {
      uuid: 'core_drained1',
      kind: 'entity',
      type: 'Task',
      data: { source_id: makeItem().uid, title: 'x' },
      metadata: null,
      created_at: null,
      updated_at: null,
      client_ref: makeItem().uid,
    }
    // (the storage adapter is shared between replica and outbox — seed through the lane's storage;
    //  freshReplica resets only the TADA replica db, the session db persists across it)
    const { outbox } = sessionLane()
    const storage = (outbox as unknown as { storage: import('@memogarden/appkit').SessionStorageAdapter }).storage
    // a hydrated record WITHOUT a ref (importer-era) → core_-fallback
    const importerRow: ReplicaRecord = {
      uuid: 'core_importer1',
      kind: 'entity',
      type: 'Task',
      data: { source_id: '11111111-1111-4e6f-8000-00000000abc2', title: 'y' },
      metadata: null,
      created_at: null,
      updated_at: null,
    }
    await storage.putReplicaRecord(drainedRow)
    await storage.putReplicaRecord(importerRow)
    const seeded = makeItem()
    await freshReplica({ items: [seeded, makeItem({ uid: '11111111-1111-4e6f-8000-00000000abc2', title: 'y' }), makeItem({ uid: 'abcd1234-4d5a-4e6f-8000-00000000abcd', title: 'pending' })] })
    const effects = await translateMutation('focus', { ref: seeded.uid, on: true }, [], {
      type: 'item',
      item: { ...seeded, focus: true },
    })
    expect(effects[0].kind).toBe('entity-edit')
    expect(effects[0].records[0].internal_uuid).toBe(seeded.uid) // the original internal uuid (refs-replay)
    const effects2 = await translateMutation('focus', { ref: '11111111-1111-4e6f-8000-00000000abc2', on: true }, [], {
      type: 'item',
      item: makeItem({ uid: '11111111-1111-4e6f-8000-00000000abc2', focus: true }),
    })
    expect(effects2[0].records[0].internal_uuid).toBe('core_importer1') // the global uuid (C2 contract)
    // an unknown record (offline create still pending) → the pending internal uuid
    const minted = 'abcd1234-4d5a-4e6f-8000-00000000abcd'
    const effects3 = await translateMutation('focus', { ref: minted, on: true }, [], {
      type: 'item',
      item: makeItem({ uid: minted, focus: true }),
    })
    expect(effects3[0].records[0].internal_uuid).toBe(minted)
  })

  it('retire addressing rides the same ladder: refs-replay, core_-global for importer-era, pending internal', async () => {
    setWriteLaneForTests(true)
    const drainedUid = '22222222-2222-4e6f-8000-00000000aaa1'
    const importerUid = '11111111-1111-4e6f-8000-00000000abc2'
    const drainedRow: ReplicaRecord = {
      uuid: 'core_drained9',
      kind: 'entity',
      type: 'Task',
      data: { source_id: drainedUid, title: 'x' },
      metadata: null,
      created_at: null,
      updated_at: null,
      client_ref: drainedUid,
    }
    const importerRow: ReplicaRecord = {
      uuid: 'core_importer9',
      kind: 'entity',
      type: 'Task',
      data: { source_id: importerUid, title: 'y' },
      metadata: null,
      created_at: null,
      updated_at: null,
    }
    const { outbox } = sessionLane()
    const storage = (outbox as unknown as { storage: import('@memogarden/appkit').SessionStorageAdapter }).storage
    await storage.putReplicaRecord(drainedRow)
    await storage.putReplicaRecord(importerRow)
    await freshReplica({ items: [makeItem({ uid: drainedUid }), makeItem({ uid: importerUid, title: 'y' })] })
    pinClock('2026-12-15T10:00')
    // a done on the drained record → refs-replay address
    const doneEffects = await translateMutation(
      'done',
      { ref: drainedUid },
      [],
      { type: 'done', item: makeItem({ uid: drainedUid }), snapshotDate: '2026-12-15', alreadyDone: false, materialized: false },
    )
    expect(doneEffects[0].kind).toBe('entity-retire')
    expect(doneEffects[0].records[0].internal_uuid).toBe(drainedUid)
    expect(doneEffects[0].records[0].payload).toEqual({})
    // a done on the importer-era record (no refs) → the core_ global address
    const importerEffects = await translateMutation(
      'done',
      { ref: importerUid },
      [],
      { type: 'done', item: makeItem({ uid: importerUid }), snapshotDate: '2026-12-15', alreadyDone: false, materialized: false },
    )
    expect(importerEffects[0].records[0].internal_uuid).toBe('core_importer9')
    // an offline-created row (create still pending) → the pending internal uuid,
    // whose create the same flush topo-orders first (retire-after-create is
    // order-independent server-side; both land in one batch)
    const pendingUid = 'abcd1234-4d5a-4e6f-8000-00000000abcd'
    const pendingEffects = await translateMutation(
      'done',
      { ref: pendingUid },
      [],
      { type: 'done', item: makeItem({ uid: pendingUid }), snapshotDate: '2026-12-15', alreadyDone: false, materialized: false },
    )
    expect(pendingEffects[0].records[0].internal_uuid).toBe(pendingUid)
  })
})

// ============================================================================
// tada#10 — the done-window prepend: a done/cancel conversion must never
// emit a retire whose target would drain unmapped. The composer's
// unflushed window can leave a locally-created item with NO create in the
// journal (the 12-30 incident: the create surfaced ~28s AFTER the done's
// [pair, retire] batch — the retire, addressed by the bare uid, missed
// find_by_ref and terminal-rejected unmapped → conversion half-applied,
// re-done threw effect_already_settled). The conversion PREPENDS the
// entity create — exactly the minted branch's builder, WITHOUT the note
// half (the fact pair owns the note at done time, contract §7) — when the
// target has NO drained replica row AND the journal holds NO create for
// the uid in ANY state (pending → same-batch topo resolves; applied → the
// server mapping exists, find_by_ref answers on the wire; rejected/
// discarded → the settled dead letter is the truth of record — prepending
// would retry or resurrect it).
// ============================================================================

describe('tada#10 — the done-window prepend', () => {
  /** The #10 wire shape: quick-create + done inside one unflushed window —
   *  the item exists in the TADA replica only (never drained: no session
   *  replica row, no refs) with an empty journal. Mirrors the dispatcher:
   *  done writes the snapshot entry the pair is built from. */
  async function seedUnflushedWindow(over: Partial<Item> = {}): Promise<Item> {
    setWriteLaneForTests(true)
    const item = makeItem(over)
    await freshReplica({ items: [item] })
    pinClock('2026-12-15T10:00')
    await localStore.memory.appendSnapshotEntries('2026-12-15', [
      {
        uid: item.uid,
        kind: 'task',
        title: item.title,
        outcome: 'done',
        at: '2026-12-15T10:00',
        tags: [],
        ...(item.notes ? { notes: item.notes } : {}),
      },
    ], 'Asia/Singapore')
    return item
  }

  /** Seed one entity-create effect for `uid` straight into the journal, then
   *  delete its optimistic replica row — isolating the JOURNAL branch of the
   *  prepend detection from the replica-row branch (the #10 ghost window:
   *  journal says create, replica says never-drained). */
  async function seedJournalCreate(uid: string): Promise<void> {
    const item = (await localStore.memory.getItem(uid))!
    await sessionLane().outbox.enqueue(
      buildCreateEffect('tada', { internalUuid: uid, type: 'Task', data: taskPayload(item) }),
    )
    const { outbox } = sessionLane()
    const storage = (outbox as unknown as { storage: import('@memogarden/appkit').SessionStorageAdapter }).storage
    await storage.deleteReplicaRecord(uid)
  }

  /** Force a journal entry's state post-enqueue (applied/rejected/discarded
   *  shapes for the matrix). */
  async function forceEntryState(uid: string, state: 'applied' | 'rejected' | 'discarded'): Promise<void> {
    const { outbox } = sessionLane()
    const storage = (outbox as unknown as { storage: import('@memogarden/appkit').SessionStorageAdapter }).storage
    const entry = await storage.getOutboxEntry(`entity-create:${uid}`)
    expect(entry).not.toBeNull()
    await storage.putOutboxEntry({
      ...entry!,
      state,
      settled_at: new Date().toISOString(),
      ...(state === 'rejected' ? { last_error: 'schema validation: forced' } : {}),
    })
  }

  it('done inside the unflushed window: no replica row + journal-less create → the conversion PREPENDS the create ([create, pair, retire])', async () => {
    const item = await seedUnflushedWindow({ notes: 'captured prose' })
    const effects = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    // the #10 wire shape healed: create FIRST (the retire's target resolves
    // in the same batch), the pair leading the retire (conversion ordering
    // contract), and NO note effect on the create — the pair owns the note
    // half (contract §7)
    expect(effects.map((e) => e.kind)).toEqual(['entity-create', 'fact-pair', 'entity-retire'])
    const create = effects[0]!
    expect(create.records.length).toBe(1)
    expect(create.records[0]!.op).toBe('create')
    expect(create.records[0]!.type).toBe('Task')
    expect(create.records[0]!.internal_uuid).toBe(item.uid)
    // the create carries the item's own client timestamps (the retire's
    // conversion-moment stamp sorts last — create precedes retire on the wire)
    expect(typeof create.records[0]!.client_created_at).toBe('string')
    expect(typeof create.records[0]!.client_updated_at).toBe('string')
    expect((create.records[0]!.payload as Record<string, unknown>)['source_id']).toBe(item.uid)
    // BARE: the note half rides the pair only — no fact-op mint
    expect(effects.some((e) => e.kind === 'fact-op')).toBe(false)
    const pair = effects[1]!
    expect(pair.records.map((r) => r.type)).toEqual(['Event', 'Note'])
    expect(((pair.records[1]!.payload as Record<string, unknown>)['data'] as Record<string, unknown>)['description']).toBe(
      'captured prose',
    )
    const retire = effects[2]!
    expect(retire.records[0]!.op).toBe('retire')
    // the retire is addressed by the clientRef uid — the identity the
    // prepended create carries, so the same-batch topo resolves it
    expect(retire.records[0]!.internal_uuid).toBe(item.uid)
    expect(retire.records[0]!.payload).toEqual({})
  })

  it('journal holds a PENDING create → no prepend ([pair, retire]; the same-batch topo resolves the retire)', async () => {
    const item = await seedUnflushedWindow()
    await seedJournalCreate(item.uid)
    const effects = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    expect(effects.map((e) => e.kind)).toEqual(['fact-pair', 'entity-retire'])
    expect(effects[1]!.records[0]!.internal_uuid).toBe(item.uid)
  })

  it('journal holds an APPLIED create → no prepend (the server mapping exists; find_by_ref answers the retire)', async () => {
    const item = await seedUnflushedWindow()
    await seedJournalCreate(item.uid)
    await forceEntryState(item.uid, 'applied')
    const effects = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    expect(effects.map((e) => e.kind)).toEqual(['fact-pair', 'entity-retire'])
  })

  it('journal holds a REJECTED then DISCARDED create → no prepend (the dead letter is the truth of record)', async () => {
    const item = await seedUnflushedWindow()
    await seedJournalCreate(item.uid)
    await forceEntryState(item.uid, 'rejected')
    const rejected = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    expect(rejected.map((e) => e.kind)).toEqual(['fact-pair', 'entity-retire'])
    await forceEntryState(item.uid, 'discarded')
    const discarded = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    expect(discarded.map((e) => e.kind)).toEqual(['fact-pair', 'entity-retire'])
  })

  it('cancel inside the unflushed window: no replica row + journal-less create → the conversion PREPENDS the create', async () => {
    const item = await seedUnflushedWindow({ notes: 'why not' })
    // mirror the dispatcher: cancel wrote the cancelled item + the entry
    await localStore.memory.putItem({ ...item, status: 'cancelled' as const, updatedAt: '2026-12-15T10:00' })
    const effects = await translateMutation(
      'cancel',
      { ref: item.uid },
      [],
      { type: 'item', item: { ...item, status: 'cancelled' as const }, snapshotDate: '2026-12-15' },
    )
    expect(effects.map((e) => e.kind)).toEqual(['entity-create', 'fact-pair', 'entity-retire'])
    expect(effects[0]!.records[0]!.internal_uuid).toBe(item.uid)
    expect(effects[0]!.records[0]!.op).toBe('create')
    // the pair leads the retire, both conversion records addressed by the uid
    expect(effects[1]!.kind).toBe('fact-pair')
    expect(effects[2]!.records[0]!.internal_uuid).toBe(item.uid)
    // no note effect on the create (the pair owns the note half)
    expect(effects.some((e) => e.kind === 'fact-op')).toBe(false)
  })

  it('cancel with a PENDING journal create → no prepend', async () => {
    const item = await seedUnflushedWindow()
    await localStore.memory.putItem({ ...item, status: 'cancelled' as const, updatedAt: '2026-12-15T10:00' })
    await seedJournalCreate(item.uid)
    const effects = await translateMutation(
      'cancel',
      { ref: item.uid },
      [],
      { type: 'item', item: { ...item, status: 'cancelled' as const }, snapshotDate: '2026-12-15' },
    )
    expect(effects.map((e) => e.kind)).toEqual(['fact-pair', 'entity-retire'])
  })

  it('enqueue-side failures surface client-side: console.error names op + minted uids, the rejection still propagates', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    wire.queryAnswers.push({ ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    const failure = new Error('idb write failed')
    const enqueueSpy = vi.spyOn(OutboxClient.prototype, 'enqueue').mockRejectedValue(failure)
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    // the mutation still throws (behavior preserved — the hooks' onError
    // toast lane stays wired); the console now names the op + minted uids
    await expect(queueMutation({ op: 'add', args: { title: 'doomed capture' } })).rejects.toThrow('idb write failed')
    expect(consoleSpy).toHaveBeenCalledTimes(1)
    // the minted uid rides the effect the failing enqueue was handed
    const mintedUid = (enqueueSpy.mock.calls[0]?.[0] as { records: Array<{ internal_uuid: string }> }).records[0]!
      .internal_uuid
    expect(typeof mintedUid).toBe('string')
    const named = consoleSpy.mock.calls[0]!.map((a) => String(a)).join(' ')
    expect(named).toContain('op=add')
    expect(named).toContain(mintedUid)
    enqueueSpy.mockRestore()
    consoleSpy.mockRestore()
    // nothing was durably enqueued behind the failure (the journal stays clean)
    expect((await sessionLane().outbox.pending()).length).toBe(0)
  })
})

// ============================================================================
// The live-note carrier (tada#7): the note-head read idioms, the
// mint/supersede decider on the create/edit paths, the live-head conversion
// (Event half only + retarget), and the wire-order pins (contract §4d/§7).
// ============================================================================

describe('the live-note carrier — translation (tada#7)', () => {
  const NUID = 'abcd1234-4d5a-4e6f-8000-000000000001' // makeItem()'s default uid

  /** One drained note-head row in the session replica (edge-idiom shaped by
   *  default; `over` reshapes it). */
  async function seedNoteHead(over: Partial<ReplicaRecord> = {}): Promise<void> {
    const { outbox } = sessionLane()
    const storage = (outbox as unknown as { storage: import('@memogarden/appkit').SessionStorageAdapter }).storage
    await storage.putReplicaRecord({
      uuid: 'soil_livehead1',
      kind: 'fact',
      type: 'Note',
      data: { description: 'old text' },
      metadata: { source: 'tada', task_source_id: NUID, note_version: 1 },
      relations: [{ relation_type: 'contained_by', target: `core_${NUID}` }],
      created_at: null,
      updated_at: null,
      ...over,
    })
  }

  it('edit with no head + notes: mints v1 — entity-ref target (pending internal uid), target_type entity', async () => {
    setWriteLaneForTests(true)
    const item = makeItem({ notes: 'brand new' })
    await freshReplica({ items: [item] })
    const effects = await translateMutation('edit', { ref: item.uid, notes: 'brand new' }, [], {
      type: 'item',
      item,
    })
    expect(effects.length).toBe(2) // the full-mirror amend + the mint
    expect(effects[1]!.kind).toBe('fact-op')
    expect(effects[1]!.records[0]).toMatchObject({
      internal_uuid: `${item.uid}::note`,
      type: 'Note',
      op: 'create',
    })
    const payload = effects[1]!.records[0]!.payload as Record<string, unknown>
    expect(payload['metadata']).toEqual({ source: 'tada', task_source_id: item.uid, note_version: 1 })
    expect(payload['relations']).toEqual([
      { relation_type: 'contained_by', target: item.uid, target_type: 'entity' },
    ])
    expect(payload).not.toHaveProperty('supersedes')
  })

  it('edit when the head text equals the trimmed notes: NO note effect', async () => {
    setWriteLaneForTests(true)
    const item = makeItem({ notes: 'old text' })
    await freshReplica({ items: [item] })
    await seedNoteHead()
    const effects = await translateMutation('edit', { ref: item.uid, notes: 'old text' }, [], {
      type: 'item',
      item,
    })
    expect(effects.length).toBe(1) // the amend only
    expect(effects[0]!.kind).toBe('entity-edit')
  })

  it('edit when the head differs: supersede + mint v2 carrying supersedes = the head uuid', async () => {
    setWriteLaneForTests(true)
    const item = makeItem({ notes: 'new text' })
    await freshReplica({ items: [item] })
    await seedNoteHead()
    const effects = await translateMutation('edit', { ref: item.uid, notes: 'new text' }, [], {
      type: 'item',
      item,
    })
    expect(effects.length).toBe(2)
    const record = effects[1]!.records[0]!
    expect(record.internal_uuid).toBe(`${item.uid}::note::v2`)
    const payload = record.payload as Record<string, unknown>
    expect(payload['supersedes']).toBe('soil_livehead1') // the head's replica uuid (drained)
    expect(payload['metadata']).toMatchObject({ task_source_id: item.uid, note_version: 2 })
    expect(payload['data']).toEqual({ description: 'new text' })
  })

  it('edit with notes cleared: the Relation/remove edge op + the registry entry (amended P2 — NO empty successor)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem() // no notes locally
    await freshReplica({ items: [item] })
    await seedNoteHead()
    const effects = await translateMutation('edit', { ref: item.uid, title: 'renamed' }, [], {
      type: 'item',
      item,
    })
    expect(effects.length).toBe(2) // the full-mirror amend + the remove
    const record = effects[1]!.records[0]!
    expect(record.internal_uuid).toBe(`${item.uid}::note::v1::remove`)
    expect(record.type).toBe('Relation')
    expect(record.op).toBe('remove')
    expect(record.payload).toEqual({
      relation_type: 'contained_by',
      source: 'soil_livehead1', // the head's replica uuid (drained) — the read-through-remap ref
      from_target: item.uid, // the entity ref, pending → the internal uid
    })
    // NO Note fact anywhere in the effect set — no empty successor mint
    expect(effects.some((e) => e.records.some((r) => r.type === 'Note'))).toBe(false)

    // enqueueing the translation persists the registry entry AFTER the
    // journal write (enqueueEffects pops the pending stash)
    await enqueueEffects(effects)
    expect(await sessionLane().storage.getNoteClears()).toEqual([
      { uid: item.uid, version: 1, headRef: 'soil_livehead1' },
    ])

    // the head now reads as cleared — a repeat clear-put decides NOTHING
    // (the registry disqualifies the head; no re-clear spam)
    const again = await translateMutation('edit', { ref: item.uid, title: 'renamed again' }, [], {
      type: 'item',
      item,
    })
    expect(again.length).toBe(1) // the amend only
  })

  it('re-add after a clear: version = cleared + 1 with supersedes = the cleared headRef (the deterministic-uuid guard)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem() // no notes locally — the clear first
    await freshReplica({ items: [item] })
    await seedNoteHead()
    const clearEffects = await translateMutation('edit', { ref: item.uid, title: 'renamed' }, [], {
      type: 'item',
      item,
    })
    await enqueueEffects(clearEffects)
    // the dispatcher would have applied the re-added notes to the store row
    // before the next translate — mirror that (the decider reads the row)
    const readded = { ...item, notes: 'back again', updatedAt: '2026-12-15T10:01' }
    await localStore.memory.putItem(readded)
    // the re-add: a blind v1 mint would collide with `${uid}::note` server-side forever
    const readd = await translateMutation('edit', { ref: item.uid, notes: 'back again' }, [], {
      type: 'item',
      item: readded,
    })
    expect(readd.length).toBe(2)
    const record = readd[1]!.records[0]!
    expect(record.internal_uuid).toBe(`${item.uid}::note::v2`)
    const payload = record.payload as Record<string, unknown>
    expect(payload['supersedes']).toBe('soil_livehead1') // the cleared entry's headRef
    expect(payload['metadata']).toMatchObject({ task_source_id: item.uid, note_version: 2 })
    expect(payload['data']).toEqual({ description: 'back again' })
  })

  it('re-add with an EMPTY cleared-list after a server-side clear: the walked row (relations: [], v2) floors the version — v3, supersedes = that row (pre-merge fix 2027-01-01)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem({ notes: 'back again' })
    await freshReplica({ items: [item] })
    // the server removed v2's edge (walked: the row echoes relations: [])
    // and NO registry entry stands — the cleared-list was wiped with the
    // site data. As built the rule minted v1 → `<uid>::note`, colliding
    // with the live, unlinked v1 (a silent mis-save).
    await seedNoteHead({
      uuid: 'soil_cleared_v2',
      relations: [],
      metadata: { source: 'tada', task_source_id: NUID, note_version: 2 },
    })
    expect(await sessionLane().storage.getNoteClears()).toEqual([])
    const effects = await translateMutation('edit', { ref: item.uid, notes: 'back again' }, [], {
      type: 'item',
      item,
    })
    expect(effects.length).toBe(2) // the amend + the mint (no remove: the decider sees no head)
    const record = effects[1]!.records[0]!
    expect(record.internal_uuid).toBe(`${item.uid}::note::v3`) // one past the LATEST row, never a colliding v1
    const payload = record.payload as Record<string, unknown>
    expect(payload['supersedes']).toBe('soil_cleared_v2') // no entry → the latest row's uuid (the ref idiom)
    expect(payload['metadata']).toMatchObject({ task_source_id: item.uid, note_version: 3 })
    expect(payload['data']).toEqual({ description: 'back again' })
  })

  it('create with notes: entity create + v1 mint naming the pending internal uid', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    wire.queryAnswers.push({ ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    const { result } = await queueMutation({ op: 'add', args: { title: 'capture', notes: 'with prose' } })
    const item = (result as { item: { uid: string } }).item
    const pending = await sessionLane().outbox.pending()
    expect(pending.map((e) => e.kind)).toEqual(['entity-create', 'fact-op'])
    const record = pending[1]!.records[0]!
    expect(record.internal_uuid).toBe(`${item.uid}::note`)
    // no replica row yet → the parent is the pending internal uid (the same
    // flush topo-orders the create first)
    expect((record.payload as Record<string, unknown>)['relations']).toEqual([
      { relation_type: 'contained_by', target: item.uid, target_type: 'entity' },
    ])
  })

  it('done with a non-blank live head: Event half ONLY + retarget + retire (contract §7)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem()
    await freshReplica({ items: [item] })
    await seedNoteHead({ data: { description: 'the live head' } })
    pinClock('2026-12-15T10:00')
    await localStore.memory.appendSnapshotEntries('2026-12-15', [
      { uid: item.uid, kind: 'task', title: item.title, outcome: 'done', at: '2026-12-15T10:00', tags: [], notes: 'snapshot notes' },
    ], 'Asia/Singapore')
    const effects = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    // the unflushed-window fixture → the tada#10 prepend legitimately fires
    // ahead of the conversion records; the retarget rides as a fact-op
    // (buildRetargetEffect — a fact-lane record)
    expect(effects.map((e) => e.kind)).toEqual(['entity-create', 'fact-pair', 'fact-op', 'entity-retire'])
    expect(effects[1]!.records.length).toBe(1) // the Note half is SHED — the head holds the prose
    const retarget = effects[2]!.records[0]!
    expect(retarget.type).toBe('Relation')
    expect(retarget.op).toBe('retarget')
    expect(retarget.internal_uuid).toBe(`${item.uid}::2026-12-15::note::retarget`)
    expect(retarget.payload).toEqual({
      relation_type: 'contained_by',
      source: 'soil_livehead1', // the head's ref
      from_target: item.uid, // no replica row → the pending internal uid
      to_target: `${item.uid}::2026-12-15`, // the Event's internal uuid (same batch)
    })
  })

  it('done with a blank head: today’s pair — Note half iff local notes non-blank, no retarget (P2)', async () => {
    setWriteLaneForTests(true)
    const item = makeItem()
    await freshReplica({ items: [item] })
    await seedNoteHead({
      data: { description: '' },
      metadata: { source: 'tada', task_source_id: NUID, note_version: 2 },
    })
    pinClock('2026-12-15T10:00')
    await localStore.memory.appendSnapshotEntries('2026-12-15', [
      { uid: item.uid, kind: 'task', title: item.title, outcome: 'done', at: '2026-12-15T10:00', tags: [], notes: 'snapshot notes' },
    ], 'Asia/Singapore')
    const effects = await translateMutation('done', { ref: item.uid }, [], {
      type: 'done',
      item,
      snapshotDate: '2026-12-15',
      alreadyDone: false,
      materialized: false,
    })
    // the unflushed-window fixture → the tada#10 prepend legitimately fires;
    // P2 keeps the pair's Note half (blank head → today's pair carries the
    // local notes)
    expect(effects.map((e) => e.kind)).toEqual(['entity-create', 'fact-pair', 'entity-retire'])
    expect(effects[1]!.records.length).toBe(2) // Event + Note, byte-identical behavior
    expect((effects[1]!.records[1]!.payload as Record<string, unknown>)['data']).toEqual({
      description: 'snapshot notes',
    })
    expect(effects.some((e) => e.records.some((r) => r.type === 'Relation'))).toBe(false)
  })

  it('the conversion batch on the WIRE: the pending note mint precedes its retarget; the retire stays LAST (contract §4d)', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    const item = makeItem()
    await freshReplica({ items: [item] })
    pinClock('2026-12-15T10:00')
    // offline: edit the notes (mints the live-note head), then done, then
    // reconnect — ONE flush carries the whole conversion batch (online
    // mutations would auto-flush the edit ahead of the done)
    setOnLine(false)
    await queueMutation({ op: 'edit', args: { ref: item.uid, notes: 'edited offline' } })
    await queueMutation({ op: 'done', args: { ref: item.uid } })
    setOnLine(true)
    await flushSessionLane()
    expect(wire.drainBodies.length).toBe(1)
    const records = wire.drainBodies[0]['records'] as Array<{
      type: string
      op: string
      internal_uuid: string
      payload?: Record<string, unknown>
    }>
    // the effects-array order holds in the journal (the note mint's entry
    // precedes the pair's; the tada#10 prepended create sits between the
    // mint and the pair — the done's effects array leads with it), and the
    // wire topo-orders the unstamped facts first (Event → note → retarget
    // by the dependency edges), then the stamped records by their
    // client_created_at: the create's item stamp precedes the retire's
    // conversion-moment stamp — the retire stays LAST
    const journal = await sessionLane().outbox.entries()
    expect(journal.map((e) => e.records[0]!.internal_uuid)).toEqual([
      item.uid, // the amend
      `${item.uid}::note`, // the pending note mint
      item.uid, // the tada#10 prepended create (the unflushed window)
      `${item.uid}::2026-12-15`, // the Event
      `${item.uid}::2026-12-15::note::retarget`,
      item.uid, // the retire
    ])
    expect(records.map((r) => `${r.type}:${r.op}`)).toEqual([
      'Task:amend',
      'Event:create',
      'Note:create',
      'Relation:retarget',
      'Task:create',
      'Task:retire',
    ])
    const retarget = records[3]!
    expect((retarget.payload as Record<string, unknown>)['source']).toBe(`${item.uid}::note`)
    expect((retarget.payload as Record<string, unknown>)['to_target']).toBe(`${item.uid}::2026-12-15`)
    // the pair shed its Note half (the head's fact holds the prose)
    expect(records.filter((r) => r.type === 'Note').length).toBe(1)
  })
})

// ============================================================================
// Replay, offline queue, auth death
// ============================================================================

describe('flushSessionLane — replay, offline, auth pause', () => {
  it('offline: writes queue, nothing fires; reconnect replays and refreshes', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    wire.queryAnswers.push({ ok: true, result: { results: [taskRow('cccc1111-1111-4e6f-8000-000000000001')], total: 1, start_index: 0, count: 1 } })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    setOnLine(false)
    await queueMutation({ op: 'add', args: { title: 'queued offline' } })
    await triggerFlush()
    expect(localStore.snapshotState().syncStatus).toBe('offline')
    expect(wire.drainBodies.length).toBe(0) // nothing fired
    expect((await sessionLane().outbox.pending()).length).toBe(1)
    // reconnect: the comeback replay
    setOnLine(true)
    await triggerFlush()
    expect(wire.drainBodies.length).toBe(1)
    expect((await sessionLane().outbox.pending()).length).toBe(0)
    expect(localStore.snapshotState().syncStatus).toBe('idle')
  })

  it('transport death + dead session: the outbox pauses (auth-expired), entries stay', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } }, failDrain: true })
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    // the session probe is dead too: /auth/session answers 401
    const baseFetch = fetchMock.getMockImplementation()!
    const fetchWithSession = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/auth/session') return jsonResponse(401, { error: { code: 'missing_auth' } })
      return baseFetch(input, init)
    })
    vi.stubGlobal('fetch', fetchWithSession)
    await queueMutation({ op: 'add', args: { title: 'paused mid-flight' } })
    // queueMutation already triggerFlush()ed into the dead wire — wait it out
    await vi.waitFor(() => expect(localStore.snapshotState().syncStatus).toBe('auth-expired'))
    expect((await sessionLane().outbox.pending()).length).toBe(1) // kept, replayable
    // the attempt went out (the transport died mid-flight) — the entry is
    // still queued, not settled: the replay on a live session is its convergence
    expect(wire.drainBodies.length).toBe(1)
  })

  it('rejected effects surface once as dead letters (dead-letter lane, plain copy) and are never replayed', async () => {
    const wire = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', wire.fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-15T10:00')
    // a drain that rejects every record
    const baseFetch = wire.fetchMock.getMockImplementation()!
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/mg/drain') {
          const body = JSON.parse(String(init?.body)) as { records: Array<{ internal_uuid: string }> }
          return jsonResponse(200, {
            batch_id: 'b',
            results: body.records.map((r) => ({ internal_uuid: r.internal_uuid, status: 'rejected', reason: 'schema validation: nope' })),
          })
        }
        return baseFetch(input, init)
      }),
    )
    await queueMutation({ op: 'add', args: { title: 'doomed' } })
    await triggerFlush()
    // dead-letter lane (ruling 2026-12-17): unmapped reason → the generic
    // plain copy — NOT the retryable error lane, NOT raw drain strings
    const state = localStore.snapshotState()
    expect(state.syncErrorKind).toBe('dead-letter')
    expect(state.syncError).toBe("a queued change was dropped — the change couldn't be applied to current data")
    const journal = await sessionLane().outbox.entries()
    expect(journal[0]?.state).toBe('rejected')
    // never replayed: a healthy wire still has nothing queued; the letter
    // is not yet discarded, so its state re-raises (inform until retired)
    const second = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', second.fetchMock)
    second.wire.queryAnswers.push({ ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    await triggerFlush()
    expect(second.wire.drainBodies.length).toBe(0)
    expect(localStore.snapshotState().syncErrorKind).toBe('dead-letter')
    expect(localStore.snapshotState().syncError).toContain('dropped')
  })

  it('a discarded rejected CREATE leaves no ghost draft in the AFLOAT projection (memogarden#35 defer-reject)', async () => {
    // The server-side defer accounting (api f504f6b) converts a record
    // that flushed N times without its relation target draining into a
    // TERMINAL rejected with this reason — the dead-letter machinery
    // then informs once (generic copy: the wording deliberately carries
    // none of the family needles) and auto-discards at 15 s. THE PIN:
    // after the discard, the create's optimistic draft row must be gone
    // too — the AFLOAT list enumerates replica rows, and neither the
    // reject nor the discard touched the row's key (client-minted uuids
    // are never deletion candidates in a pull walk), so without a
    // teardown the ghost row renders afloat forever while Core holds
    // nothing.
    const wire = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    vi.stubGlobal('fetch', wire.fetchMock)
    setWriteLaneForTests(true)
    pinClock('2026-12-26T10:00')
    // a drain that rejects the create with the new terminal reason
    const baseFetch = wire.fetchMock.getMockImplementation()!
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/mg/drain') {
          const body = JSON.parse(String(init?.body)) as { records: Array<{ internal_uuid: string }> }
          return jsonResponse(200, {
            batch_id: 'b',
            results: body.records.map((r) => ({
              internal_uuid: r.internal_uuid,
              status: 'rejected',
              reason: 'relation target never drained after repeated flushes: some-orphan',
            })),
          })
        }
        return baseFetch(input, init)
      }),
    )
    const { result } = await queueMutation({ op: 'add', args: { title: 'doomed draft' } })
    const draftUid = (result as { item: { uid: string } }).item.uid
    // the optimistic draft IS the AFLOAT row while the effect is unsettled
    expect(await localStore.memory.getItem(draftUid)).not.toBeNull()
    const floating = queryLocal('list', { floating: true }) as Promise<{ items: Array<{ uid: string; title?: string }> }>
    expect((await floating).items.some((i) => i.uid === draftUid)).toBe(true)
    // the flush rejects → dead-letter chip (generic copy) → the 15 s
    // auto-retire (= the chip's × dismiss) discards the journal entry
    await triggerFlush()
    expect((await sessionLane().outbox.entries())[0]?.state).toBe('rejected')
    expect(localStore.snapshotState().syncErrorKind).toBe('dead-letter')
    expect(localStore.snapshotState().syncError).toBe(
      "a queued change was dropped — the change couldn't be applied to current data",
    )
    await discardDeadLetters()
    expect((await sessionLane().outbox.entries())[0]?.state).toBe('discarded')
    // THE PIN: the draft no longer projects into the AFLOAT list
    expect(await localStore.memory.getItem(draftUid)).toBeNull()
    const after = (await queryLocal('list', { floating: true })) as { items: Array<{ uid: string }> }
    expect(after.items.some((i) => i.uid === draftUid)).toBe(false)
  })

  it('a successful flush converges the replica from Core (projection incl. optimistic rows)', async () => {
    const { wire, fetchMock } = makePlatformWire({ health: { apps: { tada: { write_lane: true } } } })
    const coreUid = 'cccc9999-9999-4e6f-8000-000000000009'
    // P3 probe-before-walk + P4: a cold pull (no cursor stamp) is 3 P3
    // probe queries + 3 per-type seq harvests (one sentinel per entity
    // type — tada#2) + the walk's pages — the wire queues answers in call
    // order, so the walk's Task page needs its answer still queued when it
    // fires. Only the harvests echo next_seq (mock shape) → the pull stays
    // a full walk.
    const answer = { ok: true, result: { results: [taskRow(coreUid)], total: 1, start_index: 0, count: 1 } }
    wire.queryAnswers.push(answer, answer, answer, answer, answer, answer, answer)
    vi.stubGlobal('fetch', fetchMock)
    setWriteLaneForTests(true)
    await sessionPull()
    expect(await localStore.memory.getItem(coreUid)).not.toBeNull() // projected into the tada replica
    expect(localStore.snapshotState().syncStatus).toBe('idle')
  })
})

// ============================================================================
// Facts wireframe (R1)
// ============================================================================

describe('snapshotsFromFacts — the done-rails wireframe', () => {
  it('Event facts become snapshot entries on their day; Notes ride along as notes', () => {
    const eventRow: ReplicaRecord = {
      uuid: 'soil_evt1',
      kind: 'fact',
      type: 'Event',
      data: {
        source_id: 'abcd1234-4d5a-4e6f-8000-00000000aa01',
        title: 'finished thing',
        kind: 'task',
        start_at: naiveToUtcIso('2026-12-14T09:00', 'Asia/Singapore'),
        duration: 'PT1H',
        tags: ['garden'],
      },
      metadata: { source: 'tada', day: '2026-12-14', status: 'completed', resolved_at: naiveToUtcIso('2026-12-14T10:00', 'Asia/Singapore') },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const noteRow: ReplicaRecord = {
      uuid: 'soil_note1',
      kind: 'fact',
      type: 'Note',
      data: { description: 'the why', relations: [{ relation_type: 'contained_by', target: 'soil_evt1' }] },
      metadata: { source: 'tada', day: '2026-12-14', task_source_id: 'abcd1234-4d5a-4e6f-8000-00000000aa01' },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const cancelledRow: ReplicaRecord = {
      uuid: 'soil_evt2',
      kind: 'fact',
      type: 'Event',
      data: { source_id: 'abcd1234-4d5a-4e6f-8000-00000000aa02', title: 'not today', kind: 'task' },
      metadata: { source: 'tada', day: '2026-12-14', status: 'cancelled', resolved_at: naiveToUtcIso('2026-12-14T11:00', 'Asia/Singapore') },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const snaps = snapshotsFromFacts([eventRow, noteRow, cancelledRow])
    expect(snaps.length).toBe(1)
    expect(snaps[0].date).toBe('2026-12-14')
    expect(snaps[0].entries.length).toBe(2)
    const done = snaps[0].entries.find((e) => e.uid === eventRow.data['source_id'])!
    expect(done.outcome).toBe('done')
    expect(done.at).toBe('2026-12-14T10:00')
    expect(done.notes).toBe('the why')
    expect(done.start).toBe('2026-12-14T09:00')
    expect(done.tags).toEqual(['garden'])
    const cancelled = snaps[0].entries.find((e) => e.uid === cancelledRow.data['source_id'])!
    expect(cancelled.outcome).toBe('cancelled')
  })

  it('note linkage resolves idiom 1 first — the post-F api edges (record.relations contained_by)', () => {
    const eventRow: ReplicaRecord = {
      uuid: 'soil_evt9',
      kind: 'fact',
      type: 'Event',
      data: { source_id: 'abcd1234-4d5a-4e6f-8000-00000000aa09', title: 'edged event', kind: 'task' },
      metadata: { source: 'tada', day: '2026-12-14', status: 'completed', resolved_at: naiveToUtcIso('2026-12-14T10:00', 'Asia/Singapore') },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    // The post-F api echoes the relation edges on the row itself (item 8;
    // rowToRecord copies them) — no task_source_id, no inline data.relations.
    const noteRow: ReplicaRecord = {
      uuid: 'soil_note9',
      kind: 'fact',
      type: 'Note',
      data: { description: 'via edges' },
      metadata: { source: 'tada', day: '2026-12-14' },
      relations: [
        { relation_type: 'contained_by', target: 'soil_evt9' },
        { relation_type: 'mentions', target: 'soil_elsewhere' },
      ],
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const snaps = snapshotsFromFacts([eventRow, noteRow])
    expect(snaps[0].entries[0]?.notes).toBe('via edges')
  })

  it('note linkage falls through the idioms in order — an unmatched task_source_id defers to the legacy inline edge', () => {
    const eventRow: ReplicaRecord = {
      uuid: 'soil_evt7',
      kind: 'fact',
      type: 'Event',
      data: { source_id: 'abcd1234-4d5a-4e6f-8000-00000000aa07', title: 'legacy event', kind: 'task' },
      metadata: { source: 'tada', day: '2026-12-14', status: 'completed', resolved_at: naiveToUtcIso('2026-12-14T10:00', 'Asia/Singapore') },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    // task_source_id names an event that is NOT in the walked set (its
    // chunk has not arrived) — idiom 2 misses, the legacy inline edge (a
    // contained_by-typed target preferred) links the note instead.
    const noteRow: ReplicaRecord = {
      uuid: 'soil_note7',
      kind: 'fact',
      type: 'Note',
      data: {
        description: 'via legacy inline',
        relations: [{ relation_type: 'contained_by', target: 'soil_evt7' }],
      },
      metadata: { source: 'tada', day: '2026-12-14', task_source_id: 'abcd1234-4d5a-4e6f-8000-00000000dead' },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const snaps = snapshotsFromFacts([eventRow, noteRow])
    expect(snaps[0].entries[0]?.notes).toBe('via legacy inline')
  })

  it('note linkage prefers record.relations over the older idioms when several are present', () => {
    const eventA: ReplicaRecord = {
      uuid: 'soil_evt_a',
      kind: 'fact',
      type: 'Event',
      data: { source_id: 'abcd1234-4d5a-4e6f-8000-00000000aaa1', title: 'event a', kind: 'task' },
      metadata: { source: 'tada', day: '2026-12-14', status: 'completed', resolved_at: naiveToUtcIso('2026-12-14T10:00', 'Asia/Singapore') },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const eventB: ReplicaRecord = {
      ...eventA,
      uuid: 'soil_evt_b',
      data: { ...eventA.data, source_id: 'abcd1234-4d5a-4e6f-8000-00000000aaa2', title: 'event b' },
    }
    // All three idioms present, pointing at DIFFERENT events: the api edges
    // (idiom 1) win over the drain-lane metadata and the legacy inline copy.
    const noteRow: ReplicaRecord = {
      uuid: 'soil_note_all',
      kind: 'fact',
      type: 'Note',
      data: {
        description: 'the edges win',
        relations: [{ relation_type: 'contained_by', target: 'soil_evt_b' }],
      },
      metadata: { source: 'tada', day: '2026-12-14', task_source_id: 'abcd1234-4d5a-4e6f-8000-00000000aaa2' },
      relations: [{ relation_type: 'contained_by', target: 'soil_evt_a' }],
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    const snaps = snapshotsFromFacts([eventA, eventB, noteRow])
    const a = snaps[0].entries.find((e) => e.uid === 'abcd1234-4d5a-4e6f-8000-00000000aaa1')
    const b = snaps[0].entries.find((e) => e.uid === 'abcd1234-4d5a-4e6f-8000-00000000aaa2')
    expect(a?.notes).toBe('the edges win')
    expect(b?.notes).toBeUndefined()
  })

  it('rows without a day/status contract are skipped (degrade-not-fabricate)', () => {
    const bad: ReplicaRecord = {
      uuid: 'soil_bad',
      kind: 'fact',
      type: 'Event',
      data: { source_id: 'x', title: 'no day' },
      metadata: { source: 'tada' },
      created_at: null,
      updated_at: null,
      canonical_at: null,
    }
    expect(snapshotsFromFacts([bad])).toEqual([])
  })
})

// ============================================================================
// pullCompanion routing — the C5 regression (E2E S16 caught it, unit tests
// could not: webappPull returns the STRING 'viewer' when the flag is absent,
// and a bare truthiness check skipped the viewer pull entirely — a
// fresh-profile companion never fetched, never saw the 401, and never raised
// the login banner).
// ============================================================================

describe('pullCompanion routing', () => {
  it("the 'viewer' verdict FALLS THROUGH to the 5.1b pull", async () => {
    const { wire, fetchMock } = makePlatformWire({ health: {} }) // nothing advertised
    vi.stubGlobal('fetch', fetchMock)
    await pullCompanion()
    expect(wire.urls).toContain('/-/health') // the flip probe ran first
    expect(wire.urls.filter((u) => u === '/mg').length).toBeGreaterThan(0) // the viewer pull RAN
    expect(wire.urls).not.toContain('/mg/drain') // and nothing wrote
  })

  it("the 'lane' verdict replaces the pull (the fact-journal refresh is the lane's fingerprint)", async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/-/health') return jsonResponse(200, { apps: { tada: { write_lane: true } } })
      if (url === '/mg') {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return jsonResponse(200, { ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
      }
      throw new Error(`pullCompanion fired a forbidden request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    await pullCompanion()
    const healthCalls = fetchMock.mock.calls.filter(([u]) => String(u) === '/-/health')
    expect(healthCalls.length).toBeGreaterThanOrEqual(1) // the probe ran
    expect(bodies.some((b) => b['target_type'] === 'fact')).toBe(true) // the replica refreshes the journal…
    expect(bodies.every((b) => b['op'] === 'query')).toBe(true) // …and the lane never pulls the mg-lane shape
  })
})

// ============================================================================
// flushSessionLane auth-death surfacing — the C5 regression (E2E S17 caught
// it: the post-flush convergence refresh swallowed the 401, so an
// unauthenticated lane sat silently inert — capture surfaces live, no
// banner, no login path).
// ============================================================================

describe('flushSessionLane auth-death surfacing', () => {
  it('the post-flush convergence refresh propagates the 401 as authExpired', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/-/health') return jsonResponse(200, { apps: { tada: { write_lane: true } } })
      return jsonResponse(401, { ok: false, error: { code: 'missing_auth', message: 'no session' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const outcome = await flushSessionLane()
    expect(outcome.authExpired).toBe(true)
    expect(outcome.flushed).toBe(0)
  })

  it('a non-auth convergence failure still keeps the flushed posture (degrade, not banner)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/-/health') return jsonResponse(200, { apps: { tada: { write_lane: true } } })
      if (url === '/mg') return jsonResponse(500, { ok: false, error: { code: 'http', message: 'boom' } })
      throw new Error(`unexpected ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const outcome = await flushSessionLane()
    expect(outcome.authExpired).toBe(false)
  })
})

// ============================================================================
// naiveToUtcIso — the wire shape
// ============================================================================

describe('naiveToUtcIso', () => {
  it('converts a zone wall time to UTC ISO with the +00:00 suffix', () => {
    expect(naiveToUtcIso('2026-12-15T09:00', 'Asia/Singapore')).toBe('2026-12-15T01:00:00+00:00')
    expect(naiveToUtcIso('2026-12-15T09:00', 'UTC')).toBe('2026-12-15T09:00:00+00:00')
    expect(naiveToUtcIso('garbage', 'Asia/Singapore')).toBeNull()
    expect(naiveToUtcIso('2026-12-15', 'Asia/Singapore')).toBeNull()
  })
})
