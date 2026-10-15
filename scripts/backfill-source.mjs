#!/usr/bin/env node
// One-time backfill of provenance (ItemSchema.source): stamp 'ticktick' onto
// every uid the sync map knows (map.open + map.completed) and onto occurrences
// of stamped series templates. Items created in tada stay unstamped = editable.
//
// Idempotent — only files whose content changes are rewritten; safe to re-run.
// Only needed for records that predate live stamping (sync buildItem sets it
// since 2026-10-16; materializeOccurrence inherits it from the template).
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { FileStore } from '/home/kureshii/ngjunsiang/tada/packages/adapters/dist/index.js'

const store = await FileStore.open()
const map = JSON.parse(await fs.readFile(path.join(store.root, 'import', 'ticktick-map.json'), 'utf8'))

const known = new Set()
for (const e of Object.values(map.open ?? {})) known.add(e.uid)
for (const uid of Object.values(map.completed ?? {})) known.add(uid)

const stampedTemplates = new Set()
let templates = 0
let direct = 0
let inherited = 0

for (const t of await store.listTemplates()) {
  if (t.source) {
    stampedTemplates.add(t.uid)
    continue
  }
  if (!known.has(t.uid)) continue
  await store.putTemplate({ ...t, source: 'ticktick' })
  stampedTemplates.add(t.uid)
  templates++
}

for (const item of await store.listItems()) {
  if (item.source) continue
  if (known.has(item.uid)) {
    await store.putItem({ ...item, source: 'ticktick' })
    direct++
  } else if (item.recurrenceOf && stampedTemplates.has(item.recurrenceOf)) {
    await store.putItem({ ...item, source: 'ticktick' })
    inherited++
  }
}

console.log(`backfill-source: templates:${templates} items:${direct} occurrences(inherited):${inherited}`)

// refresh a running server's read cache so the stamps are visible immediately
try {
  const base = process.env.TADA_SERVER_URL ?? 'http://127.0.0.1:7427'
  const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })
  const info = await res.json()
  if (info?.tada && info.root === store.root) {
    await fetch(`${base}/reload`, { method: 'POST', signal: AbortSignal.timeout(3000) })
    console.log('server read cache reloaded')
  }
} catch { /* no server running */ }
