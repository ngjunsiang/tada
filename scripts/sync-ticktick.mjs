#!/usr/bin/env node
// Daily TickTick → tada sync (TickTick is master until tada has a mobile story).
//
//   pull:   new TickTick tasks        → tada items / series templates (same mapping as the import)
//           edits to open tasks       → mirrored into tada
//           tasks completed remotely  → marked done + snapshot entry (read-only history)
//           tasks deleted remotely    → item file removed from tada (open tasks only;
//                                       completed history is never deleted — snapshots are
//                                       immutable and the CLI cannot enumerate old completions)
//   push:   tasks checked off in tada → completed in TickTick first, so master and
//           mirror agree (disable with TADA_SYNC_NO_PUSH=1)
//
// Idempotent via ~/.local/share/tada/import/ticktick-map.json (section "sync"
// tracks the last successful run). Safe to re-run any time:
//   node scripts/sync-ticktick.mjs            # real run
//   TADA_SYNC_DRY_RUN=1 node scripts/...      # print the plan, write nothing
//
// If a tada serve is running on the same store, its read cache is refreshed
// via POST /reload at the end.
import { promises as fs } from 'node:fs'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import * as os from 'node:os'
import * as path from 'node:path'
import { DateTime } from 'luxon'
import { v7 as uuidv7 } from 'uuid'
import { FileStore } from '/home/kureshii/ngjunsiang/tada/packages/adapters/dist/index.js'
import { expandOccurrences } from '/home/kureshii/ngjunsiang/tada/packages/core/dist/index.js'

const execFile = promisify(execFileCb)
const DRY_RUN = process.env.TADA_SYNC_DRY_RUN === '1'
const NO_PUSH = process.env.TADA_SYNC_NO_PUSH === '1'
const JOURNAL_ZONE = 'Asia/Singapore'
const DEFAULT_DURATION = 'PT1H'
const ALL_DAY_TIME = '09:00'
const REPO = '/home/kureshii/ngjunsiang/tada'
const SERVER_BASE = process.env.TADA_SERVER_URL ?? 'http://127.0.0.1:7427'
// 200 most-recent cap on `task completed` — warn at the ceiling
const COMPLETED_CAP = 200

const stats = { pushed: 0, completedNew: 0, completedTransition: 0, deduped: 0, added: 0, updated: 0, removed: 0, skippedArchived: 0 }
const warnings = []

const tt = async (args) => {
  const { stdout } = await execFile('ticktick', args, { maxBuffer: 64 * 1024 * 1024 })
  return JSON.parse(stdout)
}

// --- conversions (identical to reference/migration/import.mjs) -------------

const toNaive = (instant, zone) => DateTime.fromISO(instant, { zone }).toFormat("yyyy-MM-dd'T'HH:mm")

const startOf = (t) => {
  if (!t.startDate) return undefined
  const dt = DateTime.fromISO(t.startDate, { zone: t.timeZone || JOURNAL_ZONE })
  return t.isAllDay ? `${dt.toFormat('yyyy-MM-dd')}T${ALL_DAY_TIME}` : dt.toFormat("yyyy-MM-dd'T'HH:mm")
}

const normTag = (s) => s.replace(/\u00a0/g, ' ')

const tagsOf = (t, projectNames) => {
  const out = []
  const pn = projectNames[t.projectId]
  if (pn) out.push(normTag(pn))
  for (const g of t.tags ?? []) if (g && !out.includes(g)) out.push(g)
  return out
}

// TickTick note fields arrive as Markdown *source*: its app renders
// `\⟨punct⟩` as the bare character, so pasted text like `\(SSC\)` displays
// clean there. tada renders notes as plain text, so interpret the same
// escapes pull-side — what lands in the store is what TickTick shows
// (applies going forward only; existing rows stay as imported, 2026-10-17).
const UNESCAPE_MD = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g
const unescapeMd = (s) => s.replace(UNESCAPE_MD, '$1')

