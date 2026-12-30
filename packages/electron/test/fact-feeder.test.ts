/**
 * Snapshot fact feeder tests (slice 5.1b, decisions 11–15): exact
 * translate.py payload shapes (completed / cancelled / notes / no-notes /
 * UTC math incl. non-UTC zones), deterministic internal uuids, cursor
 * advance + boundary semantics, crash-replay determinism, adopt
 * (duplicate) acks advancing the cursor, and the full DrainClient
 * integration (facts on the wire, Event→Note order, cursor write-after-ack,
 * kill-before-ack replay).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as path from 'node:path'

import { LocalStore, type DrainClientOptions, type FactDrainRecord } from '@memogarden/appkit'
import { DrainClient } from '@memogarden/appkit'
import type { SnapshotEntry } from '@tada/core'

import {
  CURSOR_FILE,
  SnapshotFactFeeder,
  endsAtUtcIso,
  eventInternalUuid,
  noteInternalUuid,
  parseFactInternalUuid,
  translateSnapshotEntry,
} from '../src/fact-feeder.js'
import { makeTempRoot, startMockServer, type MockHandler, type MockServer } from './helpers.js'

// ============================================================================
// Harness
// ============================================================================

interface FeederHarness {
  store: LocalStore
  feeder: SnapshotFactFeeder
  cleanup(): Promise<void>
}

async function makeFeederHarness(opts?: {
  notesHead?: (uid: string) => Promise<{
    uuid: string
    data: Record<string, unknown>
    metadata: Record<string, unknown> | null
  } | null>
  entityRefOf?: (uid: string) => Promise<string>
  globalRefOf?: (internal: string) => Promise<string>
}): Promise<FeederHarness> {
  const { root, cleanup } = await makeTempRoot()
  const store = await LocalStore.open({ appSlug: 'tada', rootDir: path.join(root, 'store') })
  return {
    store,
    feeder: new SnapshotFactFeeder({
      localStore: store,
      appId: 'tada',
      ...(opts?.notesHead ? { notesHead: opts.notesHead } : {}),
      ...(opts?.entityRefOf ? { entityRefOf: opts.entityRefOf } : {}),
      ...(opts?.globalRefOf ? { globalRefOf: opts.globalRefOf } : {}),
    }),
    cleanup,
  }
}

const UID_A = '0123abcd-0000-4000-8000-00000000000a'
const UID_B = '0123abcd-0000-4000-8000-00000000000b'

function makeEntry(overrides: Partial<SnapshotEntry> = {}): SnapshotEntry {
  return {
    uid: UID_A,
    kind: 'task',
    title: 'entry',
    outcome: 'done',
    at: '2026-11-06T18:41',
    tags: [],
    ...overrides,
  }
}

async function writeDay(
  h: FeederHarness,
  day: string,
  timeZone: string,
  entries: SnapshotEntry[],
): Promise<void> {
  await h.store.writeAppLocalJson(`snapshots/${day}.json`, { date: day, timeZone, entries })
}

// ============================================================================
// Translation — EXACT payloads vs translate.py shapes (decision 12)
// ============================================================================

test('translate: completed entry with slot+duration+tags → exact translate.py payloads (non-UTC zone)', () => {
  const records = translateSnapshotEntry(
    makeEntry({
      uid: UID_A,
      title: 'write tests',
      notes: 'notes body',
      start: '2026-11-06T09:00',
      duration: 'PT1H30M',
      at: '2026-11-06T18:41',
      tags: ['work', 'deep'],
    }),
    '2026-11-06',
    'Asia/Singapore', // +08:00, no DST
    'tada',
  )
  assert.equal(records.length, 2)
  const [event, note] = records

  // Event: the importer shape, byte-for-byte semantics
  assert.deepEqual(event, {
    internal_uuid: `${UID_A}::2026-11-06`,
    type: 'Event',
    op: 'create',
    payload: {
      data: {
        source_id: UID_A,
        title: 'write tests',
        kind: 'task',
        start_at: '2026-11-06T01:00:00+00:00',
        ends_at: '2026-11-06T02:30:00+00:00', // EXCLUSIVE start+duration
        tags: ['work', 'deep'],
      },
      metadata: {
        source: 'tada',
        day: '2026-11-06',
        status: 'completed',
        resolved_at: '2026-11-06T10:41:00+00:00', // 18:41+08 → 10:41Z
      },
      canonical_at: '2026-11-06T10:41:00+00:00', // completed → resolved_at
    },
  })

  // Note: raw description (untrimmed), same canonical_at, contained_by the
  // Event's internal uuid
  assert.deepEqual(note, {
    internal_uuid: `${UID_A}::2026-11-06::note`,
    type: 'Note',
    op: 'create',
    payload: {
      data: { description: 'notes body' },
      metadata: { source: 'tada', day: '2026-11-06', task_source_id: UID_A },
      canonical_at: '2026-11-06T10:41:00+00:00',
      relations: [{ relation_type: 'contained_by', target: `${UID_A}::2026-11-06` }],
    },
  })
})

test('translate: completed without start → canonical_at = resolved_at; no slot keys; empty tags omitted', () => {
  const [event, note] = translateSnapshotEntry(
    makeEntry({ at: '2026-11-06T18:41', tags: [] }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
  )
  assert.deepEqual(event.payload.data, { source_id: UID_A, title: 'entry', kind: 'task' })
  assert.equal(event.payload.canonical_at, '2026-11-06T10:41:00+00:00')
  assert.equal(note, undefined, 'blank/absent notes yield no Note')
})

test('translate: cancelled with a slot → canonical_at = start_at (the honest "when it happened")', () => {
  const [event] = translateSnapshotEntry(
    makeEntry({
      outcome: 'cancelled',
      start: '2026-11-06T09:00',
      duration: 'PT1H',
      at: '2026-11-06T12:00',
    }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
  )
  assert.equal(event.payload.metadata['status'], 'cancelled')
  assert.equal(event.payload.canonical_at, '2026-11-06T01:00:00+00:00')
  // the slot math is outcome-independent (translate.py carries ends_at for
  // cancelled entries too when a duration is present)
  assert.equal(event.payload.data['ends_at'], '2026-11-06T02:00:00+00:00')
})

test('translate: cancelled without a slot → canonical_at falls back to resolved_at', () => {
  const [event] = translateSnapshotEntry(
    makeEntry({ outcome: 'cancelled', at: '2026-11-06T12:00' }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
  )
  assert.equal(event.payload.canonical_at, '2026-11-06T04:00:00+00:00')
})

test('translate: kind "event" passes through; untrimmed notes carried raw, blank-gated', () => {
  const [, note] = translateSnapshotEntry(
    makeEntry({ kind: 'event', notes: '  kept raw \n' }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
  )
  assert.deepEqual((note?.payload.data as Record<string, unknown>)['description'], '  kept raw \n')
  const [event2] = translateSnapshotEntry(
    makeEntry({ kind: 'event', notes: '   ' }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
  )
  assert.equal(event2.payload.metadata['status'], 'completed')
  // whitespace-only notes → no Note record (array length 1)
  const only = translateSnapshotEntry(makeEntry({ notes: '   ' }), '2026-11-06', 'Asia/Singapore', 'tada')
  assert.equal(only.length, 1)
})

test('translate: unknown outcome yields nothing (translate.py semantics)', () => {
  const records = translateSnapshotEntry(
    { ...makeEntry(), outcome: 'skipped' as never },
    '2026-11-06',
    'Asia/Singapore',
    'tada',
  )
  assert.deepEqual(records, [])
})

test('translate: UTC-zone file and a DST-zone file compute the same wall-time math', () => {
  const [utcEvent] = translateSnapshotEntry(
    makeEntry({ at: '2026-11-06T00:30' }),
    '2026-11-06',
    'UTC',
    'tada',
  )
  assert.equal(utcEvent.payload.metadata['resolved_at'], '2026-11-06T00:30:00+00:00')
  const [estEvent] = translateSnapshotEntry(
    makeEntry({ at: '2026-01-15T08:00' }),
    '2026-01-15',
    'America/New_York', // EST (-05:00) in January
    'tada',
  )
  assert.equal(estEvent.payload.metadata['resolved_at'], '2026-01-15T13:00:00+00:00')
})

test('endsAtUtcIso: unparseable duration → null (absence is honest); day-long duration adds 24h', () => {
  assert.equal(endsAtUtcIso('2026-11-06T09:00', 'nonsense', 'Asia/Singapore'), null)
  assert.equal(endsAtUtcIso('2026-11-06T09:00', 'P1D', 'Asia/Singapore'), '2026-11-07T01:00:00+00:00')
  assert.equal(endsAtUtcIso('2026-11-06T09:00', 'PT2H', 'Asia/Singapore'), '2026-11-06T03:00:00+00:00')
})

test('feeder never emits metadata.refs.<app_id> or metadata.drain (decision 15 bug-guard surface)', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [
      makeEntry({ uid: UID_A, notes: 'n', tags: ['t'] }),
      makeEntry({ uid: UID_B, outcome: 'cancelled' }),
    ])
    for (const rec of await h.feeder.collect()) {
      const metadata = rec.payload.metadata as Record<string, unknown>
      assert.equal('refs' in metadata, false)
      assert.equal('drain' in metadata, false)
    }
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Deterministic uuids
// ============================================================================

test('deterministic internal uuids: <uid>::<day> and <uid>::<day>::note; parse round-trip', () => {
  assert.equal(eventInternalUuid(UID_A, '2026-11-06'), `${UID_A}::2026-11-06`)
  assert.equal(noteInternalUuid(UID_A, '2026-11-06'), `${UID_A}::2026-11-06::note`)
  assert.deepEqual(parseFactInternalUuid(`${UID_A}::2026-11-06`), { uid: UID_A, day: '2026-11-06' })
  assert.deepEqual(parseFactInternalUuid(`${UID_A}::2026-11-06::note`), { uid: UID_A, day: '2026-11-06' })
  // non-fact ids parse to null
  assert.equal(parseFactInternalUuid('core_00001234'), null)
  assert.equal(parseFactInternalUuid(`${UID_A}::not-a-day`), null)
  assert.equal(parseFactInternalUuid('not-a-uid::2026-11-06'), null)
  assert.equal(parseFactInternalUuid(`${UID_A}::2026-11-06::other`), null)
})

// ============================================================================
// collect(): ordering + cursor coverage
// ============================================================================

test('collect: days ascending, entries by uid, Event before Note', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-07', 'Asia/Singapore', [
      makeEntry({ uid: UID_B, notes: 'b' }),
      makeEntry({ uid: UID_A, notes: 'a' }),
    ])
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A, notes: 'day6' })])
    const records = await h.feeder.collect()
    // day 6 first (ascending), then day 7 with entries sorted by uid
    assert.deepEqual(
      records.map((r) => r.internal_uuid),
      [
        `${UID_A}::2026-11-06`,
        `${UID_A}::2026-11-06::note`,
        `${UID_A}::2026-11-07`,
        `${UID_A}::2026-11-07::note`,
        `${UID_B}::2026-11-07`,
        `${UID_B}::2026-11-07::note`,
      ],
    )
    // Event immediately before its own Note everywhere
    for (let i = 0; i < records.length; i += 2) {
      assert.equal(records[i].type, 'Event')
      assert.equal(records[i + 1].type, 'Note')
    }
  } finally {
    await h.cleanup()
  }
})

test('collect: cursor coverage — days < last_day skipped, boundary uids skipped on last_day, later days included', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-05', 'Asia/Singapore', [makeEntry({ uid: UID_A })])
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [
      makeEntry({ uid: UID_A }),
      makeEntry({ uid: UID_B }),
    ])
    await writeDay(h, '2026-11-07', 'Asia/Singapore', [makeEntry({ uid: UID_A })])
    await h.feeder.writeCursor({ last_day: '2026-11-06', boundary: { '2026-11-06': [UID_A] } })
    const records = await h.feeder.collect()
    assert.deepEqual(
      records.map((r) => r.internal_uuid),
      [`${UID_B}::2026-11-06`, `${UID_A}::2026-11-07`],
    )
  } finally {
    await h.cleanup()
  }
})

test('collect: invalid snapshot file fails loudly (fail closed on corrupt app-local state)', async () => {
  const h = await makeFeederHarness()
  try {
    await h.store.writeAppLocalJson('snapshots/2026-11-06.json', { date: '2026-11-06', entries: 'not-an-array' })
    await assert.rejects(
      h.feeder.collect(),
      (err: { code?: string }) => err.code === 'fact_feeder_invalid_snapshot',
    )
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Cursor: advance after ack, boundary, adopt-path duplicates, deferral
// ============================================================================

test('cursor advances after terminal-success acks (mapped); partial day keeps a boundary', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [
      makeEntry({ uid: UID_A, notes: 'a' }),
      makeEntry({ uid: UID_B }),
    ])
    await writeDay(h, '2026-11-07', 'Asia/Singapore', [makeEntry({ uid: UID_A })])

    // Ack only UID_A's records of day 6 (Event + Note) → day 6 partial.
    await h.feeder.onBatchAcked([
      { internal_uuid: `${UID_A}::2026-11-06`, status: 'mapped', global_uuid: 'soil_1' },
      { internal_uuid: `${UID_A}::2026-11-06::note`, status: 'mapped', global_uuid: 'soil_2' },
    ])
    assert.deepEqual(await h.feeder.readCursor(), {
      last_day: '2026-11-06',
      boundary: { '2026-11-06': [UID_A] },
    })
    // the cursor file itself carries exactly this shape
    assert.deepEqual(await h.store.readAppLocalJson(CURSOR_FILE), {
      last_day: '2026-11-06',
      boundary: { '2026-11-06': [UID_A] },
    })

    // Ack UID_B's Event → day 6 complete; day 7 untouched so the frontier
    // HOLDS at day 6 (empty boundary = day 6 fully drained).
    await h.feeder.onBatchAcked([
      { internal_uuid: `${UID_B}::2026-11-06`, status: 'mapped', global_uuid: 'soil_3' },
    ])
    assert.deepEqual(await h.feeder.readCursor(), { last_day: '2026-11-06', boundary: {} })

    // Ack day 7 → every candidate covered → cursor points PAST the final
    // day (terminal state: collect() emits nothing).
    await h.feeder.onBatchAcked([
      { internal_uuid: `${UID_A}::2026-11-07`, status: 'mapped', global_uuid: 'soil_4' },
    ])
    assert.deepEqual(await h.feeder.readCursor(), { last_day: '2026-11-08', boundary: {} })
    assert.deepEqual(await h.feeder.collect(), [])
  } finally {
    await h.cleanup()
  }
})

test('ADOPT interplay: duplicate acks (existing soil_ uuid) advance the cursor exactly like mapped', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A })])
    await h.feeder.onBatchAcked([
      {
        internal_uuid: `${UID_A}::2026-11-06`,
        status: 'duplicate',
        global_uuid: 'soil_importer_existing',
        via: 'adopt',
      },
    ])
    assert.deepEqual(await h.feeder.readCursor(), { last_day: '2026-11-07', boundary: {} })
  } finally {
    await h.cleanup()
  }
})

test('deferred / rejected acks never advance the cursor; entity results are ignored', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A })])
    await h.feeder.onBatchAcked([
      { internal_uuid: `${UID_A}::2026-11-06`, status: 'deferred', reason: 'relation target not yet drained' },
    ])
    assert.deepEqual(await h.feeder.readCursor(), { last_day: null, boundary: {} })
    await h.feeder.onBatchAcked([
      { internal_uuid: `${UID_A}::2026-11-06`, status: 'rejected', reason: 'bad' },
    ])
    assert.deepEqual(await h.feeder.readCursor(), { last_day: null, boundary: {} })
    // entity results (non-fact uuids) don't touch the cursor
    await h.feeder.onBatchAcked([
      { internal_uuid: 'some-entity-uid', status: 'mapped', global_uuid: 'core_1' },
    ])
    assert.deepEqual(await h.feeder.readCursor(), { last_day: null, boundary: {} })
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Crash replay: deterministic records, cursor untouched until ack
// ============================================================================

test('crash replay: collect is deterministic and the cursor stays unchanged until acks land', async () => {
  const h = await makeFeederHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [
      makeEntry({ uid: UID_B, notes: 'b' }),
      makeEntry({ uid: UID_A, notes: 'a' }),
    ])
    const first = await h.feeder.collect()
    const second = await h.feeder.collect()
    assert.deepEqual(second, first)
    // no acks → no cursor file at all
    assert.equal(await h.store.readAppLocalJson(CURSOR_FILE), null)
    // after a partial ack, the un-acked remainder is IDENTICAL to the
    // corresponding slice of the original stream
    await h.feeder.onBatchAcked([
      { internal_uuid: `${UID_A}::2026-11-06`, status: 'mapped', global_uuid: 'soil_1' },
      { internal_uuid: `${UID_A}::2026-11-06::note`, status: 'mapped', global_uuid: 'soil_2' },
    ])
    const remainder = await h.feeder.collect()
    assert.deepEqual(remainder, first.slice(2))
  } finally {
    await h.cleanup()
  }
})

// ============================================================================
// Full DrainClient integration (feeder rides the hook)
// ============================================================================

interface FactServerState {
  mappings: Map<string, string>
  counter: number
  receivedOrder: string[]
  receivedPayloads: Map<string, unknown>
  /** When true the next /mg/drain POST errors at the transport level (kill simulation). */
  armCrash: boolean
}

