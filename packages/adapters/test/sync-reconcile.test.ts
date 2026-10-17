// End-to-end tests for scripts/sync-ticktick.mjs series reconciliation, run
// against a throwaway store (TADA_HOME) with a stubbed `ticktick` CLI on PATH.
// Covers the 2026-10-13 duplicate class: series completions arrive under
// per-instance TickTick ids the map can't know, so they must be matched to a
// mapped template by title and reconciled with tada's own occurrence record.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SYNC = path.join(import.meta.dirname, '../../../scripts/sync-ticktick.mjs')

const TEMPLATE_UID = '01a12762-f493-75ad-abe6-ad52632b7a35'
const OCC_UID = '01a13268-c6a7-7057-aff0-9fb1c862b650'
const TT_ID = '66bb3106c0de0531b49344aa' // open instance id mapped to the template
const INSTANCE_ID = '9f01INSTANCE01' // completed instance id — unmapped by design
const COMPLETED_TIME = '2026-10-13T01:18:00.000+0000' // 09:18 SGT, same local day

async function makeScaffold(kind: 'dedupe' | 'materialize' | 'standalone') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tada-sync-'))
  const bin = path.join(root, 'bin')
  const store = path.join(root, 'store')
  await fs.mkdir(bin, { recursive: true })
  await fs.mkdir(path.join(store, 'import'), { recursive: true })
  await fs.mkdir(path.join(store, 'items'), { recursive: true })

  const binSh = [
    '#!/bin/sh',
    'dir="$(dirname "$0")"',
    'case "$1 $2" in',
    '  "project list") cat "$dir/projects.json" ;;',
    '  "task filter") cat "$dir/open.json" ;;',
    '  "task completed") cat "$dir/completed.json" ;;',
    '  *) echo "[]" ;;',
    'esac',
  ].join('\n')
  await fs.writeFile(path.join(bin, 'ticktick'), binSh, { mode: 0o755 })
  await fs.writeFile(path.join(bin, 'projects.json'), JSON.stringify([{ id: 'p1', name: 'Home' }]))
  await fs.writeFile(
    path.join(bin, 'completed.json'),
    JSON.stringify([{ id: INSTANCE_ID, title: 'Water plants', completedTime: COMPLETED_TIME, timeZone: 'Asia/Singapore', projectId: 'p1' }]),
  )
  await fs.writeFile(
    path.join(bin, 'open.json'),
    JSON.stringify(
      kind === 'standalone'
        ? []
        : [{
            id: TT_ID,
            title: 'Water plants',
            projectId: 'p1',
            timeZone: 'Asia/Singapore',
            startDate: '2026-10-10T01:00:00.000+0000',
            repeatFlag: 'RRULE:FREQ=DAILY;INTERVAL=1',
          }],
    ),
  )

  await fs.writeFile(
    path.join(store, 'import', 'ticktick-map.json'),
    JSON.stringify({
      open: kind === 'standalone' ? {} : { [TT_ID]: { uid: TEMPLATE_UID, type: 'template' } },
      completed: {},
      sync: { lastSuccess: '2026-10-13T00:00:00Z' },
    }, null, 2),
  )

  if (kind !== 'standalone') {
    await fs.mkdir(path.join(store, 'series'), { recursive: true })
    await fs.writeFile(path.join(store, 'series', `${TEMPLATE_UID}.json`), JSON.stringify(template()))
  }
  if (kind === 'dedupe') {
    await fs.writeFile(path.join(store, 'items', `${OCC_UID}.json`), JSON.stringify(occurrence()))
  }
  return { root, store, bin }
}

function template() {
  return {
    uid: TEMPLATE_UID,
    kind: 'task',
    title: 'Water plants',
    recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
    start: '2026-10-10T09:00',
    duration: 'PT1H',
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: ['Home'],
    refs: [],
    recoveries: [],
    reschedules: [],
    source: 'ticktick',
    createdAt: '2026-10-01T08:00',
    updatedAt: '2026-10-01T08:00',
  }
}

function occurrence() {
  return {
    uid: OCC_UID,
    kind: 'task',
    title: 'Water plants',
    start: '2026-10-13T09:00',
    duration: 'PT1H',
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: ['Home'],
    refs: [],
    recoveries: [],
    reschedules: [],
    recurrenceOf: TEMPLATE_UID,
    source: 'ticktick',
    completedAt: '2026-10-13T07:18',
    createdAt: '2026-10-13T07:18',
    updatedAt: '2026-10-13T07:18',
  }
}

