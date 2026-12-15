import type { Store } from './store.js'
import type { Item } from './types.js'
import { CommandError, conflict, notFound } from './errors.js'
import type { Naive } from './types.js'
import { materializeOccurrence } from './recurrence.js'
import { normalizeOccurrenceStart } from './time.js'
import type { Ctx } from './ctx.js'

/** Refs look like "<uid-prefix>" or "<uid-prefix>@<2026-10-14T09:00>". */
export function splitOccurrenceRef(ref: string): { uidPrefix: string; start?: Naive } {
  const at = ref.indexOf('@')
  if (at === -1) return { uidPrefix: ref }
  return { uidPrefix: ref.slice(0, at), start: ref.slice(at + 1) }
}

interface Resolved {
  item: Item
  isTemplate: boolean
}

/** Resolve a uid prefix against live items and series templates. */
export async function resolveAny(store: Store, ref: string): Promise<Resolved> {
  const prefix = splitOccurrenceRef(ref).uidPrefix.toLowerCase()
  if (prefix.length < 4) throw new CommandError('uid prefix must be at least 4 characters')

  const candidates: Item[] = []
  let templateHit = false
  for (const item of await store.listItems()) {
    if (item.uid.toLowerCase().startsWith(prefix)) candidates.push(item)
  }
  if (candidates.length === 0) {
    for (const t of await store.listTemplates()) {
      if (t.uid.toLowerCase().startsWith(prefix)) {
        candidates.push(t)
        templateHit = true
      }
    }
  }
  if (candidates.length === 0) throw notFound(`no item matches "${ref}"`)
  if (candidates.length > 1) {
    // Full uids: same-millisecond UUIDv7s share 8+ char prefixes.
    throw new CommandError(
      `"${ref}" is ambiguous: ${candidates.map((c) => c.uid).join(', ')}`,
    )
  }
  return { item: candidates[0], isTemplate: templateHit }
}

/** Resolve for mutation commands: must be an editable live item. */
export async function resolveEditable(store: Store, ref: string): Promise<Item> {
  const { item, isTemplate } = await resolveAny(store, ref)
  if (isTemplate) {
    throw new CommandError(
      `${item.uid} is a series template — address an occurrence as <uid>@<start>`,
    )
  }
  if (item.completedAt) throw conflict(`item ${item.uid} is done and frozen`)
  if (item.status === 'cancelled') throw conflict(`item ${item.uid} is cancelled and frozen`)
  return item
}

/**
 * Resolve for `done`: "<uid>@<start>" materializes that occurrence first.
 * Returns the (possibly fresh) item and whether it was just materialized.
 */
export async function resolveForCompletion(
  store: Store,
  ref: string,
  ctx: Ctx,
  requestedUid?: string,
): Promise<{ item: Item; materialized: boolean }> {
  const { uidPrefix, start } = splitOccurrenceRef(ref)
  if (start !== undefined) {
    const { item, isTemplate } = await resolveAny(store, uidPrefix)
    if (!isTemplate || !item.recurrenceRule) {
      throw new CommandError(`${item.uid} is not a series; use plain "tada done ${uidPrefix}"`)
    }
    // Notification open_paths mint the occurrence as "<uid>@<slot>" with
    // the slot in UTC ISO (the unified notification layer's {slot}
    // render) — normalize to the template zone's naive minute so remote
    // refs materialize the same occurrence a hand-written naive ref
    // would (core slice B; naive input is a pass-through).
    const naiveStart = normalizeOccurrenceStart(start, item.timeZone)
    const occurrence = await materializeOccurrence(store, item, naiveStart, ctx, requestedUid)
    return { item: occurrence, materialized: true }
  }
  const { item, isTemplate } = await resolveAny(store, ref)
  if (isTemplate) {
    throw new CommandError(
      `${item.uid} is a series template — complete an occurrence as <uid>@<start>`,
    )
  }
  return { item, materialized: false }
}