const notesOf = (t) => {
  const parts = []
  for (const k of ['desc', 'content']) {
    const v = t[k]
    if (typeof v === 'string' && v.trim()) parts.push(unescapeMd(v.replace(/\r\n/g, '\n').trim()))
  }
  const bullets = (t.items ?? [])
    .filter((i) => typeof i.title === 'string' && i.title.trim())
    .map((i) => `- ${unescapeMd(i.title.replace(/\s*\n\s*/g, ' ').trim())}`)
  if (bullets.length) parts.push(bullets.join('\n'))
  return parts.length ? parts.join('\n\n') : undefined
}

/** Build a tada Item from a live TickTick record (open or completed). */
function buildItem(t, uid, projectNames, now, completedAt) {
  const item = {
    uid,
    kind: 'task',
    title: t.title.trim() || '(untitled)',
    timeZone: t.timeZone || JOURNAL_ZONE,
    status: 'confirmed',
    source: 'ticktick',
    tags: tagsOf(t, projectNames),
  }
  const notes = notesOf(t)
  if (notes) item.notes = notes
  const start = startOf(t)
  if (start) { item.start = start; item.duration = DEFAULT_DURATION }
  // TickTick reminders ≙ tada's start-time notification (PRD §6.5); all
  // triggers in the data are TRIGGER:PT0S ("at start"), so it's a boolean.
  if (t.reminders?.length) item.notify = true
  if (completedAt) item.completedAt = completedAt
  item.createdAt = t.createdTime ? toNaive(t.createdTime, item.timeZone) : now
  item.updatedAt = t.modifiedTime ? toNaive(t.modifiedTime, item.timeZone) : now
  return item
}

const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b)

// --- main -------------------------------------------------------------------

const store = await FileStore.open()
const importDir = path.join(store.root, 'import')
await fs.mkdir(importDir, { recursive: true })
const mapPath = path.join(importDir, 'ticktick-map.json')
const logPath = path.join(importDir, 'sync-log.jsonl')

let map
try {
  map = JSON.parse(await fs.readFile(mapPath, 'utf8'))
} catch {
  console.error(`fatal: map file missing at ${mapPath} — run the import first (reference/migration/import.mjs)`)
  process.exit(1)
}
map.open ??= {}
map.completed ??= {}
map.sync ??= { lastSuccess: '2026-10-10T14:42:52Z' } // export time; everything before is already imported

const atomicWrite = async (file, data) => {
  const tmp = `${file}.tmp-${process.pid}`
  await fs.writeFile(tmp, data, 'utf8')
  await fs.rename(tmp, file)
}

// 1. is a tada serve running on THIS store? (refresh its cache at the end)
let serverRoot = null
try {
  const res = await fetch(`${SERVER_BASE}/health`, { signal: AbortSignal.timeout(500) })
  const info = await res.json()
  if (info?.tada && info.root === store.root) serverRoot = SERVER_BASE
} catch { /* no server */ }

// 2. live projects → active (adds/updates) vs closed (removal-check only)
const projects = await tt(['project', 'list', '--json'])
const projectNames = Object.fromEntries(projects.map((p) => [p.id, p.name]))
const activeIds = new Set(projects.filter((p) => !p.closed).map((p) => p.id))
const closedIds = projects.filter((p) => p.closed).map((p) => p.id)

// 3. live open set: default filter covers active projects + inbox
const liveOpenActive = await tt(['task', 'filter', '--status', '0', '--json'])
const liveOpenById = new Map(liveOpenActive.map((t) => [t.id, t]))
for (const pid of closedIds) {
  const rows = await tt(['task', 'filter', '--projects', pid, '--status', '0', '--json'])
  for (const t of rows) liveOpenById.set(t.id, t)
}

