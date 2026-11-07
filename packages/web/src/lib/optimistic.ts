import type { QueryClient } from '@tanstack/react-query'
import type { Item, SnapshotEntry } from '@tada/core'
import type { DayResult, FloatingResult, ItemResult } from './api.js'

/** Everything the patch touched, for restoring on error. */
export interface Rollback {
  key: readonly unknown[]
  data: unknown
}

/**
 * Optimistically mark `uid` done across the mounted caches: out of the floating
 * frame, out of every day's scheduled list, and into today's done rows — the
 * same moves the server's own refetch will confirm. Best effort: an item in no
 * cache (e.g. opened from search on a far day) simply patches nothing and the
 * roundtrip lands unshadowed.
 *
 * `now` is a naive local date-time (the wire format) so the previewed done row
 * sorts last, where the confirmed entry will land anyway.
 */
export function applyOptimisticDone(qc: QueryClient, uid: string, now: string): Rollback[] {
  const rollback: Rollback[] = []
  const today = now.slice(0, 10)

  // The frame copy is the only knowledge of a floating item; a scheduled one is
  // found in its day cache below. Either is enough to build the preview row.
  const floating = qc.getQueryData<FloatingResult>(['floating'])
  const frameItem = floating?.items.find((i) => i.uid === uid)
  if (floating && frameItem) {
    rollback.push({ key: ['floating'], data: floating })
    qc.setQueryData<FloatingResult>(['floating'], { ...floating, items: floating.items.filter((i) => i.uid !== uid) })
  }

  for (const q of qc.getQueryCache().getAll()) {
    if (q.queryKey[0] !== 'day') continue
    const data = q.state.data as DayResult | undefined
    if (!data) continue
    const hit = data.day.scheduled.find((i) => i.uid === uid)
    const known = hit ?? frameItem
    const appendToday = q.queryKey[1] === today && known && !data.day.done.some((e) => e.uid === uid)
    if (!hit && !appendToday) continue
    rollback.push({ key: q.queryKey, data })
    qc.setQueryData<DayResult>(q.queryKey, {
      ...data,
      day: {
        ...data.day,
        scheduled: hit ? data.day.scheduled.filter((i) => i.uid !== uid) : data.day.scheduled,
        done: appendToday ? [...data.day.done, entryFrom(known, now)] : data.day.done,
      },
    })
  }
  return rollback
}

export function restoreRollback(qc: QueryClient, rollback: Rollback[] | undefined): void {
  for (const { key, data } of rollback ?? []) qc.setQueryData(key, data)
}

/**
 * Optimistically flip `focus` in the caches that render the star: the floating
 * frame and the open detail card. Focus applies to floating items only (core
 * rejects it on scheduled ones), so no day-cache walk is needed. The frame's
 * focused-first re-sort lands with the confirming refetch — only the star
 * itself should never wait on the network.
 */
export function applyOptimisticFocus(qc: QueryClient, uid: string, next: boolean): Rollback[] {
  const rollback: Rollback[] = []

  const floating = qc.getQueryData<FloatingResult>(['floating'])
  if (floating?.items.some((i) => i.uid === uid)) {
    rollback.push({ key: ['floating'], data: floating })
    qc.setQueryData<FloatingResult>(['floating'], {
      ...floating,
      items: floating.items.map((i) => (i.uid === uid ? { ...i, focus: next } : i)),
    })
  }

  const show = qc.getQueryData<ItemResult>(['show', uid])
  if (show?.item) {
    rollback.push({ key: ['show', uid], data: show })
    qc.setQueryData<ItemResult>(['show', uid], { ...show, item: { ...show.item, focus: next } })
  }

  return rollback
}

function entryFrom(item: Item, completedAt: string): SnapshotEntry {
  return {
    uid: item.uid,
    kind: item.kind,
    title: item.title,
    ...(item.notes ? { notes: item.notes } : {}),
    ...(item.start ? { start: item.start } : {}),
    ...(item.duration ? { duration: item.duration } : {}),
    outcome: 'done',
    completedAt,
    tags: item.tags,
  }
}
