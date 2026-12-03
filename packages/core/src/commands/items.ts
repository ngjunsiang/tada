import type { Store } from '../store.js'
import type { Ctx } from '../ctx.js'
import type { Command } from './index.js'
import { ItemSchema, SnapshotEntrySchema, Uid, type Item } from '../types.js'
import { CommandError, conflict } from '../errors.js'
import { newUid } from '../ids.js'
import { dayOf, nowNaive, parseDuration, parseWhen } from '../time.js'
import { validateRule } from '../recurrence.js'
import { resolveAny, resolveEditable, resolveForCompletion } from '../resolve.js'

/** Validate an optional client-supplied UUID for offline-first creation ops. */
async function resolveNewUid(store: Store, requested?: string): Promise<string> {
  if (requested === undefined) return newUid()
  if (!Uid.safeParse(requested).success) {
    throw new CommandError(`uid must be a valid UUID, got "${requested}"`)
  }
  if ((await store.getItem(requested)) || (await store.getTemplate(requested))) {
    throw conflict(`uid ${requested} already exists`)
  }
  return requested
}

/** Default duration applied on first scheduling (PRD §11; configurable later). */
export const DEFAULT_DURATION = 'PT1H'

function entryFields(item: Item) {
  return {
    uid: item.uid,
    kind: item.kind,
    title: item.title,
    ...(item.notes !== undefined ? { notes: item.notes } : {}),
    ...(item.start !== undefined ? { start: item.start } : {}),
    ...(item.duration !== undefined ? { duration: item.duration } : {}),
    tags: item.tags,
  }
}

export function snapshotEntryFrom(item: Item) {
  return SnapshotEntrySchema.parse({ ...entryFields(item), outcome: 'done' as const, at: item.completedAt })
}

/** The snapshot entry a cancelled item leaves (§10.57): the don't-do decision
 *  time under `at`, never a check-off. Notes ride along — the decision's
 *  reasoning lives there. */
export function cancelledSnapshotEntryFrom(item: Item, cancelledAt: string) {
  return SnapshotEntrySchema.parse({ ...entryFields(item), outcome: 'cancelled' as const, at: cancelledAt })
}

export async function handleAdd(store: Store, cmd: Command & { op: 'add' }, ctx: Ctx): Promise<Item> {
  const a = cmd.args
  const title = a.title.trim()
  if (!title) throw new CommandError('title must not be empty')
  const kind = a.kind ?? 'task'

  // Follow-on (PRD §10.32): the new item links back to a pre-existing item.
  // Any predecessor status/kind/provenance is fine — the link is written to
  // the new item only, so done/cancelled/imported freeze rules are untouched.
  let followedFrom: string | undefined
  let inheritedTags: string[] = []
  if (a.followsFrom !== undefined) {
    if (a.rrule) throw new CommandError('a series template cannot be a follow-on')
    const { item: pred, isTemplate } = await resolveAny(store, a.followsFrom)
    if (isTemplate) {
      throw conflict(`follow-ons attach to items — ${pred.uid} is a series template`)
    }
    followedFrom = pred.uid
    inheritedTags = pred.tags
  }

  const base = {
    kind,
    title,
    ...(a.notes ? { notes: a.notes } : {}),
    ...(a.notify ? { notify: true } : {}),
    timeZone: ctx.zone,
    status: 'confirmed' as const,
    tags: [...new Set([...inheritedTags, ...(a.tags ?? [])])],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: ctx.now,
    updatedAt: ctx.now,
  }

  if (a.rrule) {
    const rule = validateRule(a.rrule)
    const adopted = a.adopt !== undefined ? await adoptable(store, a.adopt) : undefined
    const start = a.start ? parseWhen(a.start, ctx.zone) : (adopted?.start ?? `${ctx.now.slice(0, 10)}T09:00`)
    const uid = await resolveNewUid(store, a.uid)
    const template = ItemSchema.parse({
      ...base,
      uid,
      start,
      duration: a.duration ? parseDuration(a.duration) : DEFAULT_DURATION,
      recurrenceRule: rule,
    })
    await store.putTemplate(template)
    if (adopted) {
      // §10.55: the item stays on the timeline as the series' first,
      // materialized occurrence — recurrenceOf both links it and suppresses
      // the template's virtual twin at that start; a floating item gains the
      // anchor slot so the suppression actually applies.
      const stamped: Item = {
        ...adopted,
        start,
        recurrenceOf: template.uid,
        updatedAt: ctx.now,
      }
      await store.putItem(ItemSchema.parse(stamped))
    }
    return template
  }
  if (a.adopt !== undefined) throw new CommandError('--adopt needs --rrule: adoption makes the item a series\' first occurrence')

  const start = a.start ? parseWhen(a.start, ctx.zone) : undefined
  const uid = await resolveNewUid(store, a.uid)
  const item = ItemSchema.parse({
    ...base,
    uid,
    ...(start ? { start, duration: a.duration ? parseDuration(a.duration) : DEFAULT_DURATION } : {}),
    ...(a.defer ? { appearAfter: parseDate(a.defer) } : {}),
    ...(followedFrom ? { followedFrom } : {}),
  })
  await store.putItem(item)
  return item
}