/** §7.3 twin that mints soil_ globals for Event/Note records (fact lane). */
function factDrainHandler(state: FactServerState): MockHandler {
  return (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mg/drain') {
      res.json(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
      return
    }
    if (state.armCrash) {
      state.armCrash = false
      res.json(500, { error: { type: 'InfrastructureError', message: 'boom' } })
      return
    }
    const results: Array<Record<string, unknown>> = []
    for (const rec of (req.body?.records ?? []) as Array<Record<string, any>>) {
      const internal = rec.internal_uuid as string
      state.receivedOrder.push(internal)
      state.receivedPayloads.set(internal, rec.payload)
      const existing = state.mappings.get(internal)
      if (existing) {
        results.push({ internal_uuid: internal, status: 'duplicate', global_uuid: existing })
        continue
      }
      const relations = (rec.payload?.relations ?? []) as Array<{ target?: string }>
      let deferred = false
      for (const rel of relations) {
        if (typeof rel.target === 'string' && !state.mappings.has(rel.target)) {
          deferred = true
          break
        }
      }
      if (deferred) {
        results.push({ internal_uuid: internal, status: 'deferred' })
        continue
      }
      state.counter++
      const isFact = rec.type === 'Event' || rec.type === 'Note'
      const global = isFact
        ? `soil_${state.counter.toString().padStart(8, '0')}`
        : `core_${state.counter.toString().padStart(8, '0')}`
      state.mappings.set(internal, global)
      results.push({ internal_uuid: internal, status: 'mapped', global_uuid: global })
    }
    res.json(200, { batch_id: req.body?.batch_id ?? 'b', results })
  }
}

