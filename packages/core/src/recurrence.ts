import * as rruleModule from 'rrule'

// rrule ships CJS under Node ESM interop (classes sit on .default) while
// browser bundlers (Vite/Rollup) resolve its ESM entry (named export directly).
const rruleDefault = (rruleModule as unknown as { default?: typeof rruleModule }).default
const RRule = rruleDefault?.RRule ?? rruleModule.RRule

import { Uid, type Item, type Occurrence } from './types.js'
import type { Store } from './store.js'
import type { Ctx } from './ctx.js'
import { CommandError, conflict, notFound } from './errors.js'
import { newUid } from './ids.js'
import { dayOf } from './time.js'
import type { LocalDate, Naive } from './types.js'

/** Treat naive wall-clock as UTC for recurrence math: RRULE then expands on
 *  stable wall-clock times, which is what a recurring appointment means. */
const inflate = (naive: string): Date => new Date(`${naive}:00Z`)
const deflate = (d: Date): Naive => d.toISOString().slice(0, 16)

export function expandOccurrences(
  template: Item,
  fromDay: LocalDate,
  toDay: LocalDate,
): Naive[] {
  if (!template.recurrenceRule) {
    throw new CommandError(`item ${template.uid} is not a series template`)
  }
  // A cancelled series generates nothing: no occurrence rows, no reminder
  // fires, and (via materialize's expansion check) no completions — while
  // the staleness predicate (§10.51) sees every virtual slot go stale and
  // retracts its outstanding toasts. Existing materialized occurrences are
  // untouched frozen history.
  if (template.status === 'cancelled') return []
  const text = template.recurrenceRule.replace(/^rrule:/i, '').trim()
  const parsed = RRule.parseString(text) as Record<string, unknown>
  const dtstart = template.start ? inflate(template.start) : inflate(`${fromDay}T00:00`)
  const rule = new RRule({ ...parsed, dtstart } as ConstructorParameters<typeof RRule>[0])
  return rule
    .between(inflate(`${fromDay}T00:00`), inflate(`${toDay}T23:59`), true)
    .map(deflate)
    .sort()
}

/** Write-time validation (§10.54): a recurrence rule must fully parse before
 *  it reaches the store — a FREQ=-prefixed but unparsable rule would otherwise
 *  500 every later day-query expansion. Accepts the optional "rrule:" prefix
 *  expandOccurrences does; returns the normalized rule text. */
export function validateRule(text: string): string {
  const stripped = text.replace(/^rrule:/i, '').trim()
  if (!/^FREQ=/i.test(stripped)) {
    throw new CommandError('recurrence rule must contain FREQ=, e.g. "FREQ=WEEKLY;BYDAY=MO"')
  }
  try {
    const parsed = RRule.parseString(stripped) as Record<string, unknown>
    new RRule({ ...parsed, dtstart: new Date('2026-01-01T00:00:00Z') })
  } catch (e) {
    throw new CommandError(`invalid recurrence rule "${text}": ${(e as Error).message}`)
  }
  return stripped
}

/** Uids of already-materialized occurrence starts for a template. */
async function materializedStarts(store: Store, templateUid: string): Promise<Set<Naive>> {
  const starts = new Set<Naive>()
  for (const item of await store.listItems()) {
    if (item.recurrenceOf === templateUid && item.start) starts.add(item.start)
  }
  return starts
}

/** Virtual occurrences of every series falling on `day`, minus materialized ones. */
export async function occurrencesOnDay(store: Store, day: LocalDate): Promise<Occurrence[]> {
  const out: Occurrence[] = []
  for (const template of await store.listTemplates()) {
    const taken = await materializedStarts(store, template.uid)
    for (const start of expandOccurrences(template, day, day)) {
      if (taken.has(start)) continue
      out.push({
        templateUid: template.uid,
        start,
        title: template.title,
        kind: template.kind,
        duration: template.duration,
        ...(template.source ? { source: template.source } : {}),
      })
    }
  }
  out.sort((a, b) => a.start.localeCompare(b.start))
  return out
}

/**
 * Materialize one occurrence of a series (PRD §5.2): write a new item with its
 * own uid, concrete start, and recurrenceOf → template. The template is untouched.
 */
export async function materializeOccurrence(
  store: Store,
  template: Item,
  start: Naive,
  ctx: Ctx,
  requestedUid?: string,
): Promise<Item> {
  const hits = expandOccurrences(template, dayOf(start), dayOf(start))
  if (!hits.includes(start)) {
    throw notFound(`series ${template.uid} has no occurrence at ${start}`)
  }
  let uid: string
  if (requestedUid !== undefined) {
    if (!Uid.safeParse(requestedUid).success) {
      throw new CommandError(`uid must be a valid UUID, got "${requestedUid}"`)
    }
    if ((await store.getItem(requestedUid)) || (await store.getTemplate(requestedUid))) {
      throw conflict(`uid ${requestedUid} already exists`)
    }
    uid = requestedUid
  } else {
    uid = newUid()
  }
  const item: Item = {
    uid,
    kind: template.kind,
    title: template.title,
    ...(template.notes !== undefined ? { notes: template.notes } : {}),
    ...(template.notify ? { notify: true } : {}),
    start,
    duration: template.duration ?? 'PT1H',
    timeZone: template.timeZone,
    status: 'confirmed',
    tags: [...template.tags],
    refs: template.refs.map((r) => ({ ...r })),
    recoveries: [],
    reschedules: [],
    recurrenceOf: template.uid,
    ...(template.source ? { source: template.source } : {}),
    createdAt: ctx.now,
    updatedAt: ctx.now,
  }
  await store.putItem(item)
  return item
}