// 4. push tada-side completions so master agrees before we pull
if (!NO_PUSH && !DRY_RUN) {
  for (const [ttId, entry] of Object.entries(map.open)) {
    if (entry.type !== 'item') continue
    const item = await store.getItem(entry.uid)
    if (!item?.completedAt) continue
    const live = liveOpenById.get(ttId)
    if (!live) continue // gone remotely anyway; pull flow resolves it
    await execFile('ticktick', ['task', 'complete', live.projectId, ttId])
    stats.pushed++
    console.log(`push: completed in TickTick — ${item.title.slice(0, 60)}`)
  }
  // the open set just changed under us (pushed tasks left it) — refetch
  liveOpenActive.splice(0, liveOpenActive.length, ...(await tt(['task', 'filter', '--status', '0', '--json'])))
  liveOpenById.clear()
  for (const t of liveOpenActive) liveOpenById.set(t.id, t)
  for (const pid of closedIds) {
    for (const t of await tt(['task', 'filter', '--projects', pid, '--status', '0', '--json'])) liveOpenById.set(t.id, t)
  }
} else if (DRY_RUN) {
  for (const [ttId, entry] of Object.entries(map.open)) {
    if (entry.type !== 'item') continue
    const item = await store.getItem(entry.uid)
    if (item?.completedAt && liveOpenById.has(ttId)) {
      console.log(`push (dry): would complete in TickTick — ${item.title.slice(0, 60)}`)
      stats.pushed++
    }
  }
}

// 5. completions since the last successful run (fetched AFTER pushes)
const since = DateTime.fromISO(map.sync.lastSuccess, { zone: 'UTC' }).minus({ hours: 1 }).toFormat("yyyy-MM-dd'T'HH:mm:ss'Z'")
const completedSince = await tt(['task', 'completed', '--start-date', since, '--json'])
if (completedSince.length >= COMPLETED_CAP) {
  warnings.push(`completed fetch hit the ${COMPLETED_CAP}-record cap — some completions may be missed; run again soon`)
}

const completedIds = new Set(Object.keys(map.completed).map((k) => k.split('|')[0]))
const justCompleted = new Set(completedSince.map((r) => r.id))
const now = DateTime.now().setZone(JOURNAL_ZONE).toFormat("yyyy-MM-dd'T'HH:mm")

// --- series reconciliation (pull-side) --------------------------------------
// A completed TickTick instance's id is never in map.open: TickTick mints a new
// id per completed instance, and only the open instance's id is mapped to the
// template. So an unmapped completion is matched to a mapped series template by
// exact title, then to tada's own record of that day's occurrence:
//   occurrence already done in tada (that day) → keep tada's record, map it only
//   occurrence open with start that day        → complete it with master's timestamp
//   occurrence started that day (done another) → map it only
//   virtual occurrence that day (±1)           → materialize it as done, so the
//                                                timeline drops the settled occurrence
//   nothing matches                            → standalone archive (old behavior)
// Without this, checking a series off in both apps filed two history records
// (the 2026-10-13 duplicates).

const templatesByTitle = new Map()
let allItemsCache = null

async function mappedTemplateByTitle(title) {
  if (templatesByTitle.size === 0) {
    for (const e of Object.values(map.open)) {
      if (e.type !== 'template') continue
      const t = await store.getTemplate(e.uid)
      if (!t?.recurrenceRule) continue
      // ambiguous titles are never guessed — they fall back to standalone archive
      templatesByTitle.set(t.title, templatesByTitle.has(t.title) ? null : t)
    }
  }
  return templatesByTitle.get(title.trim()) ?? null
}

async function occurrencesOf(templateUid) {
  allItemsCache ??= await store.listItems()
  return allItemsCache.filter((i) => i.recurrenceOf === templateUid)
}

// shape source of truth: SnapshotEntrySchema (§10.58 — outcome + at)
const snapshotEntryOf = (item) => ({
  uid: item.uid, kind: item.kind, title: item.title,
  ...(item.notes ? { notes: item.notes } : {}),
  ...(item.start ? { start: item.start, duration: item.duration ?? DEFAULT_DURATION } : {}),
  outcome: 'done', at: item.completedAt, tags: item.tags,
})

