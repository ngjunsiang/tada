/**
 * In-app TickTick sync engine — a faithful port of the legacy
 * `scripts/sync-ticktick.mjs` phases (which stays byte-identical in the repo:
 * the live `tada.service` still spawns it from source until cutover), running
 * store-direct against the §6 appkit LocalStore:
 *   - map + log live in `app_local/import/` (ticktick-map.json,
 *     sync-log.jsonl) — NO writes outside the store root;
 *   - NO HTTP `POST /reload` (that endpoint exists only for the legacy
 *     script; the Electron app owns its own store and invalidates in
 *     process);
 *   - the external `ticktick-cli` binary rides an injectable runner via
 *     `execFile` — zero shell interpolation;
 *   - §7.2-aware removals: a vanished mapped task whose record already
 *     drained is cancelled via a live Core edit (or skipped with a warning
     when Core is unavailable); undrained records delete locally.
 */
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { DateTime } from 'luxon'

import { expandOccurrences, newUid, type Item, type Store } from '@tada/core'
import { DEFAULT_DURATION, snapshotEntryFrom } from '@tada/core'
import {
  AppkitError,
  type CoreClient,
  type LocalStore,
} from '@memogarden/appkit'
import { DEFAULT_TADA_ZONE, itemToTaskPayload, templateToRecurrencePayload } from './mapping.js'

const execFile = promisify(execFileCb)

const MAP_FILE = 'import/ticktick-map.json'
const LOG_FILE = 'import/sync-log.jsonl'
/** 200 most-recent cap on `task completed` — warn at the ceiling (legacy parity). */
const COMPLETED_CAP = 200
const ALL_DAY_TIME = '09:00'

export interface SyncCounts {
  pushed: number
  completedNew: number
  completedTransition: number
  deduped: number
  added: number
  updated: number
  removed: number
  skippedArchived: number
  warnings: string[]
}

export interface TickTickSyncEngineOptions {
  /** The tada store (putItem/putTemplate route §7.2 for drained records). */
  store: Store
  localStore: LocalStore
  zone?: string
  /** Injectable CLI runner; defaults to `execFile('ticktick-cli', args, {timeout: 60s})`. */
  runner?: (args: string[]) => Promise<string>
  dryRun?: boolean
  noPush?: boolean
  /** Live Core client when enrolled — §7.2 drained-removal lane. */
  getCoreClient?: () => CoreClient | null | undefined
  clock?: () => Date
}

export class TickTickSyncConflictError extends AppkitError {
  constructor() {
    super('a TickTick sync is already running', 'sync_conflict')
    this.name = 'TickTickSyncConflictError'
  }
}

interface MapEntry {
  uid: string
  type: 'item' | 'template'
}

interface TickTickMap {
  generatedAt?: string
  source?: string
  open: Record<string, MapEntry>
  completed: Record<string, string>
  sync: { lastSuccess: string; lastRun?: string; dryRun?: boolean }
}

interface TickTickTask {
  id: string
  projectId: string
  title: string
  timeZone?: string
  isAllDay?: boolean
  startDate?: string
  desc?: string
  content?: string
  items?: Array<{ title?: string }>
  tags?: string[]
  reminders?: unknown[]
  repeatFlag?: string
  createdTime?: string
  modifiedTime?: string
  completedTime?: string
}

interface TickTickProject {
  id: string
  name: string
  closed?: boolean
}