function parseDate(s: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new CommandError(`date must be YYYY-MM-DD, got "${s}"`)
  }
  return s
}

/** The item a new series adopts as its first occurrence (§10.55): an open,
 *  tada-created, not-yet-linked item — same freeze lines as the edit op,
 *  plus "already belongs to a series". Its content was mastered by args. */
async function adoptable(store: Store, ref: string): Promise<Item> {
  const { item, isTemplate } = await resolveAny(store, ref)
  if (isTemplate) throw conflict(`adopt an item, not a series — ${item.uid} is already a template`)
  if (item.completedAt) throw conflict(`item ${item.uid} is done and frozen`)
  if (item.status === 'cancelled') throw conflict(`item ${item.uid} is cancelled and frozen`)
  if (item.source === 'ticktick') {
    throw conflict(`${item.uid} is imported from TickTick — its series is mastered there, not adoptable`)
  }
  if (item.recurrenceOf !== undefined) {
    throw conflict(`${item.uid} is already an occurrence of series ${item.recurrenceOf}`)
  }
  return item
}

export async function handleDone(store: Store, cmd: Command & { op: 'done' }, ctx: Ctx) {
  const { item, materialized } = await resolveForCompletion(store, cmd.args.ref, ctx, cmd.args.uid)
  if (item.kind !== 'task') {
    throw new CommandError(`${item.uid} is an event — events are reconciled in review, not completed`)
  }
  if (item.completedAt) {
    return { item, snapshotDate: dayOf(item.completedAt), alreadyDone: true, materialized: false }
  }
  const completedAt = ctx.now
  const updated: Item = { ...item, completedAt, updatedAt: completedAt }
  await store.putItem(updated)
  const snapshotDate = dayOf(completedAt)
  await store.appendSnapshotEntries(snapshotDate, [snapshotEntryFrom(updated)], ctx.zone)
  return { item: updated, snapshotDate, alreadyDone: false, materialized }
}

export async function handleCancel(
  store: Store,
  cmd: Command & { op: 'cancel' },
  ctx: Ctx,
): Promise<{ item: Item; snapshotDate?: string }> {
  const { item, isTemplate } = await resolveAny(store, cmd.args.ref)
  // Ending a series (§10.54): the template flips to cancelled — it stops
  // generating occurrences (and its outstanding toasts retract via §10.51)
  // while its materialized history stays frozen. TickTick-derived series are
  // master-owned there, same rule as imported items. A template is not an
  // occurrence, so ending a series writes no snapshot entry (§10.57).
  if (isTemplate) {
    if (item.source === 'ticktick') {
      throw conflict(`${item.uid} is imported from TickTick — end the series there and sync`)
    }
    if (item.status === 'cancelled') return { item } // idempotent, like done
    const cancelled: Item = { ...item, status: 'cancelled', updatedAt: ctx.now }
    await store.putTemplate(cancelled)
    return { item: cancelled }
  }
  if (item.completedAt) throw conflict(`item ${item.uid} is done and frozen`)
  if (item.status === 'cancelled') throw conflict(`item ${item.uid} is cancelled and frozen`)
  const updated: Item = { ...item, status: 'cancelled', updatedAt: ctx.now }
  await store.putItem(updated)
  // §10.57: the don't-do decision enters the day's snapshot like a done does —
  // deciding not to carry something out is history the same way finishing it is.
  await store.appendSnapshotEntries(dayOf(ctx.now), [cancelledSnapshotEntryFrom(updated, ctx.now)], ctx.zone)
  return { item: updated, snapshotDate: dayOf(ctx.now) }
}