async function reconcileSeriesCompletion(rec, key, completedAt) {
  const template = await mappedTemplateByTitle(rec.title)
  if (!template) return false
  const day = completedAt.slice(0, 10)
  const occs = await occurrencesOf(template.uid)

  const doneSameDay = occs.find((i) => i.completedAt?.slice(0, 10) === day)
  if (doneSameDay) {
    map.completed[key] = doneSameDay.uid
    stats.deduped++
    console.log(`dedup: ${rec.title.slice(0, 60)} — occurrence already done in tada (${doneSameDay.completedAt})`)
    return true
  }

  const openSameDay = occs.find((i) => !i.completedAt && i.start?.slice(0, 10) === day)
  if (openSameDay) {
    const fresh = { ...openSameDay, completedAt, updatedAt: completedAt }
    if (!DRY_RUN) {
      await store.putItem(fresh)
      await store.appendSnapshotEntries(day, [snapshotEntryOf(fresh)], JOURNAL_ZONE)
    }
    map.completed[key] = openSameDay.uid
    stats.completedTransition++
    console.log(`done: ${fresh.title.slice(0, 60)} → ${completedAt} (tada occurrence completed)`)
    return true
  }

  const startedSameDay = occs.find((i) => i.start?.slice(0, 10) === day)
  if (startedSameDay) {
    map.completed[key] = startedSameDay.uid
    stats.deduped++
    console.log(`dedup: ${rec.title.slice(0, 60)} — occurrence already recorded in tada`)
    return true
  }

  // no materialized record: complete the virtual occurrence master settled, so
  // the timeline stops offering one tada would otherwise double-file later.
  // The ±1d window absorbs completions logged a day early/late; exact day wins.
  const taken = new Set(occs.map((i) => i.start).filter(Boolean))
  const zoneDay = DateTime.fromISO(day, { zone: JOURNAL_ZONE })
  const from = zoneDay.minus({ days: 1 }).toISODate()
  const to = zoneDay.plus({ days: 1 }).toISODate()
  let start
  try {
    const untaken = expandOccurrences(template, from, to).filter((s) => !taken.has(s))
    start =
      untaken.find((s) => s.slice(0, 10) === day) ??
      untaken.find((s) => s.slice(0, 10) === from) ??
      untaken.find((s) => s.slice(0, 10) === to)
  } catch (e) {
    warnings.push(`series reconciliation skipped for "${rec.title.slice(0, 50)}": ${e.message}`)
    return false
  }
  if (start) {
    const uid = uuidv7()
    const item = {
      uid,
      kind: template.kind,
      title: template.title,
      ...(template.notes ? { notes: template.notes } : {}),
      ...(template.notify ? { notify: true } : {}),
      start,
      duration: template.duration ?? DEFAULT_DURATION,
      timeZone: template.timeZone,
      status: 'confirmed',
      tags: [...template.tags],
      refs: template.refs.map((r) => ({ ...r })),
      recoveries: [],
      reschedules: [],
      recurrenceOf: template.uid,
      ...(template.source ? { source: template.source } : {}),
      completedAt,
      createdAt: now,
      updatedAt: completedAt,
    }
    if (!DRY_RUN) {
      await store.putItem(item)
      await store.appendSnapshotEntries(day, [snapshotEntryOf(item)], JOURNAL_ZONE)
    }
    map.completed[key] = uid
    stats.completedTransition++
    console.log(`done: ${item.title.slice(0, 60)} → ${completedAt} (occurrence materialized from series)`)
    return true
  }
  return false
}