async function makeIntegrationHarness() {
  const h = await makeFeederHarness()
  const state: FactServerState = {
    mappings: new Map(),
    counter: 0,
    receivedOrder: [],
    receivedPayloads: new Map(),
    armCrash: false,
  }
  const server: MockServer = await startMockServer()
  server.setHandler(factDrainHandler(state))
  const client = new DrainClient({
    store: h.store,
    appId: 'tada',
    deviceLabel: 'test',
    getConnection: async () => server.url,
    getApiKey: async () => 'k',
    fetch: globalThis.fetch,
    factSource: h.feeder as unknown as DrainClientOptions['factSource'],
  })
  return { ...h, state, server, client }
}

test('integration: snapshots drain as facts, cursor advances write-after-ack, re-run emits nothing', async () => {
  const h = await makeIntegrationHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [
      makeEntry({ uid: UID_A, notes: 'a' }),
      makeEntry({ uid: UID_B }),
    ])
    const summary = await h.client.drainNow()
    assert.equal(summary.drained, 3)
    assert.equal(summary.factsDrained, 3)
    // wire: Event before Note, all soil_ globals
    assert.deepEqual(h.state.receivedOrder, [
      `${UID_A}::2026-11-06`,
      `${UID_A}::2026-11-06::note`,
      `${UID_B}::2026-11-06`,
    ])
    assert.ok(h.state.mappings.get(`${UID_A}::2026-11-06`)!.startsWith('soil_'))
    // remap carries the soil_ values under plain composite keys
    const remap = await h.store.getRemap()
    assert.equal(remap[`${UID_A}::2026-11-06`], h.state.mappings.get(`${UID_A}::2026-11-06`))
    // cursor advanced past the last day (write-after-ack; terminal state)
    assert.deepEqual(await h.feeder.readCursor(), { last_day: '2026-11-07', boundary: {} })

    // second run: nothing to emit → no fact traffic, no double mints
    const before = h.state.receivedOrder.length
    const summary2 = await h.client.drainNow()
    assert.equal(summary2.drained, 0)
    assert.equal(h.state.receivedOrder.length, before)
  } finally {
    await h.server.close()
    await h.cleanup()
  }
})

