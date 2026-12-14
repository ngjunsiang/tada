/**
 * Migration + verifier tests (recipe §1–§5): synthetic legacy store covering
 * all 9 spot-check categories, exclusion of vapid/subscriptions, source
 * immutability, idempotent re-run, aliasing refusal, round-trip identity,
 * CLI exit codes (0 valid / non-zero tampered).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { promises as fsp } from 'node:fs'
import * as path from 'node:path'

import {
  assertNoPathAliasing,
  computeDirectoryManifest,
  migrateLegacyTadaStore,
  verifyTadaMigration,
  MigrationError,
} from '../src/migrate.js'
import { makeTempRoot, makeUid, writeLegacyJson } from './helpers.js'

const execFile = promisify(execFileCb)
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')
const VERIFY_CLI = path.join(REPO_ROOT, 'scripts', 'verify-tada-migration.mjs')
const MIGRATE_CLI = path.join(REPO_ROOT, 'scripts', 'migrate-tada-store.mjs')

interface LegacyFixture {
  root: string
  uids: Record<string, string>
}

/** Build a synthetic legacy store covering spot-check categories (a)–(i). */
async function makeLegacyStore(base: string): Promise<LegacyFixture> {
  const root = path.join(base, 'legacy')
  const u: Record<string, string> = {
    floating: makeUid(),
    scheduled: makeUid(),
    occurrence: makeUid(),
    event: makeUid(),
    cancelled: makeUid(),
    ticktick: makeUid(),
    chain: makeUid(),
    template: makeUid(),
  }
  await writeLegacyJson(path.join(root, 'items', `${u.floating}.json`), {
    uid: u.floating, kind: 'task', title: 'floating task', timeZone: 'Asia/Singapore',
    status: 'confirmed', tags: ['home'], refs: [], recoveries: [], reschedules: [],
    createdAt: '2026-01-02T08:00', updatedAt: '2026-01-02T08:00',
  })
  await writeLegacyJson(path.join(root, 'items', `${u.scheduled}.json`), {
    uid: u.scheduled, kind: 'task', title: 'scheduled with notify', start: '2026-03-04T09:30',
    duration: 'PT1H', timeZone: 'Asia/Singapore', status: 'confirmed', notify: true,
    appearAfter: '2026-03-01', focus: true, notes: 'n', tags: [], refs: [],
    recoveries: [{ date: '2026-03-04', scheduledStart: '2026-03-04T09:30' }],
    reschedules: [{ from: '2026-03-04T09:30', to: '2026-03-05T10:00', at: '2026-03-04T12:00' }],
    completedAt: '2026-03-05T10:05', createdAt: '2026-03-01T07:00', updatedAt: '2026-03-05T10:05',
  })
  await writeLegacyJson(path.join(root, 'items', `${u.occurrence}.json`), {
    uid: u.occurrence, kind: 'task', title: 'series occurrence', start: '2026-03-10T06:00',
    duration: 'PT30M', timeZone: 'Asia/Singapore', status: 'confirmed', tags: ['morning'],
    refs: [], recoveries: [], reschedules: [], recurrenceOf: u.template,
    completedAt: '2026-03-10T06:40', createdAt: '2026-03-10T06:00', updatedAt: '2026-03-10T06:40',
  })
  await writeLegacyJson(path.join(root, 'items', `${u.event}.json`), {
    uid: u.event, kind: 'event', title: 'dentist', start: '2026-04-01T14:00', duration: 'PT1H',
    timeZone: 'Asia/Singapore', status: 'confirmed', tags: [], refs: [], recoveries: [],
    reschedules: [], createdAt: '2026-03-20T09:00', updatedAt: '2026-03-20T09:00',
  })
  await writeLegacyJson(path.join(root, 'items', `${u.cancelled}.json`), {
    uid: u.cancelled, kind: 'task', title: 'cancelled thing', timeZone: 'Asia/Singapore',
    status: 'cancelled', tags: [], refs: [], recoveries: [], reschedules: [],
    createdAt: '2026-02-02T08:00', updatedAt: '2026-02-03T08:00',
  })
  await writeLegacyJson(path.join(root, 'items', `${u.ticktick}.json`), {
    uid: u.ticktick, kind: 'task', title: 'from ticktick', notes: '- bullet one',
    timeZone: 'Asia/Singapore', status: 'confirmed', source: 'ticktick', tags: ['Inbox'],
    refs: [], recoveries: [], reschedules: [], notify: true, start: '2026-05-01T08:00',
    duration: 'PT1H', createdAt: '2020-01-09T18:26', updatedAt: '2026-05-01T09:00',
  })
  // pre-schema item WITHOUT defaulted keys
  await writeLegacyJson(path.join(root, 'items', `${u.chain}.json`), {
    uid: u.chain, kind: 'task', title: 'follow-on task', timeZone: 'Asia/Singapore',
    status: 'confirmed', followedFrom: u.scheduled,
    createdAt: '2026-03-06T08:00', updatedAt: '2026-03-06T08:00',
  })
  await writeLegacyJson(path.join(root, 'series', `${u.template}.json`), {
    uid: u.template, kind: 'task', title: 'morning stretch', recurrenceRule: 'FREQ=DAILY',
    start: '2026-03-10T06:00', duration: 'PT30M', timeZone: 'Asia/Singapore',
    status: 'confirmed', tags: ['morning'], refs: [], recoveries: [], reschedules: [],
    notify: true, createdAt: '2026-03-01T06:00', updatedAt: '2026-03-01T06:00',
  })
  await writeLegacyJson(path.join(root, 'snapshots', '2026-03-04.json'), {
    date: '2026-03-04', timeZone: 'Asia/Singapore',
    entries: [{ uid: u.scheduled, kind: 'task', title: 'scheduled with notify', start: '2026-03-04T09:30', duration: 'PT1H', outcome: 'done', at: '2026-03-05T10:05', tags: [] }],
  })
  await writeLegacyJson(path.join(root, 'snapshots', '2026-03-10.json'), {
    date: '2026-03-10', timeZone: 'Asia/Singapore',
    entries: [{ uid: u.occurrence, kind: 'task', title: 'series occurrence', start: '2026-03-10T06:00', duration: 'PT30M', outcome: 'done', at: '2026-03-10T06:40', tags: ['morning'] }],
  })
  await writeLegacyJson(path.join(root, 'applied-ops.json'), {
    version: 1,
    entries: {
      'op-1': { at: 1700000000000, result: { type: 'item' } },
      'op-2': { at: 1700000001000, result: { type: 'done' } },
    },
  })
  await writeLegacyJson(path.join(root, 'notify', 'state.json'), {
    [`series|${u.template}|2026-03-10T06:00`]: {
      sentAt: '2026-03-10T05:59', retractedAt: '2026-03-10T07:00',
      retractTriedAt: '2026-03-10T07:00', retractAttempts: 1,
    },
  })
  await writeLegacyJson(path.join(root, 'notify', 'vapid.json'), { publicKey: 'PUB', privateKey: 'PRIV' })
  await writeLegacyJson(path.join(root, 'notify', 'subscriptions.json'), [
    { endpoint: 'https://push.example/1', keys: { p256dh: 'a', auth: 'b' } },
  ])
  await writeLegacyJson(path.join(root, 'import', 'ticktick-map.json'), {
    generatedAt: '2026-10-10T14:42:52.000Z', source: 'ticktick',
    open: { 'tt-1': { uid: u.floating, type: 'item' }, 'tt-2': { uid: u.template, type: 'template' } },
    completed: { 'tt-9|x': u.scheduled },
    sync: { lastSuccess: '2026-10-10T14:42:52Z' },
  })
  await fsp.mkdir(path.join(root, 'import'), { recursive: true })
  await fsp.writeFile(
    path.join(root, 'import', 'sync-log.jsonl'),
    `${JSON.stringify({ ts: '2026-10-11T01:30:00Z', pushed: 1, added: 2, warnings: [] })}\n${JSON.stringify({ ts: '2026-10-12T01:30:00Z', pushed: 0, added: 0, warnings: ['cap'] })}\n`,
    'utf8',
  )
  return { root, uids: u }
}

