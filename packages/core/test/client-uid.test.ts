import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InMemoryStore, dispatch, newUid, type Ctx, type Item } from '@tada/core'
import { handleAdd, handleDone, handleFollowon } from '../src/commands/items.js'

const CTX: Ctx = { zone: 'Asia/Singapore', now: '2026-10-12T08:00' }

function store(): InMemoryStore {
  return new InMemoryStore()
}

async function seedFloating(title: string): Promise<Item> {
  const s = store()
  return { store: s, item: await handleAdd(s, { op: 'add', args: { title } }, CTX) }
}

test('add accepts a client uid: the offline-created item keeps it across edits and done', async () => {
  const s = store()
  const uid = newUid()
  const item = await handleAdd(s, { op: 'add', args: { uid, title: 'offline first' } }, CTX)
  assert.equal(item.uid, uid)

  // offline edits ride the same stable uid (the outbox refs it)
  const shown = await s.getItem(uid)
  assert.equal(shown?.title, 'offline first')

  // a second op with the same uid conflicts — the server guard for duplicate replays
  await assert.rejects(handleAdd(s, { op: 'add', args: { uid, title: 'again' } }, CTX), /already exists/)
})

test('add rejects malformed client uids', async () => {
  const s = store()
  await assert.rejects(handleAdd(s, { op: 'add', args: { uid: 'garbage', title: 'x' } }, CTX), /valid UUID/)
  // server-minted behavior unchanged
  const auto = await handleAdd(s, { op: 'add', args: { title: 'auto' } }, CTX)
  assert.match(auto.uid, /^[0-9a-f-]{36}$/)
})

test('series creation accepts a client uid; followon insert threads one through', async () => {
  const s = store()
  const tuid = newUid()
  const template = await handleAdd(s, { op: 'add', args: { uid: tuid, title: 'offline series', rrule: 'FREQ=DAILY' } }, CTX)
  assert.equal(template.uid, tuid)
  assert.ok(template.recurrenceRule)

  const s2 = store()
  const pred = await handleAdd(s2, { op: 'add', args: { title: 'predecessor' } }, CTX)
  const succ = await handleAdd(s2, { op: 'add', args: { title: 'successor' } }, CTX)
  // insert-between needs an existing link: attach succ → pred first
  await handleFollowon(s2, { op: 'followon', args: { ref: succ.uid, after: pred.uid } }, CTX)
  const fuid = newUid()
  const created = await handleFollowon(
    s2,
    { op: 'followon', args: { ref: succ.uid, insert: 'mid step', uid: fuid } },
    CTX,
  )
  assert.equal(created.uid, fuid)
})

test('done materializes an occurrence under the requested uid', async () => {
  const s = store()
  const tuid = newUid()
  await handleAdd(s, { op: 'add', args: { uid: tuid, title: 'series', rrule: 'FREQ=DAILY', start: '2030-01-01T09:00' } }, CTX)
  const ouid = newUid()
  const r = await handleDone(s, { op: 'done', args: { ref: `${tuid}@2030-01-01T09:00`, uid: ouid } }, CTX)
  assert.equal(r.materialized, true)
  assert.equal(r.item.uid, ouid)
  assert.equal(r.item.recurrenceOf, tuid)

  // collision guard: the same uid cannot materialize twice
  await assert.rejects(
    handleDone(s, { op: 'done', args: { ref: `${tuid}@2030-01-02T09:00`, uid: ouid } }, CTX),
    /already exists/,
  )
})