// 6. pull completions
for (const rec of completedSince) {
  const key = `${rec.id}|${rec.completedTime}`
  if (map.completed[key]) continue
  const zone = rec.timeZone || JOURNAL_ZONE
  const completedAt = toNaive(rec.completedTime, zone)
  const entry = map.open[rec.id]

  if (!entry) {
    // series completions arrive under per-instance ids the map can't know —
    // try to reconcile them with tada's own record before archiving a twin
    if (await reconcileSeriesCompletion(rec, key, completedAt)) continue
  }

  if (entry?.type === 'item') {
    // open in tada → mark the existing item done (master fields win before freeze)
    const item = await store.getItem(entry.uid)
    if (item && !item.completedAt) {
      const fresh = { ...item, title: rec.title.trim() || item.title, tags: tagsOf(rec, projectNames) }
      const notes = notesOf(rec)
      if (notes) fresh.notes = notes
      const start = startOf(rec)
      if (start) { fresh.start = start; fresh.duration = DEFAULT_DURATION }
      fresh.completedAt = completedAt
      fresh.updatedAt = completedAt
      if (!DRY_RUN) {
        await store.putItem(fresh)
        await store.appendSnapshotEntries(completedAt.slice(0, 10), [{
          uid: fresh.uid, kind: 'task', title: fresh.title,
          ...(fresh.notes ? { notes: fresh.notes } : {}),
          ...(fresh.start ? { start: fresh.start, duration: DEFAULT_DURATION } : {}),
          outcome: 'done', at: completedAt, tags: fresh.tags,
        }], JOURNAL_ZONE)
      }
      stats.completedTransition++
      console.log(`done: ${fresh.title.slice(0, 60)} → ${completedAt}`)
    }
    map.completed[key] = entry.uid
    completedIds.add(rec.id)
    delete map.open[rec.id]
    continue
  }

  // not an open tada item → new read-only history record
  // (recurring templates keep serving: TickTick mints a new id for the next instance)
  const uid = uuidv7()
  const item = buildItem(rec, uid, projectNames, now, completedAt)
  if (entry?.type === 'template') item.recurrenceOf = entry.uid
  if (!DRY_RUN) {
    await store.putItem(item)
    await store.appendSnapshotEntries(completedAt.slice(0, 10), [{
      uid, kind: 'task', title: item.title,
      ...(item.notes ? { notes: item.notes } : {}),
      ...(item.start ? { start: item.start, duration: DEFAULT_DURATION } : {}),
      outcome: 'done', at: completedAt, tags: item.tags,
    }], JOURNAL_ZONE)
  }
  map.completed[key] = uid
  completedIds.add(rec.id)
  stats.completedNew++
  console.log(`archived: ${item.title.slice(0, 60)} → ${completedAt}`)
}