/** Edit title/notes on a live item, or (§10.54) any content field on a
 *  tada-created series template. TickTick-imported items and series are
 *  frozen either way: their content is master-owned there, and the next
 *  sync's edit-mirror would silently overwrite any tada-side change. An
 *  empty-notes string clears the notes field (same shape the sync mirror
 *  uses). */
export async function handleEdit(store: Store, cmd: Command & { op: 'edit' }, ctx: Ctx): Promise<Item> {
  const a = cmd.args
  const { item, isTemplate } = await resolveAny(store, a.ref)
  if (isTemplate) return await editTemplate(store, a, item, ctx)
  if (item.completedAt) throw conflict(`item ${item.uid} is done and frozen`)
  if (item.status === 'cancelled') throw conflict(`item ${item.uid} is cancelled and frozen`)
  if (item.source === 'ticktick') {
    throw conflict(`${item.uid} is imported from TickTick — edit it there and sync`)
  }
  const title = a.title?.trim()
  if (title !== undefined && !title) throw new CommandError('title must not be empty')
  if (a.title === undefined && a.notes === undefined) {
    throw new CommandError('nothing to edit — pass title and/or notes')
  }
  const updated: Item = { ...item, updatedAt: ctx.now }
  if (title) updated.title = title
  if (a.notes !== undefined) {
    const notes = a.notes.trim()
    if (notes) updated.notes = notes
    else delete updated.notes
  }
  await store.putItem(updated)
  return updated
}

/** Template edit (§10.54): title/notes plus the series-defining fields.
 *  Moving the anchor start re-stamps it without a reschedule marker —
 *  occurrences are expanded from the template on demand, so nothing else is
 *  rewritten, and the notify sweep's staleness check (§10.50/§10.51) re-arms
 *  or retracts its toasts. An empty recurrenceRule is rejected: ending a
 *  series is the cancel op, not a rule-less template. */
async function editTemplate(
  store: Store,
  a: { title?: string; notes?: string; recurrenceRule?: string; start?: string; duration?: string; notify?: boolean },
  template: Item,
  ctx: Ctx,
): Promise<Item> {
  if (template.source === 'ticktick') {
    throw conflict(`${template.uid} is imported from TickTick — edit the series there and sync`)
  }
  if (template.status === 'cancelled') throw conflict(`series ${template.uid} is cancelled and frozen`)
  const touched =
    a.title !== undefined ||
    a.notes !== undefined ||
    a.recurrenceRule !== undefined ||
    a.start !== undefined ||
    a.duration !== undefined ||
    a.notify !== undefined
  if (!touched) {
    throw new CommandError('nothing to edit — pass title, notes, recurrenceRule, start, duration and/or notify')
  }
  const title = a.title?.trim()
  if (title !== undefined && !title) throw new CommandError('title must not be empty')
  const updated: Item = { ...template, updatedAt: ctx.now }
  if (title) updated.title = title
  if (a.notes !== undefined) {
    const notes = a.notes.trim()
    if (notes) updated.notes = notes
    else delete updated.notes
  }
  if (a.recurrenceRule !== undefined) updated.recurrenceRule = validateRule(a.recurrenceRule)
  if (a.start !== undefined) updated.start = parseWhen(a.start, ctx.zone)
  if (a.duration !== undefined) updated.duration = parseDuration(a.duration)
  if (a.notify !== undefined) {
    if (a.notify) updated.notify = true
    else delete updated.notify
  }
  const parsed = ItemSchema.parse(updated)
  await store.putTemplate(parsed)
  return parsed
}

export async function handleSchedule(store: Store, cmd: Command & { op: 'schedule' }, ctx: Ctx): Promise<Item> {
  const item = await resolveEditable(store, cmd.args.ref)
  const start = parseWhen(cmd.args.when, ctx.zone)
  const reschedules = [...item.reschedules]
  if (item.start && item.start !== start) {
    reschedules.push({ from: item.start, to: start, at: nowNaive(ctx.zone) })
  }
  const updated: Item = ItemSchema.parse({
    ...item,
    start,
    duration: cmd.args.duration ? parseDuration(cmd.args.duration) : (item.duration ?? DEFAULT_DURATION),
    reschedules,
    updatedAt: ctx.now,
  })
  await store.putItem(updated)
  return updated
}

/** Pull a scheduled task back to the floating frame: silently clears `start`
 *  (no recovery marker — the user-confirmed UX), keeping duration for reuse. */
