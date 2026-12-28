/**
 * The desktop Task→Event conversion (the retire translation, 2026-12-28
 * slice S4 — the resurrection-class defect the webapp lane fixed on
 * 12-17 via commit 9da193a): a done/cancel on a Task is a CONVERSION, not
 * a status amend — task.yaml RESOLUTION ("a Task never carries a terminal
 * status; it ends by conversion") drained through the webapp lane's
 * semantics (the retire effect + the Event/Note fact pair, fact BEFORE
 * retire). Covers: putMapped conversion detection (done + cancel,
 * template-cancel exclusion), the stored-payload applied marker
 * (idempotent re-done), the undrained-item park-until-create lane, the
 * redrain queue's retire persistence + remap-aware takeAll + restore, the
 * controller's {amends, retires} drain feed, and the end-to-end drainNow
 * wire order facts-before-retire.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

import type { Item } from '@tada/core'
import { dispatch, type Ctx } from '@tada/core'
import { DrainClient, LocalStore, type StoredEntityRecord } from '@memogarden/appkit'

import { TadaAppkitStore } from '../src/tada-store.js'
import { RedrainAmendQueue, REDRAIN_FILE } from '../src/redrain.js'
import { SnapshotFactFeeder, eventInternalUuid } from '../src/fact-feeder.js'
import { TadaElectronController } from '../src/controller.js'
import { drainHandler, makeItem, makeTempRoot, makeUid, startMockServer } from './helpers.js'

const CTX: Ctx = { zone: 'Asia/Singapore', now: '2026-03-05T09:00' }

/** The done/cancel day (CTX.now in the journal zone). */
const TODAY = '2026-03-05'

/**
 * A drained fixture store: one entity record (Task by default) with remap +
 * acked clean drain log + one snapshot day fully covered by the cursor.
 * `raw.start` is deliberately FUTURE (2026-03-10) so the dispatcher's
 * rollover sweep never floats the record through a mutating dispatch — the
 * tests assert exactly one queued entry per mutation.
 */
async function writeDrainedFixture(
  storeRoot: string,
  uid: string,
  opts: { type?: 'Task' | 'Recurrence'; raw?: Partial<Item> } = {},
): Promise<void> {
  const type = opts.type ?? 'Task'
  const raw = makeItem({
    uid,
    title: 'drained item',
    // future start: the rollover sweep must never float this item
    start: '2026-03-10T09:00',
    duration: 'PT1H',
    ...opts.raw,
  })
  const payload: Record<string, unknown> =
    type === 'Task'
      ? {
          source_id: uid,
          title: raw.title,
          kind: 'task',
          status: 'confirmed',
          start_at: '2026-03-10T01:00:00.000Z',
          duration: 'PT1H',
          time_zone: 'Asia/Singapore',
          appear_after: null,
          notify: null,
          focus: null,
          tags: [],
          recurrence_of: raw.recurrenceOf ?? null,
          follows_from: raw.followedFrom ?? null,
          app_local: { raw },
        }
      : {
          source_id: uid,
          title: raw.title,
          kind: 'task',
          rrule: 'FREQ=DAILY',
          start_at: '2026-03-10T01:00:00.000Z',
          duration: 'PT1H',
          time_zone: 'Asia/Singapore',
          notify: null,
          tags: [],
          app_local: { raw },
        }
  const record: StoredEntityRecord = {
    internal_uuid: uid,
    type,
    payload,
    client_created_at: '2026-03-01T00:00:00.000Z',
    client_updated_at: '2026-03-04T02:00:00.000Z',
    revision: 2,
  }
  await writeJson(path.join(storeRoot, 'entities', type, `${uid}.json`), record)
  await writeJson(path.join(storeRoot, 'store.json'), {
    schema_version: 1,
    app_slug: 'tada',
    instance_id: 'inst-1',
    uuid_seed: 1,
    created_at: '2026-03-01T00:00:00Z',
  })
  await writeJson(path.join(storeRoot, 'remap.json'), { [uid]: `core_${uid.slice(0, 8)}` })
  await appendNdjson(path.join(storeRoot, 'drain_log.ndjson'), {
    batch_id: 'b1',
    state: 'acked',
    results: [{ internal_uuid: uid, status: 'mapped', global_uuid: `core_${uid.slice(0, 8)}` }],
    ts: '2026-03-05T00:00:00Z',
  })
  if (type === 'Task') {
    await writeJson(path.join(storeRoot, 'app_local', 'snapshots', '2026-03-04.json'), {
      date: '2026-03-04',
      timeZone: 'Asia/Singapore',
      entries: [
        {
          uid: makeUid(),
          kind: 'task',
          title: 'an older done entry',
          outcome: 'done',
          at: '2026-03-04T10:00',
          tags: [],
          start: '2026-03-04T09:00',
          duration: 'PT1H',
        },
      ],
    })
  }
  // terminal feeder state through the fixture's snapshot day (2026-03-04);
  // the tests' new done/cancel lands on 2026-03-05 — beyond the frontier.
  await writeJson(path.join(storeRoot, 'app_local', 'drain-facts-cursor.json'), {
    last_day: '2026-03-04',
    boundary: {},
  })
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function appendNdjson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.appendFile(file, `${JSON.stringify(value)}\n`, 'utf8')
}