test('integration: kill before ack — cursor unchanged, replay re-emits identical records, then advances', async () => {
  const h = await makeIntegrationHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A, notes: 'a' })])
    // Arm a transport-level crash on the FIRST drain POST (the fetch
    // resolves — the server applied the batch — then the "process dies"
    // before the client persists anything: the kill -9 shape).
    let armed = true
    const crashFetch = async (url: any, init: any) => {
      const res = await fetch(url, init)
      if (armed && String(url).endsWith('/mg/drain')) {
        armed = false
        throw new Error('kill -9 mid-drain (simulated)')
      }
      return res
    }
    const doomed = new DrainClient({
      store: h.store,
      appId: 'tada',
      getConnection: async () => h.server.url,
      getApiKey: async () => 'k',
      fetch: crashFetch,
      factSource: h.feeder as unknown as DrainClientOptions['factSource'],
    })
    await assert.rejects(doomed.drainNow(), (err: { status?: number }) => err.status === 0)
    // server applied it, client persisted nothing
    assert.equal(h.state.mappings.size, 2)
    assert.deepEqual(await h.store.getRemap(), {})
    assert.equal(await h.store.readAppLocalJson(CURSOR_FILE), null)
    const sentRecords = (await h.store.readDrainLog()).filter((e) => e.state === 'sent')[0].records ?? []

    // recovery: replay re-emits identical records; the replay's ack
    // advances the cursor straight to terminal (single-day store), so the
    // fresh collection emits NOTHING — total wire traffic is exactly
    // doomed-run + replay, no third emission.
    const summary = await h.client.drainNow()
    assert.equal(summary.replayedBatches, 1)
    assert.equal(summary.factsDuplicates, 2)
    assert.equal(summary.factsDrained, 0)
    assert.equal(h.state.receivedOrder.length, sentRecords.length * 2)
    assert.deepEqual(
      h.state.receivedOrder.slice(sentRecords.length),
      sentRecords.map((r) => r.internal_uuid),
    )
    assert.deepEqual(await h.feeder.readCursor(), { last_day: '2026-11-07', boundary: {} })
    assert.deepEqual(Object.keys(await h.store.getRemap()).sort(), [
      `${UID_A}::2026-11-06`,
      `${UID_A}::2026-11-06::note`,
    ])
  } finally {
    await h.server.close()
    await h.cleanup()
  }
})

