import type { Store } from '../store.js'
import type { Ctx } from '../ctx.js'
import type { Command } from './index.js'
import type {
  Item,
  ListDayResult,
  ReviewEventRow,
  ReviewFloatedRow,
  ReviewOutcome,
  ReviewReport,
  SearchHit,
} from '../types.js'
import { CommandError } from '../errors.js'
import { dayOf } from '../time.js'
import type { LocalDate } from '../types.js'
import { occurrencesOnDay } from '../recurrence.js'
import { resolveAny } from '../resolve.js'

function hasAllTags(tags: string[], filter?: string[]): boolean {
  if (!filter || filter.length === 0) return true
  return filter.every((t) => tags.includes(t))
}

function isDeferred(item: Item, day: LocalDate): boolean {
  return item.appearAfter !== undefined && item.appearAfter > day
}

/** Frame order: focus first, then newest-added on top (stack semantics).
 *  createdAt only has minute resolution, so uuidv7 uids break ties — they are
 *  monotonic within the process, so lexicographic order = creation order. */
export function floatingItems(items: Item[], today: LocalDate): Item[] {
  return items
    .filter(
      (i) =>
        !i.start &&
        !i.completedAt &&
        i.status !== 'cancelled' &&
        !isDeferred(i, today),
    )
    .sort(
      (a, b) =>
        Number(b.focus ?? false) - Number(a.focus ?? false) ||
        b.createdAt.localeCompare(a.createdAt) ||
        b.uid.localeCompare(a.uid),
    )
}

export async function dayView(store: Store, day: LocalDate): Promise<ListDayResult> {
  const items = await store.listItems()
  const scheduled = items
    .filter((i) => i.start && dayOf(i.start) === day && !isDeferred(i, day))
    .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? '') || a.createdAt.localeCompare(b.createdAt))
  // Deferred items surface on their appearAfter date (PRD §10.33): the future
  // timeline hosts them so defer keeps the frame clear without hiding anything.
  // Floating + open only — a scheduled item surfaces via its start slot instead.
  const deferred = items
    .filter((i) => !i.start && !i.completedAt && i.status !== 'cancelled' && i.appearAfter === day)
    .sort(
      (a, b) =>
        Number(b.focus ?? false) - Number(a.focus ?? false) ||
        b.createdAt.localeCompare(a.createdAt) ||
        b.uid.localeCompare(a.uid),
    )
  const occurrences = await occurrencesOnDay(store, day)
  const snap = await store.getSnapshot(day)
  const done = [...(snap?.entries ?? [])].sort((a, b) => a.at.localeCompare(b.at))
  return { date: day, scheduled, deferred, occurrences, done }
}

export async function handleList(store: Store, cmd: Command & { op: 'list' }, ctx: Ctx) {
  const a = cmd.args
  const modes = [a.floating, a.day !== undefined, a.all].filter(Boolean).length
  if (modes > 1) throw new CommandError('--floating, --day and --all are mutually exclusive')
  const today = ctx.now.slice(0, 10)

  if (a.floating) {
    const items = floatingItems(await store.listItems(), today).filter((i) =>
      hasAllTags(i.tags, a.tags),
    )
    return { type: 'floating' as const, date: today, items }
  }
  if (a.day !== undefined) {
    const day = a.day
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new CommandError('--day must be YYYY-MM-DD')
    const result = await dayView(store, day)
    if (a.tags) {
      result.scheduled = result.scheduled.filter((i) => hasAllTags(i.tags, a.tags))
      result.deferred = result.deferred.filter((i) => hasAllTags(i.tags, a.tags))
      result.done = result.done.filter((e) => hasAllTags(e.tags, a.tags))
      // occurrences inherit template tags lazily; keep them unfiltered in v0.1
    }
    return { type: 'day' as const, day: result }
  }
  if (a.all) {
    const items = (await store.listItems())
      .filter((i) => hasAllTags(i.tags, a.tags))
      .sort((a2, b) => b.createdAt.localeCompare(a2.createdAt))
    const templates = (await store.listTemplates())
      .filter((i) => hasAllTags(i.tags, a.tags))
      .sort((a2, b) => b.createdAt.localeCompare(a2.createdAt))
    return { type: 'items' as const, items, templates }
  }
  // default: today — the frame plus the day
  const floating = floatingItems(await store.listItems(), today).filter((i) =>
    hasAllTags(i.tags, a.tags),
  )
  const day = await dayView(store, today)
  return { type: 'today' as const, date: today, floating, day }
}