/** A post-flip store + redrain queue over a fixture root. */
async function makePostFlipStore(root: string): Promise<{
  store: TadaAppkitStore
  localStore: LocalStore
  queue: RedrainAmendQueue
}> {
  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: root })
  const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
  await queue.load()
  const store = new TadaAppkitStore({ localStore, zone: 'Asia/Singapore', postFlip: true, redrainQueue: queue })
  return { store, localStore, queue }
}

// ============================================================================
// putMapped conversion detection
// ============================================================================

test('post-flip done on a drained Task queues a conversion retire, never an amend', async () => {
  const tmp = await makeTempRoot('tada-conv-done-')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const { store, localStore, queue } = await makePostFlipStore(tmp.root)

    const done = await dispatch(store, { op: 'done', args: { ref: uid } }, CTX)
    assert.equal(done.type, 'done')
    assert.equal((done as { alreadyDone?: boolean }).alreadyDone, false)

    // exactly ONE queued entry — a retire with the conversion moment, no
    // full-mirror amend (the resurrection defect this replaces)
    assert.equal(queue.size, 1, 'the float sweep must not add entries (future-start fixture)')
    const batch = await queue.takeAll()
    assert.deepEqual(batch.amends, [], 'a done is a conversion, not a status amend')
    assert.equal(batch.retires.length, 1)
    assert.equal(batch.retires[0].internal_uuid, uid)
    assert.equal(batch.retires[0].type, 'Task')
    assert.ok(batch.retires[0].client_updated_at, 'the conversion moment rides the retire')

    // the stored payload now carries the terminal item — the applied marker
    const after = await localStore.getEntity('Task', uid)
    assert.ok(after, 'the local completed row is KEPT (freeze posture — never deleted)')
    const raw = (after?.payload as { app_local: { raw: Item } }).app_local.raw
    assert.ok(raw.completedAt, 'the terminal item is stored')

    // the snapshot entry exists — the feeder's Event/Note source
    const snap = await store.getSnapshot(TODAY)
    assert.ok(snap && snap.entries.length === 1 && snap.entries[0].uid === uid)
    assert.equal(snap?.entries[0]?.outcome, 'done')

    // the feeder covers the fact pair for the same conversion (Event, no
    // notes on this item → no Note) with metadata.status completed
    const feeder = new SnapshotFactFeeder({ localStore, appId: 'tada' })
    const facts = await feeder.collect()
    const event = facts.find((f) => f.internal_uuid === eventInternalUuid(uid, TODAY))
    assert.ok(event, 'the Event fact is emitted for the done')
    assert.equal((event?.payload.metadata as Record<string, unknown>)['status'], 'completed')
  } finally {
    await tmp.cleanup()
  }
})