test('migration migrates every row; verifier passes ALL invariants incl. (a)–(i) + projection', async () => {
  const tmp = await makeTempRoot()
  try {
    const legacy = await makeLegacyStore(tmp.root)
    const target = path.join(tmp.root, 'target')
    const report = await migrateLegacyTadaStore({ sourceDir: legacy.root, targetDir: target })
    assert.equal(report.preSourceManifestHash, report.postSourceManifestHash, 'source untouched')
    assert.equal(report.counts.items.source, 7)
    assert.equal(report.counts.series.source, 1)
    assert.equal(report.counts.snapshots.source, 2)
    assert.deepEqual(report.excludedPresentInSource, ['notify/vapid.json', 'notify/subscriptions.json'])

    const verify = await verifyTadaMigration({ sourceDir: legacy.root, targetDir: target })
    const failures = [
      ...verify.invariants.filter((i) => !i.pass).map((i) => i.id),
      ...verify.spotChecks.filter((s) => !s.pass).map((s) => s.id),
    ]
    assert.deepEqual(failures, [], `all invariants + spot-checks pass; failures: ${JSON.stringify(verify.mismatches)}`)
    assert.equal(verify.ok, true)
    // every spot-check category located concretely
    for (const id of ['spot_a', 'spot_b', 'spot_c', 'spot_d', 'spot_e', 'spot_f', 'spot_g', 'spot_h', 'spot_i']) {
      const spot = verify.spotChecks.find((s) => s.id === id)
      assert.ok(spot?.present, `${id} present`)
      assert.ok(spot?.pass, `${id} passes`)
      assert.ok(spot?.sourceSha256 && spot.sourceSha256 === spot.reconstructedSha256, `${id} hashes match`)
    }
    // spot_g located (fixture carries a followedFrom item)
    assert.ok(verify.spotChecks.find((s) => s.id === 'spot_g')?.uid)
  } finally {
    await tmp.cleanup()
  }
})