test('integration: failure before any ack keeps the cursor null; recovery replays AND re-emits, then advances', async () => {
  const h = await makeIntegrationHarness()
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A, notes: 'hold' })])
    await writeDay(h, '2026-11-07', 'Asia/Singapore', [makeEntry({ uid: UID_B })])

    // First run: the batch POST returns 500 — sent entry fsynced, nothing
    // acked, cursor untouched.
    h.state.armCrash = true
    await assert.rejects(h.client.drainNow(), (err: { status?: number }) => err.status === 500)
    assert.equal(await h.store.readAppLocalJson(CURSOR_FILE), null)

    // Second run: the replayed batch carried BOTH days, so its single ack
    // advances the cursor straight to terminal — the fresh collection has
    // nothing left to emit.
    const summary = await h.client.drainNow()
    assert.equal(summary.factsDrained, 3)
    assert.equal(summary.factsDuplicates, 0)
    assert.deepEqual(await h.feeder.readCursor(), { last_day: '2026-11-08', boundary: {} })
  } finally {
    await h.server.close()
    await h.cleanup()
  }
})

// ============================================================================
// Conversion chain links (R3, event.yaml METADATA; 2026-12-28 retire slice)
// ============================================================================

test('translate: the stored Task record rides its chain links into the Event metadata', async () => {
  const h = await makeFeederHarness()
  try {
    // The converted Task record — its lossless app_local.raw carries the
    // series + follow-on links (native ids), exactly what the importer lane
    // carries (translate.py) and event.yaml requires at conversion.
    await h.store.putEntity({
      internal_uuid: UID_A,
      type: 'Task',
      payload: {
        source_id: UID_A,
        title: 'linked entry',
        app_local: {
          raw: {
            uid: UID_A,
            kind: 'task',
            title: 'linked entry',
            timeZone: 'Asia/Singapore',
            status: 'confirmed',
            tags: [],
            refs: [],
            recoveries: [],
            reschedules: [],
            createdAt: '2026-11-06T08:00',
            updatedAt: '2026-11-06T18:41',
            recurrenceOf: '0123abcd-0000-4000-8000-0000000000a1',
            followedFrom: '0123abcd-0000-4000-8000-0000000000b1',
          },
        },
      },
    })
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A, title: 'linked entry' })])
    // A second entry with NO stored record — links stay absent (degrade,
    // never fabricate).
    await writeDay(h, '2026-11-07', 'Asia/Singapore', [makeEntry({ uid: UID_B, title: 'orphan entry' })])

    const facts = await h.feeder.collect()
    const linked = facts.find((f) => f.internal_uuid === eventInternalUuid(UID_A, '2026-11-06'))
    assert.ok(linked, 'linked event emitted')
    const meta = linked.payload.metadata as Record<string, unknown>
    assert.equal(meta['recurrence_of'], '0123abcd-0000-4000-8000-0000000000a1')
    assert.equal(meta['follows_from'], '0123abcd-0000-4000-8000-0000000000b1')
    // The note of the same entry carries NO links (Note metadata is the
    // task_source_id lane) — only the Event preserves the chain.
    const linkedNote = facts.find((f) => f.internal_uuid === noteInternalUuid(UID_A, '2026-11-06'))
    if (linkedNote) {
      assert.equal('recurrence_of' in (linkedNote.payload.metadata as object), false)
    }

    const orphan = facts.find((f) => f.internal_uuid === eventInternalUuid(UID_B, '2026-11-07'))
    assert.ok(orphan, 'orphan event emitted')
    const orphanMeta = orphan.payload.metadata as Record<string, unknown>
    assert.equal('recurrence_of' in orphanMeta, false, 'absent record contributes nothing')
    assert.equal('follows_from' in orphanMeta, false)
  } finally {
    await h.cleanup()
  }
})

