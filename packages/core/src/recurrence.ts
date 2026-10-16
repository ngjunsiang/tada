import * as rruleModule from 'rrule'

// rrule ships CJS and its named exports aren't statically detectable under
// Node ESM interop — the real classes sit on the default (module.exports) binding.
const { RRule } = (rruleModule as unknown as { default: typeof rruleModule }).default

import type { Item, Occurrence } from './types.js'
import type { Store } from './store.js'
import type { Ctx } from './ctx.js'
import { CommandError, notFound } from './errors.js'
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
  const text = template.recurrenceRule.replace(/^rrule:/i, '').trim()
  const parsed = RRule.parseString(text) as Record<string, unknown>
  const dtstart = template.start ? inflate(template.start) : inflate(`${fromDay}T00:00`)
  const rule = new RRule({ ...parsed, dtstart } as ConstructorParameters<typeof RRule>[0])
  return rule
    .between(inflate(`${fromDay}T00:00`), inflate(`${toDay}T23:59`), true)
    .map(deflate)
    .sort()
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
): Promise<Item> {
  const hits = expandOccurrences(template, dayOf(start), dayOf(start))
  if (!hits.includes(start)) {
    throw notFound(`series ${template.uid} has no occurrence at ${start}`)
  }
  const item: Item = {
    uid: newUid(),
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
