#!/usr/bin/env node
// One-off backfill: TickTick task reminders → tada `notify: true`.
//
// The 2026-10-11 import dropped TickTick's `reminders` field (then a v1
// non-goal); this restores it for the live open set. Any task carrying a
// reminders array (overwhelmingly `TRIGGER:PT0S` = "at start time") gets
// `notify: true` on its mapped tada item or series template. Done/cancelled
// items are skipped — history is frozen (PRD §6.4).
//
//   node scripts/backfill-notify.mjs           # real run
//   TADA_DRY_RUN=1 node scripts/...            # print the plan, write nothing
//
// Idempotent: items already carrying notify are skipped. If a tada serve is
// running on this store, its read cache is refreshed via POST /reload.
import { promises as fs } from 'node:fs'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import * as path from 'node:path'
import { FileStore } from '/home/kureshii/ngjunsiang/tada/packages/adapters/dist/index.js'

const execFile = promisify(execFileCb)
const DRY_RUN = process.env.TADA_DRY_RUN === '1'
const SERVER_BASE = process.env.TADA_SERVER_URL ?? 'http://127.0.0.1:7427'

const tt = async (args) => {
  const { stdout } = await execFile('ticktick', args, { maxBuffer: 64 * 1024 * 1024 })
  return JSON.parse(stdout)
}

const store = await FileStore.open()
const mapPath = path.join(store.root, 'import', 'ticktick-map.json')
const map = JSON.parse(await fs.readFile(mapPath, 'utf8'))
map.open ??= {}

// Live open set: active projects + inbox via the default filter, plus closed projects.
const projects = await tt(['project', 'list', '--json'])
const closedIds = projects.filter((p) => p.closed).map((p) => p.id)
const live = new Map()
for (const t of await tt(['task', 'filter', '--status', '0', '--json'])) live.set(t.id, t)
for (const pid of closedIds) {
  for (const t of await tt(['task', 'filter', '--projects', pid, '--status', '0', '--json'])) live.set(t.id, t)
}

let flagged = 0
let skippedDone = 0
let already = 0
let unmapped = 0

for (const [ttId, entry] of Object.entries(map.open)) {
  const rec = live.get(ttId)
  if (!rec?.reminders?.length) continue
  if (entry.type === 'template') {
    const t = await store.getTemplate(entry.uid)
    if (!t) continue
    if (t.notify) { already++; continue }
    console.log(`${DRY_RUN ? 'would flag' : 'flag'} series: ${t.title.slice(0, 60)}`)
    if (!DRY_RUN) await store.putTemplate({ ...t, notify: true })
    flagged++
    continue
  }
  const item = await store.getItem(entry.uid)
  if (!item) continue
  if (item.completedAt || item.status === 'cancelled') { skippedDone++; continue }
  if (item.notify) { already++; continue }
  console.log(`${DRY_RUN ? 'would flag' : 'flag'} item: ${item.title.slice(0, 60)}`)
  if (!DRY_RUN) await store.putItem({ ...item, notify: true })
  flagged++
}

for (const [ttId, rec] of live) {
  if (!rec.reminders?.length || map.open[ttId]) continue
  unmapped++
}

console.log('---')
console.log(`backfill ${DRY_RUN ? '(DRY RUN) ' : ''}flagged:${flagged} already:${already} skippedDone:${skippedDone} live-unmapped:${unmapped}`)

if (!DRY_RUN && flagged > 0) {
  try {
    await fetch(`${SERVER_BASE}/reload`, { method: 'POST', signal: AbortSignal.timeout(3000) })
  } catch { /* no server running */ }
}