test('translate: links absent from the item contribute nothing (byte-shape parity with the importer default)', () => {
  const records = translateSnapshotEntry(
    makeEntry({ uid: UID_A, title: 'plain' }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
    {}, // record exists but carries no links
  )
  assert.equal(records.length, 1)
  const meta = records[0].payload.metadata as Record<string, unknown>
  assert.deepEqual(
    Object.keys(meta).sort(),
    ['day', 'resolved_at', 'source', 'status'],
    'metadata keys unchanged when no links exist',
  )
})

// ============================================================================
// tada#8 — the conversion polarity (contract §7): a NON-BLANK live note
// head sheds the Note half and emits the edge retarget; no head or a blank
// head (P2's "no notes") keeps today's pair byte-identical.
// ============================================================================

function liveHeadRow(): { uuid: string; data: Record<string, unknown>; metadata: Record<string, unknown> | null } {
  return {
    uuid: 'soil_head-uuid',
    data: { description: 'live prose' },
    metadata: { source: 'tada', task_source_id: UID_A, note_version: 2 },
  }
}

test('collect (tada#8): a non-blank live head sheds the Note half and emits the retarget', async () => {
  const h = await makeFeederHarness({
    notesHead: async (uid) => (uid === UID_A ? liveHeadRow() : null),
  })
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [
      makeEntry({ uid: UID_A, notes: 'snapshot prose — would duplicate the head' }),
    ])
    const records = await h.feeder.collect()
    assert.deepEqual(
      records.map((r) => r.internal_uuid),
      [`${UID_A}::2026-11-06`, `${UID_A}::2026-11-06::note::retarget`],
      'Event first, then the retarget; NO Note half (the head owns the prose)',
    )
    const retarget = records[1] as {
      type: string
      op: string
      payload: Record<string, unknown>
    }
    assert.equal(retarget.type, 'Relation')
    assert.equal(retarget.op, 'retarget')
    assert.deepEqual(retarget.payload, {
      relation_type: 'contained_by',
      source: 'soil_head-uuid',
      from_target: UID_A,
      to_target: `${UID_A}::2026-11-06`,
    })
  } finally {
    await h.cleanup()
  }
})