export async function handleUnschedule(store: Store, cmd: Command & { op: 'unschedule' }, ctx: Ctx): Promise<Item> {
  const item = await resolveEditable(store, cmd.args.ref)
  if (item.kind !== 'task') {
    throw new CommandError(`${item.uid} is an event — events are reconciled in review, not unscheduled`)
  }
  if (!item.start) return item
  const updated: Item = { ...item, updatedAt: ctx.now }
  delete updated.start
  await store.putItem(updated)
  return updated
}

export async function handleDefer(store: Store, cmd: Command & { op: 'defer' }, ctx: Ctx): Promise<Item> {
  const item = await resolveEditable(store, cmd.args.ref)
  const appearAfter = parseDate(cmd.args.date)
  const updated: Item = { ...item, appearAfter, updatedAt: ctx.now }
  await store.putItem(updated)
  return updated
}

export async function handleFocus(store: Store, cmd: Command & { op: 'focus' }, ctx: Ctx): Promise<Item> {
  const item = await resolveEditable(store, cmd.args.ref)
  if (item.start) throw conflict('focus applies to floating items only (PRD §11)')
  const next =
    cmd.args.on !== undefined ? cmd.args.on : cmd.args.off !== undefined ? !cmd.args.off : !item.focus
  const updated: Item = { ...item, focus: next, updatedAt: ctx.now }
  await store.putItem(updated)
  return updated
}

/** Toggle the start-time notification flag (PRD §6.1). Scheduled items and
 *  series templates (§10.54 — virtual occurrences fire against the template's
 *  flag). Notify is tada-native metadata: TickTick-derived series can toggle
 *  it like imported items can, only their content stays frozen. */
export async function handleNotify(store: Store, cmd: Command & { op: 'notify' }, ctx: Ctx): Promise<Item> {
  const { item, isTemplate } = await resolveAny(store, cmd.args.ref)
  if (item.completedAt) throw conflict(`item ${item.uid} is done and frozen`)
  if (item.status === 'cancelled') {
    throw conflict(`${isTemplate ? 'series' : 'item'} ${item.uid} is cancelled and frozen`)
  }
  if (!item.start) throw conflict('notify applies to scheduled items only — nothing to notify about while floating')
  const next =
    cmd.args.on !== undefined ? cmd.args.on : cmd.args.off !== undefined ? !cmd.args.off : !item.notify
  const { notify, ...rest } = item
  const updated: Item = { ...rest, ...(next ? { notify: true } : {}), updatedAt: ctx.now }
  if (isTemplate) await store.putTemplate(updated)
  else await store.putItem(updated)
  return updated
}

/** Add/remove one tag — tada-created open items and series templates (§10.54).
 *  Imported items' tags are master-owned in TickTick (the sync mirror re-stamps
 *  them from the record on every run), so a tada-side change there would be
 *  silently reverted — same rule as the edit op. */
export async function handleTag(store: Store, cmd: Command & { op: 'tag' }, ctx: Ctx): Promise<Item> {
  const { item, isTemplate } = await resolveAny(store, cmd.args.ref)
  if (item.completedAt) throw conflict(`item ${item.uid} is done and frozen`)
  if (item.status === 'cancelled') {
    throw conflict(`${isTemplate ? 'series' : 'item'} ${item.uid} is cancelled and frozen`)
  }
  if (item.source === 'ticktick') {
    throw conflict(`${item.uid} is imported from TickTick — manage its tags there and sync`)
  }
  const tag = cmd.args.tag.trim()
  if (!tag) throw new CommandError('tag must not be empty')
  let tags: string[]
  if (cmd.args.action === 'add') {
    if (item.tags.includes(tag)) return item
    tags = [...item.tags, tag]
  } else {
    if (!item.tags.includes(tag)) return item
    tags = item.tags.filter((t) => t !== tag)
  }
  const updated: Item = { ...item, tags, updatedAt: ctx.now }
  if (isTemplate) await store.putTemplate(updated)
  else await store.putItem(updated)
  return updated
}