test('idempotent re-run: migrated 0, skipped total; target manifest identical', async () => {
  const tmp = await makeTempRoot()
  try {
    const legacy = await makeLegacyStore(tmp.root)
    const target = path.join(tmp.root, 'target')
    const first = await migrateLegacyTadaStore({ sourceDir: legacy.root, targetDir: target })
    const targetManifest1 = (await computeDirectoryManifest(target)).digest

    const second = await migrateLegacyTadaStore({ sourceDir: legacy.root, targetDir: target })
    assert.equal(second.migrated, 0, 're-run migrates nothing')
    assert.equal(second.skipped, first.migrated, 're-run skips exactly what run 1 migrated')
    const targetManifest2 = (await computeDirectoryManifest(target)).digest
    assert.equal(targetManifest1, targetManifest2, 'target manifest hash identical across re-runs')

    const verify = await verifyTadaMigration({ sourceDir: legacy.root, targetDir: target })
    assert.equal(verify.ok, true)
  } finally {
    await tmp.cleanup()
  }
})

test('exclusions: vapid/subscriptions never copied into the target', async () => {
  const tmp = await makeTempRoot()
  try {
    const legacy = await makeLegacyStore(tmp.root)
    const target = path.join(tmp.root, 'target')
    await migrateLegacyTadaStore({ sourceDir: legacy.root, targetDir: target })
    await assert.rejects(
      () => fsp.access(path.join(target, 'notify', 'vapid.json')),
      'notify/vapid.json absent from target',
    )
    await assert.rejects(
      () => fsp.access(path.join(target, 'app_local', 'notify', 'vapid.json')),
      'app_local/notify/vapid.json absent from target',
    )
    await assert.rejects(
      () => fsp.access(path.join(target, 'app_local', 'notify', 'subscriptions.json')),
      'subscriptions absent from target',
    )
  } finally {
    await tmp.cleanup()
  }
})