test('collect (tada#8): the retarget rides the injected ref resolvers (core_ entity, soil_ source)', async () => {
  const h = await makeFeederHarness({
    notesHead: async (uid) => (uid === UID_A ? liveHeadRow() : null),
    entityRefOf: async (uid) => `core_${uid}`,
    globalRefOf: async (internal) => (internal === 'soil_head-uuid' ? 'soil_head-uuid' : internal),
  })
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A })])
    const records = await h.feeder.collect()
    const retarget = records[1] as { payload: Record<string, unknown> }
    assert.equal(retarget.payload['from_target'], `core_${UID_A}`)
    assert.equal(retarget.payload['source'], 'soil_head-uuid')
  } finally {
    await h.cleanup()
  }
})

test('collect (tada#8): a blank head or no head keeps today\'s pair byte-identical (no retarget)', async () => {
  const blank = liveHeadRow()
  blank.data = { description: '   ' }
  for (const head of [null, blank]) {
    const h = await makeFeederHarness({ notesHead: async () => head })
    try {
      await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A, notes: 'body' })])
      const records = await h.feeder.collect()
      assert.deepEqual(
        records.map((r) => r.internal_uuid),
        [`${UID_A}::2026-11-06`, `${UID_A}::2026-11-06::note`],
      )
    } finally {
      await h.cleanup()
    }
  }
})