async function runSync(store: string, bin: string) {
  return run(process.execPath, [SYNC], {
    env: {
      ...process.env,
      TADA_HOME: store,
      TADA_SYNC_NO_PUSH: '1',
      TADA_SERVER_URL: 'http://127.0.0.1:1', // unreachable — health probe fails, no /reload
      PATH: `${bin}:${process.env.PATH}`,
    },
  })
}

const readMap = async (store: string) => JSON.parse(await fs.readFile(path.join(store, 'import', 'ticktick-map.json'), 'utf8'))

test('reconciliation: completion of an occurrence already done in tada maps instead of duplicating', async () => {
  const { store, bin } = await makeScaffold('dedupe')
  const { stdout } = await runSync(store, bin)

  assert.match(stdout, /dedup: Water plants — occurrence already done in tada/)
  assert.match(stdout, /deduped:1/)
  assert.deepEqual((await fs.readdir(path.join(store, 'items'))).sort(), [`${OCC_UID}.json`]) // no twin filed
  assert.equal(await readMapKey(store), OCC_UID)
  assert.ok(await fs.stat(path.join(store, 'series', `${TEMPLATE_UID}.json`))) // template survives
})

test('reconciliation: unknown-day completion materializes the virtual occurrence as done', async () => {
  const { store, bin } = await makeScaffold('materialize')
  const { stdout } = await runSync(store, bin)

  assert.match(stdout, /done: Water plants → 2026-10-13T09:18 \(occurrence materialized from series\)/)
  const files = (await fs.readdir(path.join(store, 'items'))).filter((f) => f.endsWith('.json'))
  assert.equal(files.length, 1)
  const item = JSON.parse(await fs.readFile(path.join(store, 'items', files[0]), 'utf8'))
  assert.equal(item.recurrenceOf, TEMPLATE_UID)
  assert.equal(item.start, '2026-10-13T09:00')
  assert.equal(item.completedAt, '2026-10-13T09:18')
  assert.equal(item.source, 'ticktick')
  const snap = JSON.parse(await fs.readFile(path.join(store, 'snapshots', '2026-10-13.json'), 'utf8'))
  assert.equal(snap.entries.length, 1)
  assert.equal(snap.entries[0].uid, item.uid)
  assert.equal(await readMapKey(store), item.uid)
})

test('reconciliation: no matching series falls through to the standalone archive', async () => {
  const { store, bin } = await makeScaffold('standalone')
  const { stdout } = await runSync(store, bin)

  assert.match(stdout, /archived: Water plants/)
  assert.match(stdout, /completedNew:1/)
  const files = (await fs.readdir(path.join(store, 'items'))).filter((f) => f.endsWith('.json'))
  assert.equal(files.length, 1)
  const item = JSON.parse(await fs.readFile(path.join(store, 'items', files[0]), 'utf8'))
  assert.equal(item.title, 'Water plants')
  assert.equal(item.recurrenceOf, undefined)
  assert.equal(item.source, 'ticktick')
})

test('notes: ticktick markdown escapes are interpreted pull-side (tada shows plain text)', async () => {
  const { store, bin } = await makeScaffold('standalone')
  // the stub's JSON.stringify round-trip simulates the API delivering
  // backslash-escaped note source — what the WhatsApp paste produced
  await fs.writeFile(
    path.join(bin, 'completed.json'),
    JSON.stringify([{
      id: INSTANCE_ID,
      title: 'Water plants',
      projectId: 'p1',
      timeZone: 'Asia/Singapore',
      completedTime: COMPLETED_TIME,
      content: 'Claim \\(SSC\\) details \\(incl. fee\\); literal C:\\Users survives',
    }]),
  )
  await runSync(store, bin)

  const file = (await fs.readdir(path.join(store, 'items'))).find((f) => f.endsWith('.json'))
  const item = JSON.parse(await fs.readFile(path.join(store, 'items', file!), 'utf8'))
  assert.equal(item.notes, 'Claim (SSC) details (incl. fee); literal C:\\Users survives')
})

/** The completed key the sync must have written for the fake instance. */
async function readMapKey(store: string): Promise<string> {
  const map = JSON.parse(await fs.readFile(path.join(store, 'import', 'ticktick-map.json'), 'utf8'))
  return map.completed[`${INSTANCE_ID}|${COMPLETED_TIME}`]
}