export async function handleShow(store: Store, cmd: Command & { op: 'show' }) {
  const { item, isTemplate } = await resolveAny(store, cmd.args.ref)
  // Chain enrichment (PRD §10.32): follow-ons in creation order; the
  // predecessor resolved when this item is itself a follow-on (null =
  // dangling, e.g. a sync removal deleted it).
  const items = await store.listItems()
  const followons = items
    .filter((i) => i.followedFrom === item.uid)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.uid.localeCompare(b.uid))
  const predecessor =
    item.followedFrom !== undefined ? ((await store.getItem(item.followedFrom)) ?? null) : undefined
  // Series link (PRD §10.72): on an occurrence, resolve the parent template
  // (null = dangling, e.g. a sync removal deleted the template). Absent on
  // plain items and templates.
  const series =
    item.recurrenceOf !== undefined ? ((await store.getTemplate(item.recurrenceOf)) ?? null) : undefined
  // Occurrence history (PRD §10.62): on a template, the materialized
  // occurrences — the items carrying `recurrenceOf` → this uid — in start
  // order, oldest first. The same single scan as the followons above; done
  // occurrences stay live items, so the history is complete without
  // touching snapshots. Absent on plain items.
  const occurrences = isTemplate
    ? items
        .filter((i) => i.recurrenceOf === item.uid)
        .sort((a, b) => (a.start ?? '').localeCompare(b.start ?? '') || a.createdAt.localeCompare(b.createdAt))
    : undefined
  return {
    type: 'item' as const,
    item,
    isTemplate,
    followons,
    ...(occurrences !== undefined ? { occurrences } : {}),
    ...(item.followedFrom !== undefined ? { predecessor } : {}),
    ...(item.recurrenceOf !== undefined ? { series } : {}),
  }
}

/** One scan over live items: uid → number of follow-ons (PRD §10.32),
 *  plus uid → predecessor title for follow-ons whose predecessor is still
 *  open (§10.74) — powers the timeline's blocked styling and its done gate.
 *  A predecessor blocks while it exists and is neither done nor cancelled;
 *  dangling links and series templates never block (nothing to wait on). */
export async function handleChains(store: Store) {
  const counts: Record<string, number> = {}
  const byUid = new Map<string, Item>()
  for (const i of await store.listItems()) {
    byUid.set(i.uid, i)
    if (i.followedFrom !== undefined) counts[i.followedFrom] = (counts[i.followedFrom] ?? 0) + 1
  }
  const blocked: Record<string, string> = {}
  for (const i of byUid.values()) {
    if (i.followedFrom === undefined) continue
    const pred = byUid.get(i.followedFrom)
    if (!pred || pred.recurrenceRule !== undefined) continue
    if (pred.completedAt !== undefined || pred.status === 'cancelled') continue
    blocked[i.uid] = pred.title
  }
  return { type: 'chains' as const, counts, blocked }
}

/** One scan over live items + templates: tag → number of items carrying it
 *  (PRD §10.34). Powers the detail card's tag picker — suggestions come from
 *  tags already in use, most-used first. Snapshots are skipped: done entries
 *  are history, and the scan would walk thousands of daily rows. */
export async function handleTags(store: Store) {
  const counts: Record<string, number> = {}
  for (const i of await store.listItems()) {
    for (const t of i.tags) counts[t] = (counts[t] ?? 0) + 1
  }
  for (const t of await store.listTemplates()) {
    for (const tag of t.tags) counts[tag] = (counts[tag] ?? 0) + 1
  }
  return { type: 'tags' as const, counts }
}