test('collect (tada#8): translate withNoteHalf=false sheds only the Note half (exported surface)', () => {
  const records = translateSnapshotEntry(
    makeEntry({ uid: UID_A, notes: 'would-be duplicated' }),
    '2026-11-06',
    'Asia/Singapore',
    'tada',
    undefined,
    { withNoteHalf: false },
  )
  assert.equal(records.length, 1)
  assert.equal(records[0].type, 'Event')
})

test('cursor (tada#8): the retarget ack counts toward its uid; an un-acked retarget holds the boundary', async () => {
  const h = await makeFeederHarness({
    notesHead: async (uid) => (uid === UID_A ? liveHeadRow() : null),
  })
  try {
    await writeDay(h, '2026-11-06', 'Asia/Singapore', [makeEntry({ uid: UID_A })])
    // Run 1: the Event maps; the retarget defers (absent from the results)
    const run1 = await h.feeder.collect()
    assert.equal(run1.length, 2)
    await h.feeder.onBatchAcked!([
      { internal_uuid: `${UID_A}::2026-11-06`, status: 'mapped', global_uuid: 'soil_event' },
    ])
    const cursor1 = await h.feeder.readCursor()
    assert.deepEqual(
      cursor1,
      { last_day: null, boundary: {} },
      'zero satisfied uids (only the Event acked of two records) → the cursor is untouched and the whole day re-emits',
    )
    // Run 2: re-collect re-emits the whole entry; both ack this time
    const run2 = await h.feeder.collect()
    assert.deepEqual(
      run2.map((r) => r.internal_uuid),
      run1.map((r) => r.internal_uuid),
      'deterministic re-emission while the retarget is unsettled',
    )
    await h.feeder.onBatchAcked!([
      { internal_uuid: `${UID_A}::2026-11-06`, status: 'duplicate', global_uuid: 'soil_event' },
      { internal_uuid: `${UID_A}::2026-11-06::note::retarget`, status: 'mapped', global_uuid: 'soil_head-uuid' },
    ])
    const cursor2 = await h.feeder.readCursor()
    assert.ok(
      cursor2.last_day !== null && cursor2.last_day > '2026-11-06',
      'both records terminal → the frontier passes the day',
    )
    // and a third collect is a no-op
    assert.equal((await h.feeder.collect()).length, 0)
  } finally {
    await h.cleanup()
  }
})

test('parse (tada#8): the retarget uuid parses to (uid, day); non-retarget 4-part ids do not', () => {
  assert.deepEqual(parseFactInternalUuid(`${UID_A}::2026-11-06::note::retarget`), {
    uid: UID_A,
    day: '2026-11-06',
  })
  assert.equal(parseFactInternalUuid(`${UID_A}::2026-11-06::note::other`), null)
  assert.equal(parseFactInternalUuid(`${UID_A}::2026-11-06::x::retarget`), null)
})