const defaultRunner = async (args: string[]): Promise<string> => {
  const { stdout } = await execFile('ticktick-cli', args, {
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout
}

// --- conversions (identical to scripts/sync-ticktick.mjs) ---------------------

const toNaive = (instant: string, zone: string): string =>
  DateTime.fromISO(instant, { zone }).toFormat("yyyy-MM-dd'T'HH:mm")

/** Naive local minute → UTC ISO (record header lane; same conversion as the mapping). */
const toNaiveUtc = (naive: string, zone: string): string | null => {
  const dt = DateTime.fromISO(naive, { zone })
  if (!dt.isValid) return null
  return dt.toUTC().toISO({ suppressMilliseconds: true })
}

const startOf = (t: TickTickTask, journalZone: string): string | undefined => {
  if (!t.startDate) return undefined
  const dt = DateTime.fromISO(t.startDate, { zone: t.timeZone || journalZone })
  return t.isAllDay
    ? `${dt.toFormat('yyyy-MM-dd')}T${ALL_DAY_TIME}`
    : dt.toFormat("yyyy-MM-dd'T'HH:mm")
}

const normTag = (s: string): string => s.replace(/\u00a0/g, ' ')

const tagsOf = (t: TickTickTask, projectNames: Record<string, string>): string[] => {
  const out: string[] = []
  const pn = projectNames[t.projectId]
  if (pn) out.push(normTag(pn))
  for (const g of t.tags ?? []) if (g && !out.includes(g)) out.push(g)
  return out
}

const UNESCAPE_MD = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g
const unescapeMd = (s: string): string => s.replace(UNESCAPE_MD, '$1')

const notesOf = (t: TickTickTask): string | undefined => {
  const parts: string[] = []
  for (const k of ['desc', 'content'] as const) {
    const v = t[k]
    if (typeof v === 'string' && v.trim()) {
      parts.push(unescapeMd(v.replace(/\r\n/g, '\n').trim()))
    }
  }
  const bullets = (t.items ?? [])
    .filter((i) => typeof i.title === 'string' && i.title.trim())
    .map((i) => `- ${unescapeMd((i.title as string).replace(/\s*\n\s*/g, ' ').trim())}`)
  if (bullets.length) parts.push(bullets.join('\n'))
  return parts.length ? parts.join('\n\n') : undefined
}

/** Build a tada Item from a live TickTick record (open or completed). */
function buildItem(
  t: TickTickTask,
  uid: string,
  projectNames: Record<string, string>,
  now: string,
  journalZone: string,
  completedAt?: string,
): Item {
  const item: Item = {
    uid,
    kind: 'task',
    title: t.title.trim() || '(untitled)',
    timeZone: t.timeZone || journalZone,
    status: 'confirmed',
    tags: tagsOf(t, projectNames),
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: t.createdTime ? toNaive(t.createdTime, t.timeZone || journalZone) : now,
    updatedAt: t.modifiedTime ? toNaive(t.modifiedTime, t.timeZone || journalZone) : now,
    source: 'ticktick',
  }
  const notes = notesOf(t)
  if (notes) item.notes = notes
  const start = startOf(t, journalZone)
  if (start) {
    item.start = start
    item.duration = DEFAULT_DURATION
  }
  // TickTick reminders ≙ tada's start-time notification (PRD §6.5).
  if (t.reminders?.length) item.notify = true
  if (completedAt) item.completedAt = completedAt
  return item
}

const comparable = (x: Item): string =>
  JSON.stringify({
    t: x.title,
    g: x.tags,
    n: x.notes ?? null,
    s: x.start ?? null,
    r: x.recurrenceRule ?? null,
    y: x.notify ?? null,
  })

export class TickTickSyncEngine {
  private readonly opts: Required<
    Pick<TickTickSyncEngineOptions, 'store' | 'localStore' | 'zone'>
  > &
    TickTickSyncEngineOptions
  private running = false

  constructor(opts: TickTickSyncEngineOptions) {
    this.opts = {
      ...opts,
      zone: opts.zone ?? DEFAULT_TADA_ZONE,
    }
  }

  /** Single-flight mutex: a concurrent call is a conflict, never a queue. */
  get syncRunning(): boolean {
    return this.running
  }

  async run(): Promise<SyncCounts> {
    if (this.running) throw new TickTickSyncConflictError()
    this.running = true
    try {
      return await this._run()
    } finally {
      this.running = false
    }
  }

  private async _run(): Promise<SyncCounts> {
    const { store, localStore, zone } = this.opts
    const runner = this.opts.runner ?? defaultRunner
    const dryRun = this.opts.dryRun ?? false
    const noPush = this.opts.noPush ?? false
    const tt = async <T>(args: string[]): Promise<T> => JSON.parse(await runner(args)) as T

    const counts: SyncCounts = {
      pushed: 0,
      completedNew: 0,
      completedTransition: 0,
      deduped: 0,
      added: 0,
      updated: 0,
      removed: 0,
      skippedArchived: 0,
      warnings: [],
    }

    // --- map: app_local/import/ticktick-map.json (store-local) -----------------
    let map = await localStore.readAppLocalJson<TickTickMap>(MAP_FILE)
    if (!map) {
      // Fresh store (no TickTick import yet): start empty — completions since
      // the epoch arrive capped at 200 with a warning, exactly like a cold start.
      map = { open: {}, completed: {}, sync: { lastSuccess: '1970-01-01T00:00:00Z' } }
      counts.warnings.push('no ticktick-map.json in app_local/import — started an empty map')
    }
    map.open ??= {}
    map.completed ??= {}
    map.sync ??= { lastSuccess: '1970-01-01T00:00:00Z' }

    // --- 1. live projects -------------------------------------------------------
    const projects = await tt<TickTickProject[]>(['project', 'list', '--json'])
    const projectNames = Object.fromEntries(projects.map((p) => [p.id, p.name]))
    const closedIds = projects.filter((p) => p.closed).map((p) => p.id)

    // --- 2. live open set -------------------------------------------------------
    const liveOpenActive = await tt<TickTickTask[]>(['task', 'filter', '--status', '0', '--json'])
    const liveOpenById = new Map(liveOpenActive.map((t) => [t.id, t]))
    for (const pid of closedIds) {
      const rows = await tt<TickTickTask[]>(['task', 'filter', '--projects', pid, '--status', '0', '--json'])
      for (const t of rows) liveOpenById.set(t.id, t)
    }

    // --- 3. push tada-side completions so master agrees before we pull ----------
    if (!noPush) {
      for (const [ttId, entry] of Object.entries(map.open)) {
        if (entry.type !== 'item') continue
        const item = await store.getItem(entry.uid)
        if (!item?.completedAt) continue
        const live = liveOpenById.get(ttId)
        if (!live) continue // gone remotely anyway; pull flow resolves it
        if (!dryRun) await runner(['task', 'complete', live.projectId, ttId])
        counts.pushed++
      }
      if (!dryRun) {
        // the open set just changed under us — refetch (legacy parity)
        const refetched = await tt<TickTickTask[]>(['task', 'filter', '--status', '0', '--json'])
        liveOpenActive.splice(0, liveOpenActive.length, ...refetched)
        liveOpenById.clear()
        for (const t of liveOpenActive) liveOpenById.set(t.id, t)
        for (const pid of closedIds) {
          for (const t of await tt<TickTickTask[]>(['task', 'filter', '--projects', pid, '--status', '0', '--json'])) {
            liveOpenById.set(t.id, t)
          }
        }
      }
    }

    // --- 4. completions since the last successful run ----------------------------
    const since = DateTime.fromISO(map.sync.lastSuccess, { zone: 'UTC' })
      .minus({ hours: 1 })
      .toFormat("yyyy-MM-dd'T'HH:mm:ss'Z'")
    const completedSince = await tt<Array<TickTickTask & { completedTime: string }>>([
      'task',
      'completed',
      '--start-date',
      since,
      '--json',
    ])
    if (completedSince.length >= COMPLETED_CAP) {
      counts.warnings.push(
        `completed fetch hit the ${COMPLETED_CAP}-record cap — some completions may be missed; run again soon`,
      )
    }

    const completedIds = new Set(Object.keys(map.completed).map((k) => k.split('|')[0]))
    const justCompleted = new Set(completedSince.map((r) => r.id))
    const clockNow = this.opts.clock?.() ?? new Date()
    const now = DateTime.fromJSDate(clockNow).setZone(zone).toFormat("yyyy-MM-dd'T'HH:mm")

    // --- series reconciliation state ---------------------------------------------
    const templatesByTitle = new Map<string, Item | null>()
    let allItemsCache: Item[] | null = null

    const mappedTemplateByTitle = async (title: string): Promise<Item | null> => {
      if (templatesByTitle.size === 0) {
        for (const e of Object.values(map.open)) {
          if (e.type !== 'template') continue
          const t = await store.getTemplate(e.uid)
          if (!t?.recurrenceRule) continue
          // ambiguous titles are never guessed — standalone archive fallback
          templatesByTitle.set(t.title, templatesByTitle.has(t.title) ? null : t)
        }
      }
      return templatesByTitle.get(title.trim()) ?? null
    }

    const occurrencesOf = async (templateUid: string): Promise<Item[]> => {
      allItemsCache ??= await store.listItems()
      return allItemsCache.filter((i) => i.recurrenceOf === templateUid)
    }

    const reconcileSeriesCompletion = async (
      rec: TickTickTask & { completedTime: string },
      key: string,
      completedAt: string,
    ): Promise<boolean> => {
      const template = await mappedTemplateByTitle(rec.title)
      if (!template) return false
      const day = completedAt.slice(0, 10)
      const occs = await occurrencesOf(template.uid)

      const doneSameDay = occs.find((i) => i.completedAt?.slice(0, 10) === day)
      if (doneSameDay) {
        map.completed[key] = doneSameDay.uid
        counts.deduped++
        return true
      }

      const openSameDay = occs.find((i) => !i.completedAt && i.start?.slice(0, 10) === day)
      if (openSameDay) {
        const fresh: Item = { ...openSameDay, completedAt, updatedAt: completedAt }
        if (!dryRun) {
          await store.putItem(fresh)
          await store.appendSnapshotEntries(day, [snapshotEntryFrom(fresh)], zone)
        }
        map.completed[key] = openSameDay.uid
        counts.completedTransition++
        return true
      }

      const startedSameDay = occs.find((i) => i.start?.slice(0, 10) === day)
      if (startedSameDay) {
        map.completed[key] = startedSameDay.uid
        counts.deduped++
        return true
      }

      // No materialized record: complete the virtual occurrence master settled.
      const taken = new Set(occs.map((i) => i.start).filter((s): s is string => Boolean(s)))
      const zoneDay = DateTime.fromISO(day, { zone })
      const from = zoneDay.minus({ days: 1 }).toISODate()!
      const to = zoneDay.plus({ days: 1 }).toISODate()!
      let start: string | undefined
      try {
        const untaken = expandOccurrences(template, from, to).filter((s) => !taken.has(s))
        start =
          untaken.find((s) => s.slice(0, 10) === day) ??
          untaken.find((s) => s.slice(0, 10) === from) ??
          untaken.find((s) => s.slice(0, 10) === to)
      } catch (e) {
        counts.warnings.push(`series reconciliation skipped for "${rec.title.slice(0, 50)}": ${(e as Error).message}`)
        return false
      }
      if (start) {
        const uid = newUid()
        const item: Item = {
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
        if (!dryRun) {
          await store.putItem(item)
          await store.appendSnapshotEntries(day, [snapshotEntryFrom(item)], zone)
        }
        map.completed[key] = uid
        counts.completedTransition++
        return true
      }
      return false
    }

    // --- 5. pull completions -------------------------------------------------------
    for (const rec of completedSince) {
      const key = `${rec.id}|${rec.completedTime}`
      if (map.completed[key]) continue
      const recZone = rec.timeZone || zone
      const completedAt = toNaive(rec.completedTime, recZone)
      const entry = map.open[rec.id]

      if (!entry) {
        // series completions arrive under per-instance ids the map can't know
        if (await reconcileSeriesCompletion(rec, key, completedAt)) continue
      }

      if (entry?.type === 'item') {
        const item = await store.getItem(entry.uid)
        if (item && !item.completedAt) {
          const fresh: Item = { ...item, title: rec.title.trim() || item.title, tags: tagsOf(rec, projectNames) }
          const notes = notesOf(rec)
          if (notes) fresh.notes = notes
          const start = startOf(rec, zone)
          if (start) {
            fresh.start = start
            fresh.duration = DEFAULT_DURATION
          }
          fresh.completedAt = completedAt
          fresh.updatedAt = completedAt
          if (!dryRun) {
            await store.putItem(fresh)
            await store.appendSnapshotEntries(completedAt.slice(0, 10), [snapshotEntryFrom(fresh)], zone)
          }
          counts.completedTransition++
        }
        map.completed[key] = entry.uid
        completedIds.add(rec.id)
        delete map.open[rec.id]
        continue
      }

      // Not an open tada item → new read-only history record.
      const uid = newUid()
      const item = buildItem(rec, uid, projectNames, now, zone, completedAt)
      if (entry?.type === 'template') item.recurrenceOf = entry.uid
      if (!dryRun) {
        await store.putItem(item)
        await store.appendSnapshotEntries(
          completedAt.slice(0, 10),
          [snapshotEntryFrom(item)],
          zone,
        )
      }
      map.completed[key] = uid
      completedIds.add(rec.id)
      counts.completedNew++
    }

    // --- 6. pull open adds + edits (active projects only) --------------------------
    for (const rec of liveOpenActive) {
      const entry = map.open[rec.id]
      if (!entry) {
        if (completedIds.has(rec.id) || justCompleted.has(rec.id)) continue
        const uid = newUid()
        const item = buildItem(rec, uid, projectNames, now, zone)
        if (rec.repeatFlag) {
          item.recurrenceRule = rec.repeatFlag.replace(/^RRULE:/, '')
          delete item.start
          const start = startOf(rec, zone)
          if (start) {
            item.start = start
            item.duration = DEFAULT_DURATION
          }
          if (!dryRun) await store.putTemplate(item)
          map.open[rec.id] = { uid, type: 'template' }
        } else {
          if (!dryRun) await store.putItem(item)
          map.open[rec.id] = { uid, type: 'item' }
        }
        counts.added++
        continue
      }

      // Known task — mirror master edits into the stored item/template.
      const stored =
        entry.type === 'template' ? await store.getTemplate(entry.uid) : await store.getItem(entry.uid)
      if (!stored || stored.completedAt) continue
      const desired: Item = { ...stored }
      desired.title = rec.title.trim() || stored.title
      desired.tags = tagsOf(rec, projectNames)
      const notes = notesOf(rec)
      if (notes) desired.notes = notes
      else delete desired.notes
      const start = startOf(rec, zone)
      // Rollover already floated this item out of its slot; re-applying the same
      // stale TickTick date would make it flap. Only take master's date when it
      // actually changed (legacy parity).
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
      // master's reminders are authoritative (same master-wins rule as title)
      if (rec.reminders?.length) desired.notify = true
      else delete desired.notify
      desired.updatedAt = now

      // item ↔ template transitions: recreate under a fresh uid
      const wantsTemplate = Boolean(rec.repeatFlag)
      if (wantsTemplate !== (entry.type === 'template')) {
        const globalUuid = await localStore.getGlobalUuid(entry.uid)
        if (globalUuid) {
          counts.warnings.push(
            `kind flip skipped for "${rec.title.slice(0, 50)}" — record already drained ` +
              `(global ${globalUuid}); recreate it Core-side (§7.2)`,
          )
          continue
        }
        counts.warnings.push(
          `kind flip for "${rec.title.slice(0, 50)}" (${entry.type} → ${wantsTemplate ? 'template' : 'item'}) — recreated with a new uid`,
        )
        const freshUid = newUid()
        if (!dryRun) {
          await localStore.deleteEntity(entry.type === 'template' ? 'Recurrence' : 'Task', entry.uid)
          const fresh = { ...desired, uid: freshUid }
          if (wantsTemplate) await store.putTemplate(fresh)
          else await store.putItem(fresh)
        }
        map.open[rec.id] = { uid: freshUid, type: wantsTemplate ? 'template' : 'item' }
        counts.updated++
        continue
      }

      if (comparable(desired) !== comparable(stored)) {
        if (!dryRun) {
          if (entry.type === 'template') await store.putTemplate(desired)
          else await store.putItem(desired)
        }
        counts.updated++
      }
    }

    // --- 7. removals: mapped open tasks gone from TickTick entirely (§7.2-aware) ---
    for (const [ttId, entry] of Object.entries(map.open)) {
      if (liveOpenById.has(ttId)) continue
      const entityType = entry.type === 'template' ? 'Recurrence' : 'Task'
      const stored =
        entry.type === 'template' ? await store.getTemplate(entry.uid) : await store.getItem(entry.uid)
      const title = stored?.title?.slice(0, 60) ?? entry.type
      const globalUuid = await localStore.getGlobalUuid(entry.uid)
      if (globalUuid) {
        // Drained: never delete locally (§7.2). Mark cancelled via live Core
        // edit; without Core (offline/not enrolled) leave Core truth alone.
        const client = this.opts.getCoreClient?.() ?? null
        if (!client) {
          counts.warnings.push(
            `removal skipped for "${title}" — already drained and Core is unavailable (§7.2)`,
          )
          continue
        }
        if (!dryRun) {
          try {
            await client.edit(globalUuid, { set: { status: 'cancelled' } })
          } catch (err) {
            counts.warnings.push(
              `removal skipped for "${title}" — Core edit failed: ${(err as Error).message}`,
            )
            continue
          }
          // refresh the read-only local cache to cancelled
          if (stored) {
            const cancelled: Item = { ...stored, status: 'cancelled' }
            const payload = entry.type === 'template'
              ? templateToRecurrencePayload(cancelled, zone)
              : itemToTaskPayload(cancelled, zone)
            await localStore.refreshDrainedCache({
              internal_uuid: entry.uid,
              type: entityType,
              payload,
              client_created_at:
                (stored.createdAt ? toNaiveUtc(stored.createdAt, stored.timeZone || zone) : null) ??
                new Date().toISOString(),
              client_updated_at: new Date().toISOString(),
              revision: 1,
            })
          }
        }
      } else {
        if (!dryRun) await localStore.deleteEntity(entityType, entry.uid)
      }
      delete map.open[ttId]
      counts.removed++
    }

    // --- 8. persist state + log (atomic, inside the store root) ---------------------
    map.sync = {
      ...(map.sync ?? {}),
      lastRun: clockNow.toISOString(),
      lastSuccess: clockNow.toISOString(),
      ...(dryRun ? { dryRun: true } : {}),
    }
    if (!dryRun) {
      await localStore.writeAppLocalJson(MAP_FILE, map)
      await localStore.appendAppLocalLine(
        LOG_FILE,
        JSON.stringify({
          ts: clockNow.toISOString(),
          pushed: counts.pushed,
          completedNew: counts.completedNew,
          completedTransition: counts.completedTransition,
          deduped: counts.deduped,
          added: counts.added,
          updated: counts.updated,
          removed: counts.removed,
          skippedArchived: counts.skippedArchived,
          warnings: counts.warnings,
        }),
      )
    }

    return counts
  }
}

/** One-shot convenience (single instance semantics apply per engine). */
export async function runTickTickSync(opts: TickTickSyncEngineOptions): Promise<SyncCounts> {
  return new TickTickSyncEngine(opts).run()
}