test('re-done never re-queues the conversion: alreadyDone early-returns; the stored terminal payload is the applied marker', async () => {
  const tmp = await makeTempRoot('tada-conv-redone-')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const { store, queue } = await makePostFlipStore(tmp.root)

    await dispatch(store, { op: 'done', args: { ref: uid } }, CTX)
    assert.equal(queue.size, 1)
    await queue.takeAll()
    assert.equal(queue.size, 0)

    // core's alreadyDone: handleDone returns before putItem — no new entry
    const again = await dispatch(store, { op: 'done', args: { ref: uid } }, CTX)
    assert.equal((again as { alreadyDone?: boolean }).alreadyDone, true)
    assert.equal(queue.size, 0, 'the first done owns the retirement')

    // backstop: even a putItem of the already-terminal item (replay /
    // carry-over shape) detects "not newly terminal" and queues NO second
    // retire — the ordinary edit contract rides instead (the same posture as
    // the webapp lane's edit effect; the retired-target verdict surfacing is
    // the S1 write-path slice's domain)
    const completed = await store.getItem(uid)
    assert.ok(completed?.completedAt)
    await store.putItem(completed as Item)
    assert.equal(queue.size, 1)
    const backstop = await queue.takeAll()
    assert.deepEqual(backstop.retires, [], 'no second conversion — the stored terminal payload marks it applied')
    assert.equal(backstop.amends.length, 1, 'the ordinary edit contract rides instead')
  } finally {
    await tmp.cleanup()
  }
})

test('post-flip cancel on a drained Task queues the same conversion class', async () => {
  const tmp = await makeTempRoot('tada-conv-cancel-')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid)
    const { store, localStore, queue } = await makePostFlipStore(tmp.root)

    await dispatch(store, { op: 'cancel', args: { ref: uid } }, CTX)

    assert.equal(queue.size, 1)
    const batch = await queue.takeAll()
    assert.deepEqual(batch.amends, [], 'a cancel is a conversion, not a status amend')
    assert.equal(batch.retires.length, 1)
    assert.equal(batch.retires[0].internal_uuid, uid)

    // the applied marker + the don't-do snapshot entry (§10.57)
    const after = await localStore.getEntity('Task', uid)
    const raw = (after?.payload as { app_local: { raw: Item } }).app_local.raw
    assert.equal(raw.status, 'cancelled')
    const snap = await store.getSnapshot(TODAY)
    assert.ok(snap && snap.entries[0]?.uid === uid && snap.entries[0]?.outcome === 'cancelled')

    // the feeder emits the cancelled Event (metadata.status cancelled)
    const feeder = new SnapshotFactFeeder({ localStore, appId: 'tada' })
    const facts = await feeder.collect()
    const event = facts.find((f) => f.internal_uuid === eventInternalUuid(uid, TODAY))
    assert.ok(event, 'the cancelled Event fact is emitted')
    assert.equal((event?.payload.metadata as Record<string, unknown>)['status'], 'cancelled')
  } finally {
    await tmp.cleanup()
  }
})

test('template series end keeps the full-mirror Recurrence amend — no retire, no snapshot', async () => {
  const tmp = await makeTempRoot('tada-conv-tpl-')
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid, {
      type: 'Recurrence',
      raw: { recurrenceRule: 'FREQ=DAILY', start: '2026-03-10T06:00', duration: undefined },
    })
    const { store, localStore, queue } = await makePostFlipStore(tmp.root)

    await dispatch(store, { op: 'cancel', args: { ref: uid } }, CTX)

    assert.equal(queue.size, 1)
    const batch = await queue.takeAll()
    assert.deepEqual(batch.retires, [], 'a Recurrence ends by STAMPING, not conversion')
    assert.equal(batch.amends.length, 1)
    assert.equal(batch.amends[0].type, 'Recurrence')
    assert.equal(batch.amends[0].payload['rrule'], 'FREQ=DAILY', 'full-mirror amend payload')
    assert.equal((batch.amends[0].payload as Record<string, unknown>)['app_local'], undefined, 'app_local never rides the wire')

    // a template is not an occurrence: no snapshot entry written (§10.57)
    assert.deepEqual(await store.listSnapshotDates(), [])

    // and the local template carries the cancelled status (the end marker)
    const tpl = await store.getTemplate(uid)
    assert.equal(tpl?.status, 'cancelled')
    assert.ok(localStore)
  } finally {
    await tmp.cleanup()
  }
})

