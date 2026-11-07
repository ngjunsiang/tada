#!/usr/bin/env node
// One-time backfill of the §10.58 entry-timestamp collapse: every snapshot
// entry's resolution time moves into a single `at` field —
//
//   pre-§10.57    { completedAt }                        → { outcome: 'done',      at }
//   §10.57        { outcome: 'done', completedAt }       → { outcome: 'done',      at }
//   §10.57        { outcome: 'cancelled', cancelledAt }  → { outcome: 'cancelled', at }
//
// Idempotent — entries already carrying `at` are validated and skipped; safe
// to re-run (also after restoring a pre-collapse backup: re-run per restored
// day). Entries carrying no resolution timestamp fail loudly and abort before
// anything is written. Run with serve STOPPED (single-writer rule), restart
// after; see .notes/deployment.md.
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { FileStore } from '/home/kureshii/ngjunsiang/tada/packages/adapters/dist/index.js'

const store = await FileStore.open()
const snapsDir = path.join(store.root, 'snapshots')

let files = []
try {
  files = (await fs.readdir(snapsDir)).filter((f) => f.endsWith('.json')).sort()
} catch {
  console.log('no snapshots directory — nothing to do')
  process.exit(0)
}

let filesRewritten = 0
let entriesMigrated = 0
let entriesClean = 0
const problems = []

for (const file of files) {
  const full = path.join(snapsDir, file)
  const snap = JSON.parse(await fs.readFile(full, 'utf8'))
  let changed = false

  for (const [i, e] of (snap.entries ?? []).entries()) {
    if (e.at !== undefined) {
      if (e.completedAt !== undefined || e.cancelledAt !== undefined) {
        problems.push(`${file}[${i}] (${e.title}): has at AND completedAt/cancelledAt`)
      } else {
        entriesClean++
      }
      continue
    }
    const from = e.completedAt ?? e.cancelledAt
    if (from === undefined) {
      problems.push(`${file}[${i}] (${e.title}): no resolution timestamp`)
      continue
    }
    if (Boolean(e.completedAt) === Boolean(e.cancelledAt)) {
      problems.push(`${file}[${i}] (${e.title}): has both completedAt and cancelledAt`)
      continue
    }
    e.at = from
    if (e.outcome === undefined) e.outcome = e.completedAt !== undefined ? 'done' : 'cancelled'
    delete e.completedAt
    delete e.cancelledAt
    entriesMigrated++
    changed = true
  }

  if (changed) {
    const tmp = `${full}.tmp`
    await fs.writeFile(tmp, JSON.stringify(snap, null, 2))
    await fs.rename(tmp, full)
    filesRewritten++
  }
}

if (problems.length > 0) {
  console.error('NOT fixing — unresolvable entries found:')
  for (const p of problems) console.error(`  ${p}`)
  process.exit(1)
}

console.log(
  `backfill-snapshot-at: ${files.length} day files, ${entriesMigrated} entries migrated, ` +
    `${entriesClean} already clean, ${filesRewritten} files rewritten`,
)
