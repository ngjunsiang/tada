import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { InMemoryStore, newUid, type CommandResult } from '@tada/core'
import { AppliedOpsLog, APPLIED_OPS_TTL_MS } from '../src/applied-ops.js'

function itemResult(uid: string): CommandResult {
  return { type: 'item', item: { uid } } as unknown as CommandResult
}

test('run executes once and replays the exact cached result on retry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-applied-test-'))
  try {
    const log = await AppliedOpsLog.open(dir)
    let calls = 0
    const opId = newUid()
    const first = await log.run(opId, async () => {
      calls++
      return itemResult('u1')
    })
    assert.equal(calls, 1)
    assert.equal(first.replayed, false)
    assert.equal((first.result as { item: { uid: string } }).item.uid, 'u1')

    // retry with the same opId: no re-execution, byte-identical result
    const second = await log.run(opId, async () => {
      calls++
      return itemResult('DIFFERENT')
    })
    assert.equal(calls, 1, 'mutation re-applied on retry')
    assert.equal(second.replayed, true)
    assert.deepEqual(second.result, first.result)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('the log persists across reopen and prunes entries older than 30 days', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-applied-test-'))
  try {
    const now = 1_700_000_000_000
    const log = await AppliedOpsLog.open(dir, now)
    await log.record('fresh-op', itemResult('fresh'), now)
    await log.record('stale-op', itemResult('stale'), now, now - APPLIED_OPS_TTL_MS - 1000)
    assert.equal(log.size, 1, 'stale entry pruned on record')

    // fresh survives a reopen; stale never comes back (synthetic clock passed through)
    const reopened = await AppliedOpsLog.open(dir, now + 1000)
    assert.notEqual(reopened.get('fresh-op', now + 1000), null)
    assert.equal(reopened.get('stale-op', now + 1000), null)

    // aging past the TTL evicts on read too
    const laterAt = now + APPLIED_OPS_TTL_MS + 5000
    const later = await AppliedOpsLog.open(dir, laterAt)
    assert.equal(later.get('fresh-op', laterAt), null)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('concurrent runs with one opId share a single execution', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-applied-test-'))
  try {
    const log = await AppliedOpsLog.open(dir)
    let calls = 0
    const opId = newUid()
    const [a, b] = await Promise.all([
      log.run(opId, async () => {
        calls++
        await new Promise((r) => setTimeout(r, 20))
        return itemResult('shared')
      }),
      log.run(opId, async () => {
        calls++
        return itemResult('other')
      }),
    ])
    assert.equal(calls, 1, 'concurrent duplicate executed twice')
    assert.deepEqual(a.result, b.result)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('failed executions are not cached — the caller can retry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-applied-test-'))
  try {
    const log = await AppliedOpsLog.open(dir)
    const opId = newUid()
    await assert.rejects(
      log.run(opId, async () => {
        throw new Error('transient')
      }),
      /transient/,
    )
    let calls = 0
    const retry = await log.run(opId, async () => {
      calls++
      return itemResult('recovered')
    })
    assert.equal(calls, 1)
    assert.equal(retry.replayed, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