/** Bidirectional plain refs among all listed items (PRD §8). */
export async function handleLink(store: Store, cmd: Command & { op: 'link' }, ctx: Ctx): Promise<Item[]> {
  const refs = cmd.args.refs
  if (refs.length < 2) throw new CommandError('link needs at least two item refs')
  const items = []
  for (const ref of refs) items.push(await resolveEditable(store, ref))
  const uids = new Set(items.map((i) => i.uid))
  if (uids.size !== items.length) throw new CommandError('cannot link an item to itself')

  const updated: Item[] = []
  for (const item of items) {
    const others = items.filter((o) => o.uid !== item.uid)
    const existing = new Set(item.refs.map((r) => `${r.rel}:${r.uid}`))
    const additions = others
      .filter((o) => !existing.has(`relates-to:${o.uid}`))
      .map((o) => ({ rel: 'relates-to', uid: o.uid }))
    const next: Item = { ...item, refs: [...item.refs, ...additions], updatedAt: ctx.now }
    await store.putItem(next)
    updated.push(next)
  }
  return updated
}

/** Attach/detach a follow-on link after creation, or insert a new item into an
 *  existing link (PRD §10.35/§10.53). The link lives on the successor only, so
 *  the predecessor — of any status/provenance — is never written;
 *  `followedFrom` is tada-native metadata (TickTick has no such field), which
 *  is why this op is deliberately looser than resolveEditable: done/cancelled/
 *  imported successors are linkable, templates are not. Attach can make a
 *  cycle — walk the predecessor chain from the candidate and conflict if it
 *  reaches the successor. Insert cannot: a brand-new node between the
 *  successor and its predecessor closes a loop only if one already existed. */
export async function handleFollowon(store: Store, cmd: Command & { op: 'followon' }, ctx: Ctx): Promise<Item> {
  const { after, detach, insert, tags } = cmd.args
  const modes = (after !== undefined ? 1 : 0) + (detach ? 1 : 0) + (insert !== undefined ? 1 : 0)
  if (modes === 0) {
    throw new CommandError('nothing to do — pass exactly one of --after <predecessor>, --detach, or --insert <title>')
  }
  if (modes > 1) {
    throw new CommandError('pass exactly one of --after <predecessor>, --detach, or --insert <title>')
  }

  const { item, isTemplate } = await resolveAny(store, cmd.args.ref)
  if (isTemplate) {
    throw conflict(`follow-ons attach to items — ${item.uid} is a series template`)
  }

  if (detach) {
    if (item.followedFrom === undefined) return item // idempotent, like tag remove
    const removed: Item = { ...item, updatedAt: ctx.now }
    delete removed.followedFrom
    await store.putItem(removed)
    return removed
  }

  if (insert !== undefined) {
    if (item.followedFrom === undefined) {
      throw conflict(`${item.uid} has no predecessor — nothing to insert between (add a follow-on instead)`)
    }
    const pred = await store.getItem(item.followedFrom)
    if (!pred) {
      throw conflict(`${item.uid} follows a missing item — detach first, then link anew`)
    }
    // creation via the add op: floating task, inherits the predecessor's
    // tags, typed #tags merge in (same rules as any follow-on)
    const created = await handleAdd(
      store,
      { op: 'add', args: { title: insert, tags, followsFrom: pred.uid, ...(cmd.args.uid ? { uid: cmd.args.uid } : {}) } },
      ctx,
    )
    const updated: Item = { ...item, followedFrom: created.uid, updatedAt: ctx.now }
    await store.putItem(updated)
    return created
  }

  const { item: pred, isTemplate: predTemplate } = await resolveAny(store, after!)
  if (predTemplate) {
    throw conflict(`follow-ons attach to items — ${pred.uid} is a series template`)
  }
  if (pred.uid === item.uid) throw conflict('an item cannot follow on from itself')
  if (item.followedFrom === pred.uid) return item // idempotent, like tag add
  if (item.followedFrom !== undefined) {
    throw conflict(`${item.uid} already follows ${item.followedFrom} — detach first`)
  }

  // cycle walk: the chain is a forest (one predecessor pointer per item), so
  // a loop closes exactly when the candidate's ancestor chain reaches the
  // successor. seen guards against a corrupted (already-cyclic) store.
  let cursor = pred
  const seen = new Set<string>()
  while (cursor.followedFrom !== undefined && cursor.followedFrom !== item.uid) {
    if (seen.has(cursor.followedFrom)) break
    seen.add(cursor.followedFrom)
    const next = await store.getItem(cursor.followedFrom)
    if (!next) break // dangling link ends the walk
    cursor = next
  }
  if (cursor.followedFrom === item.uid) {
    throw conflict(`would create a circular chain — ${item.uid} is already in ${pred.uid}'s chain`)
  }

  const updated: Item = { ...item, followedFrom: pred.uid, updatedAt: ctx.now }
  await store.putItem(updated)
  return updated
}