test('a done on a never-drained item parks the retire until its create drains', async () => {
  const tmp = await makeTempRoot('tada-conv-undrained-')
  try {
    const { store, localStore, queue } = await makePostFlipStore(tmp.root)

    const added = await dispatch(store, { op: 'add', args: { title: 'offline one' } }, CTX)
    const uid = (added as { item: Item }).item.uid
    await dispatch(store, { op: 'done', args: { ref: uid } }, CTX)
    assert.equal(queue.size, 1, 'the conversion retire is captured at done time')

    // the create has no remap entry yet — the retire STAYS queued (a taken
    // and dropped hold-back would permanently lose the conversion)
    const held = await queue.takeAll()
    assert.deepEqual(held.retires, [], 'held back: no create drained yet')
    assert.equal(queue.size, 1, 'the retire rides the queue')

    // the create drains (a mapping appears) — the next run delivers it
    await localStore.recordRemap({ [uid]: 'core_offline1' })
    const batch = await queue.takeAll()
    assert.equal(batch.retires.length, 1)
    assert.equal(batch.retires[0].internal_uuid, uid)
    assert.equal(queue.size, 0)
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// RedrainAmendQueue — retire persistence + take/restore discipline
// ============================================================================

test('redrain queue: retires persist, hold until remapped, restore on throw; newest verdict wins the dedupe', async () => {
  const tmp = await makeTempRoot('tada-conv-queue-')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue.push({ internal_uuid: 'e1', type: 'Task', payload: { title: 'v1' } })
    await queue.push({ internal_uuid: 'e2', type: 'Task', client_updated_at: '2026-03-05T09:00:00.000Z' })

    // persistence: a fresh instance loads both from app_local/redrain-amends.json
    const fresh = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await fresh.load(), 2)

    // the unmapped retire holds; the amend always delivers
    const held = await fresh.takeAll()
    assert.deepEqual(held.amends.map((a) => a.internal_uuid), ['e1'])
    assert.deepEqual(held.retires, [])
    assert.equal(fresh.size, 1)

    await localStore.recordRemap({ e2: 'core_e2' })
    const batch = await fresh.takeAll()
    assert.equal(batch.retires.length, 1)
    assert.equal(batch.retires[0].client_updated_at, '2026-03-05T09:00:00.000Z')
    assert.equal(fresh.size, 0)

    // a thrown run restores BOTH kinds; the restore persists for the next boot
    await fresh.restore(batch)
    assert.equal(fresh.size, 1)
    const reboot = new RedrainAmendQueue({ localStore, appId: 'tada' })
    // BOTH entries reload: the restored retire AND the taken-but-unsettled
    // amend — restore-on-throw keeps the whole durability set on disk
    assert.equal(await reboot.load(), 2)
    const again = await reboot.takeAll()
    assert.equal(again.retires[0]?.internal_uuid, 'e2')
    assert.equal(again.amends[0]?.internal_uuid, 'e1')

    // newest verdict wins the per-record dedupe: a queued edit replaced by a done
    const queue2 = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue2.push({ internal_uuid: 'e3', type: 'Task', payload: { title: 'edited' } })
    await queue2.push({ internal_uuid: 'e3', type: 'Task', client_updated_at: '2026-03-05T10:00:00.000Z' })
    await localStore.recordRemap({ e3: 'core_e3' })
    const final = await queue2.takeAll()
    assert.deepEqual(final.amends, [], 'the retire replaced the queued amend')
    assert.equal(final.retires[0]?.internal_uuid, 'e3')
  } finally {
    await tmp.cleanup()
  }
})

test('redrain queue: legacy persisted entries (no kind) load as amends', async () => {
  const tmp = await makeTempRoot('tada-conv-legacy-')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    await writeJson(path.join(tmp.root, 'app_local', REDRAIN_FILE), [
      { internal_uuid: 'old-1', type: 'Task', payload: { title: 'pre-conversion edit' }, queued_at: '2026-12-20T00:00:00.000Z' },
    ])
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await queue.load(), 1)
    const batch = await queue.takeAll()
    assert.equal(batch.amends.length, 1)
    assert.equal(batch.amends[0].payload['title'], 'pre-conversion edit')
    assert.deepEqual(batch.retires, [])
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// RedrainAmendQueue — crash durability (the review P1 window)
// ============================================================================

test('redrain durability: taken entries stay on disk until the run settles; a kill re-drains them', async () => {
  const tmp = await makeTempRoot('tada-conv-durable-')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    await localStore.recordRemap({ 'r-1': 'core_r1' })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue.push({ internal_uuid: 'a-1', type: 'Task', payload: { title: 'x' } })
    await queue.push({ internal_uuid: 'r-1', type: 'Task', client_updated_at: '2026-03-05T09:00:00.000Z' })

    // take for a run — a hard kill HERE (before the DrainClient's first
    // fsync'd journal write: after pre-flight and crash-resume, the review
    // P1's window) must not lose the entries
    const batch = await queue.takeAll()
    assert.equal(batch.amends.length, 1)
    assert.equal(batch.retires.length, 1)

    // the take rewrote NOTHING: the file still carries both entries
    const onDisk = await localStore.readAppLocalJson<unknown[]>(REDRAIN_FILE)
    assert.equal(onDisk?.length, 2, 'take alone must not persist the removal')

    // kill + reboot: both entries reload and re-take (at-least-once — the
    // server answers duplicate / convergent amend on the re-drain)
    const reboot = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await reboot.load(), 2)
    const again = await reboot.takeAll()
    assert.deepEqual(again.amends.map((a) => a.internal_uuid), ['a-1'])
    assert.deepEqual(again.retires.map((r) => r.internal_uuid), ['r-1'])

    // the run settles successfully — only NOW the file clears
    // (file-remove-on-success; the retire hit Core, so the local terminal
    // payload reading as applied is finally consistent)
    await reboot.complete(again)
    const after = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await after.load(), 0)
  } finally {
    await tmp.cleanup()
  }
})

