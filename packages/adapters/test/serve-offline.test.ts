import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test, after } from 'node:test'

// The server resolves the store via TADA_HOME at open() time — point it at a
// fresh temp dir before importing anything that touches it.
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-offline-serve-test-'))
process.env.TADA_HOME = dir

const { startServe } = await import('../src/serve.js')

// Minimal fake bundle so static serving is exercisable.
const fakeDist = path.join(dir, 'webdist')
await fs.mkdir(fakeDist, { recursive: true })
await fs.writeFile(path.join(fakeDist, 'index.html'), '<!doctype html><title>tada</title>', 'utf8')

const srv = await startServe({ port: 0, webDist: fakeDist })
const base = `http://127.0.0.1:${srv.port}`

after(async () => {
  await srv.close()
  await fs.rm(dir, { recursive: true, force: true })
})

const postCmd = async (body: unknown) =>
  fetch(`${base}/cmd`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

test('opId idempotency: a retried mutation returns the cached result without re-applying', async () => {
  const opId = '01a00000-0000-7e6f-8000-00000000op01'.replace('op01', '0a01')
  const first = await postCmd({ op: 'add', args: { title: 'idempotent task' }, opId })
  assert.equal(first.status, 200)
  const firstBody = (await first.json()) as { ok: boolean; result: { type: string; item: { uid: string } } }
  assert.equal(firstBody.ok, true)
  const uid = firstBody.result.item.uid

  // the retry (as an outbox replay would send it) must NOT create a duplicate
  const retry = await postCmd({ op: 'add', args: { title: 'idempotent task' }, opId })
  assert.equal(retry.status, 200)
  const retryBody = (await retry.json()) as { ok: boolean; result: { item: { uid: string } } }
  assert.equal(retryBody.result.item.uid, uid, 'cached result came back')

  // exactly one item exists
  const list = await postCmd({ op: 'list', args: { floating: true } })
  const listBody = (await list.json()) as { result: { items: { uid: string }[] } }
  assert.equal(listBody.result.items.filter((i) => i.uid === uid).length, 1)
})

test('opId is validated and errors are never cached', async () => {
  const bad = await postCmd({ op: 'add', args: { title: 'x' }, opId: '' })
  assert.equal(bad.status, 400)
  const bad2 = await postCmd({ op: 'add', args: { title: 'x' }, opId: 42 })
  assert.equal(bad2.status, 400)

  // a failing op with an opId must not poison retries: fix the payload, retry lands
  const opId = '01a00000-0000-7e6f-8000-0000000000b2'
  const failing = await postCmd({ op: 'add', args: { title: '' }, opId })
  assert.equal(failing.status, 400)
  const ok = await postCmd({ op: 'add', args: { title: 'works now' }, opId })
  assert.equal(ok.status, 200)
})

test('client-supplied uid: offline-created items keep a stable uid; duplicates conflict', async () => {
  const uid = '01a99999-1111-7e6f-8000-00000000cafe'
  const add = await postCmd({ op: 'add', args: { uid, title: 'offline-created' } })
  assert.equal(add.status, 200)
  const addBody = (await add.json()) as { result: { item: { uid: string } } }
  assert.equal(addBody.result.item.uid, uid)

  // same uid again → conflict (the outbox would never send this, but the server guards)
  const dup = await postCmd({ op: 'add', args: { uid, title: 'offline duplicate' } })
  assert.equal(dup.status, 409)
  assert.equal(((await dup.json()) as { code: string }).code, 'conflict')

  // invalid uid rejected
  const invalid = await postCmd({ op: 'add', args: { uid: 'not-a-uuid', title: 'x' } })
  assert.equal(invalid.status, 400)

  // a series template accepts a client uid too
  const tuid = '01a99999-2222-7e6f-8000-00000000cafe'
  const series = await postCmd({ op: 'add', args: { uid: tuid, title: 'offline series', rrule: 'FREQ=DAILY' } })
  assert.equal(series.status, 200)
  assert.equal(((await series.json()) as { result: { item: { uid: string } } }).result.item.uid, tuid)

  // the offline-created item edits + completes by its stable uid
  const done = await postCmd({ op: 'done', args: { ref: uid } })
  assert.equal(done.status, 200)
})

test('done with a client uid materializes the occurrence under that uid', async () => {
  const tuid = '01a99999-3333-7e6f-8000-00000000cafe'
  await postCmd({ op: 'add', args: { uid: tuid, title: 'offline occurrence series', rrule: 'FREQ=DAILY', start: '2030-01-01T09:00' } })
  const ouid = '01a99999-4444-7e6f-8000-00000000cafe'
  const done = await postCmd({ op: 'done', args: { ref: `${tuid}@2030-01-01T09:00`, uid: ouid } })
  assert.equal(done.status, 200)
  const body = (await done.json()) as { result: { type: string; item: { uid: string }; materialized: boolean } }
  assert.equal(body.result.type, 'done')
  assert.equal(body.result.materialized, true)
  assert.equal(body.result.item.uid, ouid)
})

test('sync.pull: initial full payload then incremental deltas over HTTP', async () => {
  const seed = await postCmd({ op: 'add', args: { title: 'pull seed' } })
  const seedBody = (await seed.json()) as { result: { item: { uid: string } } }

  const full = await postCmd({ op: 'sync.pull', args: {} })
  assert.equal(full.status, 200)
  const fullBody = (await full.json()) as {
    ok: boolean
    result: { type: string; full: boolean; dbEpoch: string; syncCursor: number; items: { uid: string }[]; series: unknown[]; snapshots: unknown[]; zone: string }
  }
  assert.equal(fullBody.ok, true)
  assert.equal(fullBody.result.type, 'sync')
  assert.equal(fullBody.result.full, true)
  assert.ok(fullBody.result.items.some((i) => i.uid === seedBody.result.item.uid))
  const { dbEpoch, syncCursor } = fullBody.result

  // no changes → empty incremental delta
  const empty = await postCmd({ op: 'sync.pull', args: { cursor: syncCursor, dbEpoch } })
  const emptyBody = (await empty.json()) as { result: { full: boolean; items: unknown[]; series: unknown[]; snapshots: unknown[]; deletedItems: string[]; deletedSeries: string[] } }
  assert.equal(emptyBody.result.full, false)
  assert.deepEqual(emptyBody.result.items, [])
  assert.deepEqual(emptyBody.result.deletedItems, [])

  // mutate + create → delta carries both; then /reload resets the epoch
  await postCmd({ op: 'edit', args: { ref: seedBody.result.item.uid, notes: 'changed after cursor' } })
  const added = await postCmd({ op: 'add', args: { title: 'pull second' } })
  const addedBody = (await added.json()) as { result: { item: { uid: string } } }

  const delta = await postCmd({ op: 'sync.pull', args: { cursor: syncCursor, dbEpoch } })
  const deltaBody = (await delta.json()) as { result: { full: boolean; items: { uid: string; notes?: string }[] } }
  assert.equal(deltaBody.result.full, false)
  assert.deepEqual(deltaBody.result.items.map((i) => i.uid).sort(), [seedBody.result.item.uid, addedBody.result.item.uid].sort())
  assert.equal(deltaBody.result.items.find((i) => i.uid === seedBody.result.item.uid)?.notes, 'changed after cursor')

  // out-of-band change (/reload) resets the epoch → full snapshot for old cursors
  await fetch(`${base}/reload`, { method: 'POST' })
  const stale = await postCmd({ op: 'sync.pull', args: { cursor: syncCursor, dbEpoch } })
  const staleBody = (await stale.json()) as { result: { full: boolean; dbEpoch: string } }
  assert.equal(staleBody.result.full, true)
  assert.notEqual(staleBody.result.dbEpoch, dbEpoch)
})

test('sync.pull rejects unknown shapes at the wire (non-integer cursor falls back to full)', async () => {
  const res = await postCmd({ op: 'sync.pull', args: { cursor: 'not-a-number', dbEpoch: 'whatever' } })
  assert.equal(res.status, 200)
  const body = (await res.json()) as { result: { full: boolean } }
  assert.equal(body.result.full, true)
})
