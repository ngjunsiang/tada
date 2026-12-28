/**
 * Fact-backed projection for retired Tasks (retirement recon §6 item 2,
 * slice S1 — the operator's white-modal fix, 2026-12-28).
 *
 * A done/cancelled Task drains a RETIRE + the Event/Note fact pair; the next
 * convergence walk deletes the entity row from the replica (full-walk absence
 * reconciliation / delta `vanished`) while the timeline keeps rendering the
 * completed row from the fact journal under the SAME uid (snapshotsFromFacts
 * → TimelineView's done rows). Tapping that row ran core's `show` against a
 * store that no longer holds the uid → `CommandError: no item matches` in the
 * detail card.
 *
 * The fix reads through the webapp seam (sync-store's dispatch — never core;
 * resolve.ts's live-store semantics stay untouched): when a dispatch fails
 * with core's resolve miss and the snapshot journal holds a done/cancelled
 * entry under the missed uid, the dispatch RETRIES against an in-memory
 * overlay that exposes the fact-backed Item built from that entry. Core's own
 * handlers then give every op its honest verdict:
 *
 * - `show` → resolves the history card (full enrichment: followons et al) —
 *   ItemDetail renders it exactly like a locally-done item (done chip, filled
 *   check, completed meta; no schedule/remove/undo affordances — the plan is
 *   undone-only).
 * - `done` → `alreadyDone` (idempotent no-op — the entity was retired by the
 *   original done's effect; session-lane's alreadyDone precedent drains
 *   nothing).
 * - every mutating op on the retired row → core's own frozen conflicts
 *   ("done and frozen" / "cancelled and frozen"), the exact verdicts a
 *   locally-done/cancelled item gets from resolveEditable.
 * - `followon` with the dead uid as `after` (and `add` with a dead
 *   `followsFrom`) → COMPOSE: the live successor row carries the raw uid
 *   (`followedFrom`), whose amend/create drains `follows_from`; the server
 *   resolves retired relation targets (api drain.py 47272c2 fallback).
 *   A followon whose SUCCESSOR (`ref`) is dead has no row to amend — the
 *   sync engine rewrites that op into `add {followsFrom: after}` BEFORE
 *   enqueue/dispatch (see composeFactBackedFollowon), composing a NEW live
 *   successor from the projection; the overlay's write guard below is the
 *   backstop for any path that reaches a write on a projection un-rewritten.
 *
 * NO RESURRECTION: the projection is never persisted — the overlay refuses
 * putItem on uids it projects, so no IDB item row and no memory.items entry
 * can ever grow from a fact, and the walk-deletion invariants
 * (session-pull-retire / session-pull-deletion) stay the law.
 */
import {
  CommandError,
  ItemSchema,
  conflict,
  dispatch,
  splitOccurrenceRef,
  type Command,
  type CommandResult,
  type Ctx,
  type Item,
  type SnapshotEntry,
  type Store,
} from '@tada/core'

/** A snapshot-journal hit: the entry plus its day's zone (the projection's
 *  timeZone — entries carry no zone of their own). */
export interface FactBackedEntry {
  entry: SnapshotEntry
  timeZone: string
}

/** The snapshot journal's entry under a ref's uid prefix, or null. Mirrors
 *  resolveAny's prefix semantics: shorter-than-4 prefixes resolve nothing
 *  (the first dispatch already rejected them before the scan), a UNIQUE
 *  match is required — several distinct uids throw the same ambiguity error
 *  resolveAny would. Same-uid entries across days collapse to the first. */
export async function factBackedEntry(memory: Store, ref: string): Promise<FactBackedEntry | null> {
  const prefix = splitOccurrenceRef(ref).uidPrefix.toLowerCase()
  if (prefix.length < 4) return null
  const hits: FactBackedEntry[] = []
  for (const date of (await memory.listSnapshotDates()).slice().sort()) {
    const snap = await memory.getSnapshot(date)
    if (!snap) continue
    for (const entry of snap.entries) {
      if (entry.uid.toLowerCase().startsWith(prefix)) hits.push({ entry, timeZone: snap.timeZone })
    }
  }
  if (hits.length === 0) return null
  const distinct = [...new Set(hits.map((h) => h.entry.uid))]
  if (distinct.length > 1) {
    throw new CommandError(`"${ref}" is ambiguous: ${distinct.join(', ')}`)
  }
  return hits[0]!
}

/** The Item a snapshot entry projects: uid/title/kind/tags/start/duration
 *  from the entry, `completedAt = entry.at` for done outcomes, cancelled
 *  outcomes present as `status: 'cancelled'` — exactly how a locally-done /
 *  locally-cancelled item presents (ItemDetail's existing states). */