export async function handleReview(store: Store, cmd: Command & { op: 'review' }, ctx: Ctx): Promise<{ type: 'review'; report: ReviewReport }> {
  const date: LocalDate = cmd.args.date ?? ctx.now.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new CommandError('date must be YYYY-MM-DD')

  const events: ReviewEventRow[] = []
  for (const item of await store.listItems()) {
    const onDayByStart = item.start && dayOf(item.start) === date
    const rescheduledFromDay = item.reschedules.some((r) => dayOf(r.from) === date)
    if (!onDayByStart && !rescheduledFromDay) continue

    const reschedFromDay = [...item.reschedules]
      .filter((r) => dayOf(r.from) === date)
      .sort((a, b) => a.at.localeCompare(b.at))
      .at(-1)

    let outcome: ReviewOutcome
    let rescheduledTo: string | undefined
    if (item.completedAt && dayOf(item.completedAt) === date) {
      outcome = 'done'
    } else if (item.status === 'cancelled') {
      outcome = 'cancelled'
    } else if (reschedFromDay) {
      outcome = 'rescheduled'
      rescheduledTo = item.start
    } else if (onDayByStart) {
      outcome = item.kind === 'event' ? 'unreviewed' : 'open'
    } else {
      continue
    }
    events.push({ item, outcome, rescheduledTo })
  }
  events.sort((a, b) => (a.item.start ?? '').localeCompare(b.item.start ?? ''))

  // Separate pass: swept items have no start left, so they never enter the
  // events loop above — floated rows key purely on recovery markers.
  const floated: ReviewFloatedRow[] = []
  for (const item of await store.listItems()) {
    for (const r of item.recoveries.filter((r) => r.date === date)) {
      floated.push({ item, was: r.scheduledStart })
    }
  }

  const snap = await store.getSnapshot(date)
  const done = [...(snap?.entries ?? [])].sort((a, b) => a.at.localeCompare(b.at))

  return {
    type: 'review',
    report: { date, zone: ctx.zone, events, done, floated },
  }
}

export async function handleSearch(store: Store, cmd: Command & { op: 'search' }): Promise<{ type: 'search'; hits: SearchHit[] }> {
  const terms = cmd.args.query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) throw new CommandError('empty query')
  // Full-text across title/notes/tags (PRD §7.4): one haystack, all terms must appear.
  const matches = (hay: string): boolean => terms.every((t) => hay.includes(t))
  const itemHay = (i: Item): string => [i.title, i.notes ?? '', ...i.tags].join(' ').toLowerCase()
  const itemMatches = (i: Item): boolean => matches(itemHay(i))

  const hits: SearchHit[] = []
  for (const item of await store.listItems()) {
    if (itemMatches(item)) {
      hits.push({ source: 'item', uid: item.uid, title: item.title, item })
    }
  }
  for (const t of await store.listTemplates()) {
    if (itemMatches(t)) {
      hits.push({ source: 'series', uid: t.uid, title: t.title, item: t })
    }
  }
  for (const date of await store.listSnapshotDates()) {
    const snap = await store.getSnapshot(date)
    for (const e of snap?.entries ?? []) {
      const hay = [e.title, e.notes ?? '', ...e.tags].join(' ').toLowerCase()
      if (matches(hay)) {
        hits.push({ source: 'snapshot', uid: e.uid, title: e.title, date, entry: e })
      }
    }
  }
  return { type: 'search', hits: hits.slice(0, 100) }
}

/**
 * Read-only drain surface for the memogarden lane: open items plus items
 * resolved within a trailing window, and every series template. The window
 * re-observes completions so the memogarden-side conversion lane can land
 * them same-day; the importer's snapshot day-walk remains the outage
 * backstop (resolved_within misses items resolved during an outage longer
 * than the window). Read-only by design — memogarden drains tada, never
 * the reverse.
 */
export async function handleInventory(store: Store, cmd: Command & { op: 'inventory' }, ctx: Ctx) {
  const a = cmd.args
  const resolvedWithin = a.resolvedWithin ?? 2
  if (!Number.isFinite(resolvedWithin) || resolvedWithin < 1 || resolvedWithin > 365) {
    throw new CommandError('resolvedWithin must be a number between 1 and 365')
  }
  // Naive local wall times compared as local Dates — consistent with the
  // store zone (serve passes the process zone; the importer reads it from
  // /health).
  const cutoff = new Date(`${ctx.now}:00`).getTime() - resolvedWithin * 86_400_000
  const items = (await store.listItems())
    .filter((i) => !i.completedAt || new Date(`${i.completedAt}:00`).getTime() >= cutoff)
    .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
  const templates = (await store.listTemplates())
    .sort((x, y) => y.createdAt.localeCompare(x.createdAt))
  return { type: 'items' as const, items, templates }
}