test('tampered target fails the verifier (round-trip + content identity)', async () => {
  const tmp = await makeTempRoot()
  try {
    const legacy = await makeLegacyStore(tmp.root)
    const target = path.join(tmp.root, 'target')
    await migrateLegacyTadaStore({ sourceDir: legacy.root, targetDir: target })
    // Tamper an entity's app_local (lossless carrier)
    const legacyUids = (await fsp.readdir(path.join(target, 'entities', 'Task'))).filter((n) => n.endsWith('.json'))
    const victim = path.join(target, 'entities', 'Task', legacyUids[0])
    const entity = JSON.parse(await fsp.readFile(victim, 'utf8'))
    entity.payload.app_local.raw.title = 'TAMPERED'
    await fsp.writeFile(victim, JSON.stringify(entity))
    const verify = await verifyTadaMigration({ sourceDir: legacy.root, targetDir: target })
    assert.equal(verify.ok, false, 'verifier detects the tamper')
    assert.ok(
      verify.invariants.find((i) => i.id === 'roundtrip_full_corpus')?.pass === false,
      'round-trip invariant fails on tampered entity',
    )
    // CLI exits non-zero on the tampered target
    const cli = await execFile(process.execPath, [VERIFY_CLI, '--source', legacy.root, '--target', target])
      .then(
        (v) => ({ code: 0, stdout: v.stdout }),
        (e) => ({ code: e.code as number, stdout: e.stdout as string }),
      )
    assert.notEqual(cli.code, 0, 'CLI exit non-zero on tampered target')
    assert.match(cli.stdout, /RESULT: FAILED/)
  } finally {
    await tmp.cleanup()
  }
})

test('CLI exit codes: 0 on a valid migration, JSON mode reports ok', async () => {
  const tmp = await makeTempRoot()
  try {
    const legacy = await makeLegacyStore(tmp.root)
    const target = path.join(tmp.root, 'target')
    const migrate = await execFile(process.execPath, [MIGRATE_CLI, '--source', legacy.root, '--target', target])
    assert.equal(migrate.exitCode ?? 0, 0)
    const verify = await execFile(process.execPath, [
      VERIFY_CLI, '--source', legacy.root, '--target', target, '--json',
    ])
    assert.equal(verify.exitCode ?? 0, 0)
    const parsed = JSON.parse(verify.stdout) as { ok: boolean; invariants: unknown[]; spotChecks: unknown[] }
    assert.equal(parsed.ok, true)
    assert.ok(parsed.invariants.length >= 14)
    assert.equal(parsed.spotChecks.length, 9)
  } finally {
    await tmp.cleanup()
  }
})

test('path aliasing refused: equal, source inside target, target inside source', async () => {
  const tmp = await makeTempRoot()
  try {
    assert.throws(() => assertNoPathAliasing(tmp.root, tmp.root), MigrationError)
    const nestedSource = path.join(tmp.root, 'src')
    await fsp.mkdir(nestedSource, { recursive: true })
    assert.throws(
      () => assertNoPathAliasing(nestedSource, path.join(nestedSource, 'target')),
      /nest/,
      'target inside source refused',
    )
    assert.throws(
      () => assertNoPathAliasing(nestedSource, tmp.root),
      /nest|same/,
      'source inside target refused',
    )
  } finally {
    await tmp.cleanup()
  }
})

test('migration refuses a missing source', async () => {
  const tmp = await makeTempRoot()
  try {
    await assert.rejects(
      () =>
        migrateLegacyTadaStore({
          sourceDir: path.join(tmp.root, 'nope'),
          targetDir: path.join(tmp.root, 'target'),
        }),
      (err: unknown) => (err as MigrationError).code === 'source_missing',
    )
  } finally {
    await tmp.cleanup()
  }
})
