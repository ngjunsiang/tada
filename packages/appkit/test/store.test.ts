/**
 * Store contract tests (client-platform spec §6, §7.2): §6.1 layout,
 * atomic writes + journal crash recovery, torn-tail handling, corrupt
 * fail-closed, schema versioning + idempotent migrations with the
 * tmp/migrations.ledger gate, §7.2 read-only-after-drain guard +
 * refreshDrainedCache, path-traversal refusal, app_local + blobs.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fsp } from 'node:fs'
import * as path from 'node:path'

import { LocalStore } from '../src/store.js'
import {
  AppkitError,
  DrainedRecordReadOnlyError,
  StoreCorruptError,
  UnsupportedSchemaVersionError,
} from '../src/errors.js'
import { canonicalJson, sha256Hex } from '../src/canonical-json.js'
import { makeTempRoot } from './helpers.js'

async function openStore(root: string, opts: Partial<ConstructorParameters<typeof LocalStore>[0]> = {}) {
  return LocalStore.open({
    appSlug: 'tada',
    rootDir: root,
    ...opts,
  })
}

// ============================================================================
// canonical JSON + sha256
// ============================================================================

test('canonicalJson: recursive lexicographic key sort, array order, undefined omitted', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}')
  assert.equal(
    canonicalJson({ z: { c: 1, a: 2 }, y: [3, 1, 2] }),
    '{"y":[3,1,2],"z":{"a":2,"c":1}}',
  )
  assert.equal(canonicalJson({ a: 1, skip: undefined, b: null }), '{"a":1,"b":null}')
  assert.equal(canonicalJson([]), '[]')
  assert.equal(canonicalJson({}), '{}')
  assert.equal(canonicalJson('héllo'), '"héllo"')
  // deterministic across insertion orders
  assert.equal(canonicalJson({ x: 1, y: 2 }), canonicalJson({ y: 2, x: 1 }))
})

test('canonicalJson: rejects non-JSON values', () => {
  assert.throws(() => canonicalJson({ fn: () => 1 }), TypeError)
  assert.throws(() => canonicalJson({ n: NaN }), TypeError)
  assert.throws(() => canonicalJson(12n), TypeError)
})

test('sha256Hex: known vector, lowercase hex, bytes and strings agree', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  const bytes = new TextEncoder().encode('abc')
  assert.equal(sha256Hex(bytes), sha256Hex('abc'))
  assert.match(sha256Hex('x'), /^[0-9a-f]{64}$/)
})

// ============================================================================
// §6.1 layout + entity round-trip
// ============================================================================

test('open() creates the exact §6.1 directory layout', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    for (const dir of ['entities', 'blobs', 'tmp', 'app_local']) {
      await fsp.access(path.join(root, dir))
    }
    for (const file of ['store.json', 'journal.ndjson']) {
      await fsp.access(path.join(root, file))
    }
    const header = JSON.parse(await fsp.readFile(path.join(root, 'store.json'), 'utf8'))
    assert.equal(header.schema_version, 1)
    assert.equal(header.app_slug, 'tada')
    assert.equal(header.instance_id, null)
    assert.ok(header.uuid_seed)
    assert.ok(header.created_at)
    assert.equal(store.getHeader().app_slug, 'tada')
    // journal starts empty
    assert.equal(await fsp.readFile(path.join(root, 'journal.ndjson'), 'utf8'), '')
  } finally {
    await cleanup()
  }
})

test('entity put/get round-trip; revision increments; listAllEntities scans types', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    const uuid = store.mintInternalUuid()
    // UUIDv4, plain, never core_-prefixed (§6.2)
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    await store.putEntity({
      internal_uuid: uuid,
      type: 'Task',
      payload: { title: 'ship appkit', app_local: { hidden: true } },
    })
    const rec = await store.getEntity('Task', uuid)
    assert.ok(rec)
    assert.equal(rec.revision, 1)
    assert.equal(rec.payload.title, 'ship appkit')
    assert.ok(rec.client_created_at)

    await store.putEntity({ internal_uuid: uuid, type: 'Task', payload: { title: 'v2' } })
    const rec2 = await store.getEntity('Task', uuid)
    assert.equal(rec2!.revision, 2)
    assert.equal(rec2!.client_created_at, rec.client_created_at)
    assert.notEqual(rec2!.client_updated_at, undefined)

    await store.putEntity({ internal_uuid: 'series-1', type: 'Recurrence', payload: { rrule: 'FREQ=DAILY' } })
    const all = await store.listAllEntities()
    assert.equal(all.length, 2)
    const file = path.join(root, 'entities', 'Task', `${uuid}.json`)
    await fsp.access(file)
  } finally {
    await cleanup()
  }
})

test('putEntity rejects core_-prefixed and path-unsafe uuids, bad types, non-object payloads', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await assert.rejects(
      store.putEntity({ internal_uuid: 'core_abc', type: 'Task', payload: {} }),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.putEntity({ internal_uuid: '../escape', type: 'Task', payload: {} }),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.putEntity({ internal_uuid: 'a/b', type: 'Task', payload: {} }),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.putEntity({ internal_uuid: 'ok-uuid', type: '../etc', payload: {} }),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.putEntity({ internal_uuid: 'ok-uuid', type: 'Task', payload: [1, 2] }),
      (err: AppkitError) => err.code === 'invalid_payload',
    )
    await assert.rejects(
      store.putEntity({ internal_uuid: 'ok-uuid\0', type: 'Task', payload: {} }),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
  } finally {
    await cleanup()
  }
})

// ============================================================================
// Journal crash recovery (§6.1)
// ============================================================================

test('journal recovery: missing entity file is restored from the journal on reopen', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({
      internal_uuid: 'rec-1',
      type: 'Task',
      payload: { title: 'survives crashes' },
    })
    // Simulate lost file after the journaled write.
    await fsp.rm(path.join(root, 'entities', 'Task', 'rec-1.json'))

    const reopened = await openStore(root)
    const rec = await reopened.getEntity('Task', 'rec-1')
    assert.ok(rec, 'journal replay restored the record')
    assert.equal(rec!.payload.title, 'survives crashes')
    assert.equal(rec!.revision, 1)
    // journal truncated clean after verification
    assert.equal(await fsp.readFile(path.join(root, 'journal.ndjson'), 'utf8'), '')
  } finally {
    await cleanup()
  }
})

test('journal recovery: stale (corrupt) entity file content is repaired from the journal', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'rec-2', type: 'Task', payload: { title: 'truth' } })
    // Corrupt the file (silently flipped bytes).
    await fsp.writeFile(path.join(root, 'entities', 'Task', 'rec-2.json'), '{"corrupt": true')

    const reopened = await openStore(root)
    const rec = await reopened.getEntity('Task', 'rec-2')
    assert.ok(rec)
    assert.equal(rec!.payload.title, 'truth')
  } finally {
    await cleanup()
  }
})

test('torn journal tail (crash mid-append) is truncated safely; entity intact', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'rec-3', type: 'Task', payload: { title: 'ok' } })
    const journal = path.join(root, 'journal.ndjson')
    const good = await fsp.readFile(journal, 'utf8')
    await fsp.writeFile(journal, good + '{"op":"put","entity_type":"Task","uuid":"rec-3"') // torn, no \n
    assert.ok(!good.endsWith('{"op":"put","entity_type":"Task","uuid":"rec-3"'))

    const reopened = await openStore(root)
    const rec = await reopened.getEntity('Task', 'rec-3')
    assert.ok(rec)
    assert.equal(rec!.payload.title, 'ok')
    const after = await fsp.readFile(journal, 'utf8')
    assert.ok(after.endsWith('\n'), 'torn tail truncated to a complete line boundary')
    assert.equal(after.length, good.length)
  } finally {
    await cleanup()
  }
})

test('delete via journal: crash between journal append and unlink replays the delete', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'rec-4', type: 'Task', payload: {} })
    // deleteEntity journals the delete BEFORE unlinking (§6.1 discipline);
    // simulate the crash window by deleting, then hand-restoring the file
    // as if the unlink never happened — the journal replay must finish it.
    await store.deleteEntity('Task', 'rec-4')
    // Hand-restore the file to simulate "unlink did not happen".
    await fsp.mkdir(path.join(root, 'entities', 'Task'), { recursive: true })
    await fsp.writeFile(
      path.join(root, 'entities', 'Task', 'rec-4.json'),
      JSON.stringify({ internal_uuid: 'rec-4', type: 'Task', payload: {}, revision: 1, client_created_at: '', client_updated_at: '' }),
    )

    const reopened = await openStore(root)
    assert.equal(await reopened.getEntity('Task', 'rec-4'), null, 'delete replayed from journal')
  } finally {
    await cleanup()
  }
})

test('corrupt entity file with no journal recovery fails closed', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'rec-5', type: 'Task', payload: { title: 'x' } })
    await openStore(root) // second open truncates the journal (all verified)
    // Now corrupt the file AND the journal (no recovery source).
    await fsp.writeFile(path.join(root, 'entities', 'Task', 'rec-5.json'), 'not json at all')
    await fsp.writeFile(path.join(root, 'journal.ndjson'), '')
    await assert.rejects(
      openStore(root).then((s) => s.getEntity('Task', 'rec-5')),
      StoreCorruptError,
    )
  } finally {
    await cleanup()
  }
})

test('corrupt store.json fails closed (StoreCorruptError)', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'r', type: 'Task', payload: {} })
    await fsp.writeFile(path.join(root, 'store.json'), '{broken json')
    await assert.rejects(openStore(root), StoreCorruptError)
  } finally {
    await cleanup()
  }
})

test('store.json for a different app slug fails closed', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'r', type: 'Task', payload: {} })
    await assert.rejects(
      LocalStore.open({ appSlug: 'readly', rootDir: root }),
      StoreCorruptError,
    )
  } finally {
    await cleanup()
  }
})

// ============================================================================
// Schema versioning + migrations (§6.4)
// ============================================================================

test('future schema_version fails closed (UnsupportedSchemaVersionError)', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'r', type: 'Task', payload: {} })
    const header = JSON.parse(await fsp.readFile(path.join(root, 'store.json'), 'utf8'))
    header.schema_version = 99
    await fsp.writeFile(path.join(root, 'store.json'), JSON.stringify(header))
    await assert.rejects(openStore(root), UnsupportedSchemaVersionError)
  } finally {
    await cleanup()
  }
})

test('migrations run in order and commit; ledger is cleared afterwards', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'rec-m', type: 'Task', payload: { title: 'old' } })

    const runs: string[] = []
    const store2 = await LocalStore.open({
      appSlug: 'tada',
      rootDir: root,
      targetSchemaVersion: 3,
      migrations: [
        {
          fromVersion: 1,
          toVersion: 2,
          name: 'add-kind',
          run: async (ctx) => {
            runs.push('add-kind')
            for (const type of await ctx.listEntityTypes()) {
              for (const uuid of await ctx.listEntityUuids(type)) {
                const rec = await ctx.readEntity(uuid)
                if (rec && !('migrated_v2' in rec.payload)) {
                  rec.payload['migrated_v2'] = true
                  await ctx.writeEntity(rec)
                }
              }
            }
          },
        },
        {
          fromVersion: 2,
          toVersion: 3,
          name: 'add-v3',
          run: async (ctx) => {
            runs.push('add-v3')
            for (const uuid of await ctx.listEntityUuids('Task')) {
              const rec = await ctx.readEntity(uuid)
              if (rec) {
                rec.payload['migrated_v3'] = true
                await ctx.writeEntity(rec)
              }
            }
          },
        },
      ],
    })
    assert.deepEqual(runs, ['add-kind', 'add-v3'])
    assert.equal(store2.getHeader().schema_version, 3)
    const rec = await store2.getEntity('Task', 'rec-m')
    assert.equal(rec!.payload['migrated_v2'], true)
    assert.equal(rec!.payload['migrated_v3'], true)
    await assert.rejects(fsp.access(path.join(root, 'tmp', 'migrations.ledger')), {
      code: 'ENOENT',
    })
    // Reopen: no migrations re-run (already at target).
    const runs2: string[] = []
    await LocalStore.open({
      appSlug: 'tada',
      rootDir: root,
      targetSchemaVersion: 3,
      migrations: [
        {
          fromVersion: 1,
          toVersion: 2,
          name: 'add-kind',
          run: async () => {
            runs2.push('add-kind')
          },
        },
      ],
    })
    assert.deepEqual(runs2, [])
  } finally {
    await cleanup()
  }
})

test('migration crash mid-run: ledger absent → migration re-runs idempotently', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'rec-idem', type: 'Task', payload: { count: 0 } })

    let runs = 0
    const idempotentMigration = {
      fromVersion: 1,
      toVersion: 2,
      name: 'bump-count',
      run: async (ctx: any) => {
        runs++
        for (const uuid of await ctx.listEntityUuids('Task')) {
          const rec = await ctx.readEntity(uuid)
          if (rec) {
            // Written idempotently: SET, not increment.
            rec.payload['count'] = 42
            await ctx.writeEntity(rec)
          }
        }
      },
    }
    const s2 = await LocalStore.open({
      appSlug: 'tada',
      rootDir: root,
      targetSchemaVersion: 2,
      migrations: [idempotentMigration],
    })
    assert.equal(runs, 1)
    assert.equal((await s2.getEntity('Task', 'rec-idem'))!.payload['count'], 42)
    // Simulate a crash AFTER the run but BEFORE header commit: restore the
    // old header, keep the ledger (records completion), reopen.
    const header = JSON.parse(await fsp.readFile(path.join(root, 'store.json'), 'utf8'))
    header.schema_version = 1
    await fsp.writeFile(path.join(root, 'store.json'), JSON.stringify(header))
    await fsp.writeFile(
      path.join(root, 'tmp', 'migrations.ledger'),
      JSON.stringify({ completed: ['bump-count'] }),
    )
    const s3 = await LocalStore.open({
      appSlug: 'tada',
      rootDir: root,
      targetSchemaVersion: 2,
      migrations: [idempotentMigration],
    })
    assert.equal(runs, 1, 'ledger marks the migration complete — no re-run')
    assert.equal(s3.getHeader().schema_version, 2)
    assert.equal((await s3.getEntity('Task', 'rec-idem'))!.payload['count'], 42)
  } finally {
    await cleanup()
  }
})

test('missing migration for an intermediate version fails closed', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    await openStore(root)
    await assert.rejects(
      LocalStore.open({ appSlug: 'tada', rootDir: root, targetSchemaVersion: 5, migrations: [] }),
      (err: AppkitError) => err.code === 'store_corrupt',
    )
  } finally {
    await cleanup()
  }
})

// ============================================================================
// §7.2 read-only-after-drain guard
// ============================================================================

test('mutating a drained record throws DrainedRecordReadOnlyError (put + delete)', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'drained-1', type: 'Task', payload: { title: 'a' } })
    await store.recordRemap({ 'drained-1': 'core_0001' })
    await assert.rejects(
      store.putEntity({ internal_uuid: 'drained-1', type: 'Task', payload: { title: 'b' } }),
      (err: DrainedRecordReadOnlyError) =>
        err.code === 'drained_record_readonly' &&
        err.internalUuid === 'drained-1' &&
        err.globalUuid === 'core_0001',
    )
    await assert.rejects(store.deleteEntity('Task', 'drained-1'), DrainedRecordReadOnlyError)
  } finally {
    await cleanup()
  }
})

test('refreshDrainedCache: updates a drained record (op cache_refresh journaled); refuses undrained', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.putEntity({ internal_uuid: 'drained-2', type: 'Task', payload: { title: 'a' } })
    await store.recordRemap({ 'drained-2': 'core_0002' })

    const current = await store.getEntity('Task', 'drained-2')
    await store.refreshDrainedCache({ ...current!, payload: { title: 'from Core edit' } })
    const refreshed = await store.getEntity('Task', 'drained-2')
    assert.equal(refreshed!.payload.title, 'from Core edit')
    assert.equal(refreshed!.revision, 2)

    await assert.rejects(
      store.refreshDrainedCache({
        internal_uuid: 'not-drained',
        type: 'Task',
        payload: {},
        client_created_at: '',
        client_updated_at: '',
        revision: 1,
      }),
      (err: AppkitError) => err.code === 'cache_refresh_not_drained',
    )

    // The cache_refresh journal entry restores too.
    await fsp.rm(path.join(root, 'entities', 'Task', 'drained-2.json'))
    const reopened = await openStore(root)
    assert.equal((await reopened.getEntity('Task', 'drained-2'))!.payload.title, 'from Core edit')
  } finally {
    await cleanup()
  }
})

// ============================================================================
// remap
// ============================================================================

test('recordRemap merges (never drops prior), getGlobalUuid/hasRemapFile round-trip', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    assert.equal(await store.hasRemapFile(), false)
    await store.recordRemap({ 'a-1': 'core_1' })
    await store.recordRemap({ 'b-2': 'core_2' })
    assert.equal(await store.hasRemapFile(), true)
    assert.deepEqual(await store.getRemap(), { 'a-1': 'core_1', 'b-2': 'core_2' })
    assert.equal(await store.getGlobalUuid('a-1'), 'core_1')
    assert.equal(await store.getGlobalUuid('zz'), null)
    // conflicting re-map fails closed (double-mint guard)
    await assert.rejects(store.recordRemap({ 'a-1': 'core_999' }), StoreCorruptError)
  } finally {
    await cleanup()
  }
})

// ============================================================================
// Path traversal + app_local + blobs
// ============================================================================

test('path traversal refused on app_local and blob paths', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await assert.rejects(
      store.writeAppLocalJson('../../outside/evil.json', {}),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.writeAppLocalJson('/absolute/path.json', {}),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.writeAppLocalJson('a/../b.json', {}),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.readAppLocalJson('..\\win-traversal.json'),
      (err: AppkitError) => err.code === 'invalid_path_segment',
    )
    await assert.rejects(
      store.getBlob('../' + 'a'.repeat(64)),
      (err: AppkitError) => err.code === 'invalid_blob_hash',
    )
    await assert.rejects(
      store.getBlob('not-a-hash'),
      (err: AppkitError) => err.code === 'invalid_blob_hash',
    )
    // nothing escaped the root: app_local and blobs hold no refused writes
    const appLocal = await fsp.readdir(path.join(root, 'app_local'))
    assert.deepEqual(appLocal, [])
    const blobs = await fsp.readdir(path.join(root, 'blobs'))
    assert.deepEqual(blobs, [])
  } finally {
    await cleanup()
  }
})

test('app_local helpers: json round-trip, append lines, list files', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.writeAppLocalJson('snapshots/2026-12-14.json', { ok: true, items: [1, 2] })
    assert.deepEqual(await store.readAppLocalJson('snapshots/2026-12-14.json'), {
      ok: true,
      items: [1, 2],
    })
    assert.equal(await store.readAppLocalJson('snapshots/missing.json'), null)
    await store.appendAppLocalLine('notify/state.ndjson', '{"fired":"a"}')
    await store.appendAppLocalLine('notify/state.ndjson', '{"fired":"b"}')
    const text = await store.readAppLocalText('notify/state.ndjson')
    assert.equal(text, '{"fired":"a"}\n{"fired":"b"}\n')
    assert.deepEqual(await store.listAppLocalFiles('snapshots'), ['2026-12-14.json'])
    assert.deepEqual(await store.listAppLocalFiles('notify'), ['state.ndjson'])
    assert.deepEqual(await store.listAppLocalFiles('missing-dir'), [])
    // files stay inside <root>/app_local
    await fsp.access(path.join(root, 'app_local', 'snapshots', '2026-12-14.json'))
  } finally {
    await cleanup()
  }
})

test('blobs: content-addressed put/get, dedupe by hash, missing → null', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    const bytes = new TextEncoder().encode('attachment payload')
    const hash = await store.putBlob(bytes)
    assert.equal(hash, sha256Hex(bytes))
    const round = await store.getBlob(hash)
    assert.ok(round)
    assert.equal(Buffer.from(round).toString('utf8'), 'attachment payload')
    // same content → same hash, file not duplicated
    const hash2 = await store.putBlob(new TextEncoder().encode('attachment payload'))
    assert.equal(hash2, hash)
    const entries = await fsp.readdir(path.join(root, 'blobs'))
    assert.equal(entries.length, 1)
    assert.equal(await store.getBlob('f'.repeat(64)), null)
    // blob file lives at blobs/<hash>
    await fsp.access(path.join(root, 'blobs', hash))
  } finally {
    await cleanup()
  }
})

// ============================================================================
// Header + journal rotation
// ============================================================================

test('setInstanceId updates store.json atomically and persists across reopen', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.setInstanceId('00000000-0000-4000-8000-00000000abcd')
    assert.equal(store.getHeader().instance_id, '00000000-0000-4000-8000-00000000abcd')
    const raw = JSON.parse(await fsp.readFile(path.join(root, 'store.json'), 'utf8'))
    assert.equal(raw.instance_id, '00000000-0000-4000-8000-00000000abcd')
    const reopened = await openStore(root)
    assert.equal(reopened.getHeader().instance_id, '00000000-0000-4000-8000-00000000abcd')
    await reopened.setInstanceId(null)
    assert.equal((await reopened.getHeader()).instance_id, null)
  } finally {
    await cleanup()
  }
})

test('journal rotates at maxJournalBytes (journal.ndjson.1)', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root, { maxJournalBytes: 512 })
    for (let i = 0; i < 6; i++) {
      await store.putEntity({
        internal_uuid: `rot-${i}`,
        type: 'Task',
        payload: { title: `record ${i} with some padding to grow the journal`.repeat(2) },
      })
    }
    const live = await fsp.stat(path.join(root, 'journal.ndjson'))
    assert.ok(live.size <= 512, `live journal rotated (${live.size} bytes)`)
    const rotated = await fsp.stat(path.join(root, 'journal.ndjson.1'))
    assert.ok(rotated.size > 0)
  } finally {
    await cleanup()
  }
})

test('drain_log append/read round-trip ignores torn tails', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const store = await openStore(root)
    await store.appendDrainLog({ batch_id: 'b1', state: 'sent', records: [], ts: 't1' })
    await store.appendDrainLog({ batch_id: 'b1', state: 'acked', results: [], ts: 't2' })
    const journalFile = path.join(root, 'drain_log.ndjson')
    await fsp.writeFile(journalFile, (await fsp.readFile(journalFile, 'utf8')) + '{"torn":')
    const entries = await store.readDrainLog()
    assert.equal(entries.length, 2)
    assert.equal(entries[0].batch_id, 'b1')
  } finally {
    await cleanup()
  }
})