// 7. pull open adds + edits (active projects only — archived stays frozen per user decision)
for (const rec of liveOpenActive) {
  const entry = map.open[rec.id]
  if (!entry) {
    if (completedIds.has(rec.id) || justCompleted.has(rec.id)) continue // completed before or during this run
    const uid = uuidv7()
    const item = buildItem(rec, uid, projectNames, now)
    if (rec.repeatFlag) {
      item.recurrenceRule = rec.repeatFlag.replace(/^RRULE:/, '')
      delete item.start
      const start = startOf(rec)
      if (start) { item.start = start; item.duration = DEFAULT_DURATION }
      if (!DRY_RUN) await store.putTemplate(item)
      map.open[rec.id] = { uid, type: 'template' }
    } else {
      if (!DRY_RUN) await store.putItem(item)
      map.open[rec.id] = { uid, type: 'item' }
    }
    stats.added++
    console.log(`added: ${item.title.slice(0, 60)}${rec.repeatFlag ? ' (series)' : ''}`)
    continue
  }

  // known task — mirror master edits into the stored item/template
  const stored = entry.type === 'template' ? await store.getTemplate(entry.uid) : await store.getItem(entry.uid)
  if (!stored || stored.completedAt) continue
  const desired = { ...stored }
  desired.title = rec.title.trim() || stored.title
  desired.tags = tagsOf(rec, projectNames)
  const notes = notesOf(rec)
  if (notes) desired.notes = notes
  else delete desired.notes
  const start = startOf(rec)
  // Rollover already floated this item out of its slot; re-applying the same
  // stale TickTick date would make it flap (float again tomorrow). Only take
  // the date when master actually changed it.
  const floatedTo = stored.recoveries?.length
    ? stored.recoveries[stored.recoveries.length - 1].scheduledStart
    : null
  if (start && start !== floatedTo) {
    desired.start = start
    desired.duration = DEFAULT_DURATION
  } else {
    delete desired.start
    delete desired.duration
  }
  if (rec.repeatFlag) {
    desired.recurrenceRule = rec.repeatFlag.replace(/^RRULE:/, '')
  } else {
    delete desired.recurrenceRule
  }
  // master's reminders are authoritative — this also overwrites tada-side
  // notify toggles (same master-wins rule as title/notes/tags)
  if (rec.reminders?.length) desired.notify = true
  else delete desired.notify
  desired.updatedAt = now

  // item ↔ template transitions: recreate under a fresh uid
  const wantsTemplate = Boolean(rec.repeatFlag)
  if (wantsTemplate !== (entry.type === 'template')) {
    warnings.push(`kind flip for "${rec.title.slice(0, 50)}" (${entry.type} → ${wantsTemplate ? 'template' : 'item'}) — recreated with a new uid`)
    const newUid = uuidv7()
    if (!DRY_RUN) {
      await fs.rm(path.join(entry.type === 'template' ? store.root + '/series' : store.root + '/items', `${entry.uid}.json`), { force: true })
      const fresh = { ...desired, uid: newUid }
      if (wantsTemplate) await store.putTemplate(fresh)
      else await store.putItem(fresh)
    }
    map.open[rec.id] = { uid: newUid, type: wantsTemplate ? 'template' : 'item' }
    stats.updated++
    continue
  }

  const comparable = (x) => JSON.stringify({ t: x.title, g: x.tags, n: x.notes ?? null, s: x.start ?? null, r: x.recurrenceRule ?? null, y: x.notify ?? null })
  if (comparable(desired) !== comparable(stored)) {
    if (!DRY_RUN) {
      if (entry.type === 'template') await store.putTemplate(desired)
      else await store.putItem(desired)
    }
    stats.updated++
    console.log(`updated: ${desired.title.slice(0, 60)}`)
  }
}

// 8. removals: mapped open tasks gone from TickTick entirely (active + closed checked)
for (const [ttId, entry] of Object.entries(map.open)) {
  if (liveOpenById.has(ttId)) continue
  const file = entry.type === 'template'
    ? path.join(store.root, 'series', `${entry.uid}.json`)
    : path.join(store.root, 'items', `${entry.uid}.json`)
  let title = entry.type
  if (!DRY_RUN || entry.type === 'item') {
    const stored = entry.type === 'template' ? await store.getTemplate(entry.uid) : await store.getItem(entry.uid)
    if (stored?.title) title = stored.title.slice(0, 60)
  }
  if (!DRY_RUN) await fs.rm(file, { force: true })
  delete map.open[ttId]
  stats.removed++
  console.log(`removed: ${title} (deleted in TickTick)`)
}

// 9. persist state + log
map.sync = { ...(map.sync ?? {}), lastRun: new Date().toISOString(), lastSuccess: new Date().toISOString(), dryRun: DRY_RUN || undefined }
if (!DRY_RUN) {
  await atomicWrite(mapPath, `${JSON.stringify(map, null, 2)}\n`)
  await atomicWrite(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...stats, warnings })}\n`)
  if (serverRoot) {
    try { await fetch(`${serverRoot}/reload`, { method: 'POST', signal: AbortSignal.timeout(3000) } ) } catch { /* server died mid-run; harmless */ }
  }
}

console.log('---')
console.log(`sync ${DRY_RUN ? '(DRY RUN) ' : ''}pushed:${stats.pushed} completedNew:${stats.completedNew} completedTransition:${stats.completedTransition} deduped:${stats.deduped} added:${stats.added} updated:${stats.updated} removed:${stats.removed}`)
if (warnings.length) for (const w of warnings) console.log(`warning: ${w}`)