test('redrain durability: a held-back retire survives take+kill and rides once its create drains', async () => {
  const tmp = await makeTempRoot('tada-conv-holdback-')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    // a retire for a record with no remap yet (the undrained-create park)
    // + a plain amend for an already-drained record
    await queue.push({ internal_uuid: 'late', type: 'Task', client_updated_at: '2026-03-05T09:00:00.000Z' })
    await queue.push({ internal_uuid: 'live', type: 'Task', payload: { title: 'x' } })

    // the run takes the amend; the retire holds back
    const batch = await queue.takeAll()
    assert.deepEqual(batch.amends.map((a) => a.internal_uuid), ['live'])
    assert.deepEqual(batch.retires, [])

    // a mid-run edit queues a third entry
    await queue.push({ internal_uuid: 'mid', type: 'Task', payload: { title: 'y' } })

    // kill before settle + reboot: the unsettled amend, the held-back
    // retire, and the mid-run push ALL reload — the hold never left the
    // durable set (a dropped hold-back would lose the conversion forever)
    const reboot = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await reboot.load(), 3)

    // the rebooted run re-takes: the dead run's amend re-drains
    // (at-least-once); the retire holds back again (still no remap).
    // (Reload order puts the reloaded in-flight entry behind later pushes —
    // ordering between distinct records' amends is not load-bearing.)
    const retaken = await reboot.takeAll()
    assert.deepEqual(retaken.amends.map((a) => a.internal_uuid).sort(), ['live', 'mid'])
    assert.deepEqual(retaken.retires, [])

    // that run settles — only the re-drained amends leave; the retire rides
    await reboot.complete(retaken)
    const after = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await after.load(), 1, 'only the held-back retire remains durable')

    // the create drains (a mapping appears) — the retire rides the next take
    await localStore.recordRemap({ late: 'core_late' })
    const rides = await after.takeAll()
    assert.deepEqual(rides.retires.map((r) => r.internal_uuid), ['late'])
    assert.deepEqual(rides.amends, [])
  } finally {
    await tmp.cleanup()
  }
})