export function itemFromEntry(entry: SnapshotEntry, timeZone: string): Item {
  return ItemSchema.parse({
    uid: entry.uid,
    kind: entry.kind,
    title: entry.title,
    ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
    ...(entry.start !== undefined ? { start: entry.start } : {}),
    ...(entry.duration !== undefined ? { duration: entry.duration } : {}),
    timeZone,
    status: entry.outcome === 'cancelled' ? ('cancelled' as const) : ('confirmed' as const),
    tags: entry.tags,
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: entry.at,
    updatedAt: entry.at,
    ...(entry.outcome === 'done' ? { completedAt: entry.at } : {}),
  })
}

/** Core's own frozen verdicts (resolve.ts:57-58), used verbatim so a
 *  fact-only row answers exactly what a locally-done item answers. */
function frozenVerdict(item: Item): CommandError {
  return conflict(`item ${item.uid} is ${item.status === 'cancelled' ? 'cancelled' : 'done'} and frozen`)
}

/** The memory store with the projections visible on the ITEMS plane only
 *  (never templates — a retired Task is an item; resolveAny's item scan
 *  finds them there). putItem REFUSES projected uids — see NO RESURRECTION
 *  above; everything else delegates untouched. */
function overlayStoreWith(memory: Store, projected: Item[]): Store {
  const byUid = new Map(projected.map((i) => [i.uid, i]))
  return {
    getItem: async (uid) => byUid.get(uid) ?? (await memory.getItem(uid)),
    putItem: async (item) => {
      const frozen = byUid.get(item.uid)
      if (frozen) throw frozenVerdict(frozen)
      await memory.putItem(item)
    },
    listItems: async () => {
      const items = await memory.listItems()
      const live = new Set(items.map((i) => i.uid))
      return [...items, ...projected.filter((p) => !live.has(p.uid))]
    },
    getTemplate: (uid) => memory.getTemplate(uid),
    putTemplate: (item) => memory.putTemplate(item),
    listTemplates: () => memory.listTemplates(),
    getSnapshot: (date) => memory.getSnapshot(date),
    appendSnapshotEntries: (date, entries, timeZone) => memory.appendSnapshotEntries(date, entries, timeZone),
    listSnapshotDates: () => memory.listSnapshotDates(),
  }
}

/** The refs a command addresses (occurrence `@<start>` suffixes stripped —
 *  the prefix is the resolution identity, live and fact alike). */
function refsOf(cmd: Command): string[] {
  const refs: string[] = []
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.length > 0) refs.push(v)
  }
  const a = cmd.args as Record<string, unknown>
  push(a['ref'])
  push(a['after'])
  push(a['followsFrom'])
  push(a['adopt'])
  if (Array.isArray(a['refs'])) for (const r of a['refs']) push(r)
  return refs
}

const RESOLVE_MISS = 'no item matches '

/** The fact-backed retry for one failed dispatch. Returns null when the
 *  error is not a resolve miss (caller rethrows); otherwise re-runs the op
 *  against the overlay built from the journal's matches. Errors thrown by
 *  the retry (an ambiguity across snapshot uids, the frozen write guard,
 *  core's own frozen conflicts) propagate — they REPLACE the raw
 *  `no item matches`, never resurrect anything. */
export async function dispatchFactBacked(
  memory: Store,
  cmd: Command,
  err: unknown,
  ctx: Ctx,
): Promise<CommandResult | null> {
  if (!(err instanceof CommandError)) return null
  if (err.code !== 'not_found' || !err.message.startsWith(RESOLVE_MISS)) return null
  const projected: Item[] = []
  for (const ref of refsOf(cmd)) {
    const hit = await factBackedEntry(memory, ref)
    if (hit && !projected.some((p) => p.uid === hit.entry.uid)) {
      projected.push(itemFromEntry(hit.entry, hit.timeZone))
    }
  }
  if (projected.length === 0) return null
  return await dispatch(overlayStoreWith(memory, projected), cmd, ctx)
}

/** True when `uid` resolves to NO live row but a done/cancelled snapshot
 *  entry exists under it — the retired-uid probe for the sync engine's
 *  follow-on composition. */
export async function isFactOnlyUid(memory: Store, uid: string): Promise<boolean> {
  if ((await memory.getItem(uid)) !== null) return false
  if ((await memory.getTemplate(uid)) !== null) return false
  return (await factBackedEntry(memory, uid)) !== null
}