test('redrain durability: restore on throw keeps the batch durable; a pushed-since verdict is not duplicated', async () => {
  const tmp = await makeTempRoot('tada-conv-restore-')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await queue.push({ internal_uuid: 'x', type: 'Task', payload: { title: 'v1' } })
    const batch = await queue.takeAll()

    // the user edits the same record mid-run — the newer mirror replaces
    // (and supersedes the run's in-flight copy)
    await queue.push({ internal_uuid: 'x', type: 'Task', payload: { title: 'v2' } })

    // the run throws — the restore must not resurrect the stale v1 behind
    // the queued v2 (draining stale-after-fresh would diverge Core)
    await queue.restore(batch)
    const onDisk = await localStore.readAppLocalJson<unknown[]>(REDRAIN_FILE)
    assert.equal(onDisk?.length, 1, 'exactly one durable entry for the record')
    const reboot = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await reboot.load(), 1)
    const again = await reboot.takeAll()
    assert.equal(again.amends[0]?.payload['title'], 'v2', 'newest verdict wins across the restore')
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// Controller — the {amends, retires} drain feed
// ============================================================================

test('controller drain lanes feed amends + retires and restore both on a thrown run', async () => {
  const tmp = await makeTempRoot('tada-conv-ctrl-')
  try {
    const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: tmp.root })
    const queue = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await localStore.recordRemap({ 'amend-1': 'core_a1', 'retire-1': 'core_r1' })
    await queue.push({ internal_uuid: 'amend-1', type: 'Task', payload: { title: 'x' } })
    await queue.push({ internal_uuid: 'retire-1', type: 'Task', client_updated_at: '2026-03-05T09:00:00.000Z' })

    const drainCalls: Array<unknown> = []
    let throwNext = false
    let busy = false
    const drainClient = {
      drainNow: async (opts?: unknown) => {
        drainCalls.push(opts)
        if (throwNext) throw new Error('wire down')
        return { drained: 0, duplicates: 0, deferred: 0, rejected: [], batchesSent: 0, replayedBatches: 0 }
      },
      get busy() {
        return busy
      },
      startPeriodic() {},
      stopPeriodic() {},
    }
    const controller = new TadaElectronController({
      localStore,
      tadaStore: {} as never,
      cachedStore: { writes: 0 } as never,
      registry: { resolveInstance: async () => null } as never,
      credentials: { backendName: () => 'test' } as never,
      enrollment: {} as never,
      getCoreClient: () => null,
      drainClient: drainClient as never,
      notifications: { start() {}, stop() {}, getStatus: async () => ({}), setEnabled: async () => {}, sweepNow: async () => ({ fired: 0, retracted: 0 }), getActiveTags: () => [] } as never,
      ticktick: { run: async () => ({}) } as never,
      drainIntervalMs: 0,
      redrainQueue: queue,
    })
    await controller.prepare()
    controller.drainNowNonBlocking()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(drainCalls.length, 1)
    const fed = drainCalls[0] as { amends?: Array<{ internal_uuid: string }>; retires?: Array<{ internal_uuid: string }> }
    assert.deepEqual(fed.amends?.map((a) => a.internal_uuid), ['amend-1'])
    assert.deepEqual(fed.retires?.map((r) => r.internal_uuid), ['retire-1'])
    assert.equal(queue.size, 0, 'consumed on a successful run')
    // durability: the successful run SETTLED the batch — the file cleared
    const settled = new RedrainAmendQueue({ localStore, appId: 'tada' })
    assert.equal(await settled.load(), 0, 'a successful run removes the batch from the file')

    // a thrown run restores BOTH kinds
    throwNext = true
    await localStore.recordRemap({ 'retire-2': 'core_r2' })
    await queue.push({ internal_uuid: 'retire-2', type: 'Task', client_updated_at: '2026-03-05T10:00:00.000Z' })
    controller.drainNowNonBlocking()
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(queue.size >= 1, 'the thrown run restored its entries')
    const restored = await queue.takeAll()
    assert.equal(restored.retires.some((r) => r.internal_uuid === 'retire-2'), true)

    // a run owned by another trigger (busy): the batch is taken, the run
    // is only JOINED — it never carried the batch, so the entries come
    // back instead of being settled off the file undrained
    throwNext = false
    busy = true
    await localStore.recordRemap({ 'retire-3': 'core_r3' })
    await queue.push({ internal_uuid: 'retire-3', type: 'Task', client_updated_at: '2026-03-05T11:00:00.000Z' })
    const callsBefore = drainCalls.length
    controller.drainNowNonBlocking()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(drainCalls.length, callsBefore + 1, 'the joined run still went out')
    const reloaded = new RedrainAmendQueue({ localStore, appId: 'tada' })
    await reloaded.load()
    const reread = await reloaded.takeAll()
    assert.equal(
      reread.retires.some((r) => r.internal_uuid === 'retire-3'),
      true,
      'a joined run restores the batch instead of settling it',
    )
  } finally {
    await tmp.cleanup()
  }
})

// ============================================================================
// drainNow wire order — fact BEFORE retire (the conversion ordering contract)
// ============================================================================

test('drainNow wire order: the Event+Note facts precede the conversion retire', async () => {
  const tmp = await makeTempRoot('tada-conv-wire-')
  const server = await startMockServer()
  try {
    const uid = makeUid()
    await writeDrainedFixture(tmp.root, uid, {
      raw: { notes: 'finished via the desktop lane' },
    })
    const { store, localStore, queue } = await makePostFlipStore(tmp.root)
    await dispatch(store, { op: 'done', args: { ref: uid } }, CTX)
    const batch = await queue.takeAll()
    assert.equal(batch.retires.length, 1)

    server.setHandler(
      drainHandler({
        [uid]: `core_${uid.slice(0, 8)}`,
        [`${uid}::${TODAY}`]: 'soil_event1',
        [`${uid}::${TODAY}::note`]: 'soil_note1',
      }),
    )
    const client = new DrainClient({
      store: localStore,
      appId: 'tada',
      deviceLabel: 'test-laptop',
      getConnection: async () => server.url,
      getApiKey: async () => 'mgk_test_key',
      fetch: globalThis.fetch,
      factSource: new SnapshotFactFeeder({ localStore, appId: 'tada' }),
    })
    const summary = await client.drainNow({ retires: batch.retires })
    assert.equal(summary.rejected.length, 0, JSON.stringify(summary.rejected))
    assert.equal(summary.drained, 3, 'Event + Note + retire all mapped')

    const drainPosts = server.requests.filter((r) => r.url === '/mg/drain')
    assert.ok(drainPosts.length >= 1)
    const records = drainPosts.flatMap((r) => (r.body as { records: Array<{ op: string; internal_uuid: string; type: string }> }).records)
    const retireIdx = records.findIndex((rec) => rec.op === 'retire')
    assert.ok(retireIdx >= 0, 'the retire hit the wire')
    assert.equal(records[retireIdx].type, 'Task')
    assert.deepEqual(records[retireIdx].payload, {}, 'empty forget payload')
    // every fact record precedes the retire — task.yaml RESOLUTION ordering
    for (const [i, rec] of records.entries()) {
      if (rec.op === 'create') {
        assert.ok(i < retireIdx, `fact ${rec.internal_uuid} must precede the retire`)
      }
    }
    const todayEvent = records.find((rec) => rec.internal_uuid === `${uid}::${TODAY}`)
    assert.ok(todayEvent, 'the done-day Event fact drained')
    const todayNote = records.find((rec) => rec.internal_uuid === `${uid}::${TODAY}::note`)
    assert.ok(todayNote, 'the done-day Note fact drained')
  } finally {
    await server.close()
    await tmp.cleanup()
  }
})
