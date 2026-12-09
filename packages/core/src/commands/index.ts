import type { Store } from '../store.js'
import type { Ctx } from '../ctx.js'
import type { Item, ListDayResult, ReviewReport, SearchHit, Snapshot } from '../types.js'
import { rolloverSweep } from '../rollover.js'
import { handleAdd, handleCancel, handleDefer, handleDone, handleEdit, handleFollowon, handleFocus, handleLink, handleNotify, handleSchedule, handleTag, handleUnschedule } from './items.js'
import { handleList, handleChains, handleTags, handleReview, handleSearch, handleShow, handleInventory } from './queries.js'

export interface SyncPullArgs {
  cursor?: number
  dbEpoch?: string
  limit?: number
  pageOffset?: number
}

export interface SyncPullResult {
  type: 'sync'
  full: boolean
  dbEpoch: string
  syncCursor: number
  hasMore: boolean
  nextCursor: number | null
  items: Item[]
  series: Item[]
  snapshots: Snapshot[]
  deletedItems: string[]
  deletedSeries: string[]
  zone: string
}

export type Command =
  | { op: 'add'; args: { uid?: string; title: string; kind?: 'task' | 'event'; start?: string; duration?: string; tags?: string[]; defer?: string; rrule?: string; notes?: string; notify?: boolean; followsFrom?: string; adopt?: string } }
  | { op: 'list'; args: { floating?: boolean; day?: string; all?: boolean; tags?: string[] } }
  | { op: 'show'; args: { ref: string } }
  | { op: 'done'; args: { ref: string; uid?: string } }
  | { op: 'cancel'; args: { ref: string } }
  | { op: 'edit'; args: { ref: string; title?: string; notes?: string; recurrenceRule?: string; start?: string; duration?: string; notify?: boolean } }
  | { op: 'schedule'; args: { ref: string; when: string; duration?: string } }
  | { op: 'unschedule'; args: { ref: string } }
  | { op: 'defer'; args: { ref: string; date: string } }
  | { op: 'focus'; args: { ref: string; on?: boolean; off?: boolean } }
  | { op: 'notify'; args: { ref: string; on?: boolean; off?: boolean } }
  | { op: 'tag'; args: { ref: string; action: 'add' | 'remove'; tag: string } }
  | { op: 'link'; args: { refs: string[] } }
  | { op: 'review'; args: { date?: string } }
  | { op: 'search'; args: { query: string } }
  | { op: 'chains'; args: Record<string, never> }
  | { op: 'followon'; args: { ref: string; after?: string; detach?: boolean; insert?: string; tags?: string[]; uid?: string } }
  | { op: 'tags'; args: Record<string, never> }
  | { op: 'inventory'; args: { resolvedWithin?: number } }

export type CommandResult =
  | { type: 'item'; item: Item; isTemplate?: boolean; /** Set when the item is itself a follow-on; null = dangling link. */ predecessor?: Item | null; followons?: Item[]; /** Set on series templates (§10.62): materialized occurrences — the items carrying `recurrenceOf` → this template — in start order. Done ones stay live items, so no snapshot walk is needed. */ occurrences?: Item[]; /** Set on a series occurrence (§10.72): the parent template; null = dangling link (template removed). */ series?: Item | null; /** Set by cancel on a plain item (§10.57): the day its snapshot entry landed. */ snapshotDate?: string }
  | { type: 'done'; item: Item; snapshotDate: string; alreadyDone: boolean; materialized: boolean }
  | { type: 'items'; items: Item[]; templates?: Item[] }
  | { type: 'floating'; date: string; items: Item[] }
  | { type: 'day'; day: ListDayResult }
  | { type: 'today'; date: string; floating: Item[]; day: ListDayResult }
  | { type: 'review'; report: ReviewReport }
  | { type: 'search'; hits: SearchHit[] }
  | { type: 'chains'; counts: Record<string, number>; /** §10.74: successor uid → open predecessor's title (empty once the predecessor is done/cancelled or the link dangles). */ blocked: Record<string, string> }
  | { type: 'tags'; counts: Record<string, number> }

/**
 * The one dispatcher (PRD §9.2): CLI, HTTP, and future agents all send
 * Commands here and get CommandResults back. Every dispatch begins with the
 * rollover sweep — "first activity after midnight" — which is stateless and
 * idempotent (PRD §6.2).
 */
export async function dispatch(store: Store, cmd: Command, ctx: Ctx): Promise<CommandResult> {
  await rolloverSweep(store, ctx)

  switch (cmd.op) {
    case 'add':
      return { type: 'item', item: await handleAdd(store, cmd, ctx) }
    case 'list':
      return await handleList(store, cmd, ctx)
    case 'show':
      return await handleShow(store, cmd)
    case 'done': {
      const r = await handleDone(store, cmd, ctx)
      return { type: 'done', item: r.item, snapshotDate: r.snapshotDate, alreadyDone: r.alreadyDone, materialized: r.materialized }
    }
    case 'cancel': {
      const r = await handleCancel(store, cmd, ctx)
      return { type: 'item', item: r.item, ...(r.snapshotDate !== undefined ? { snapshotDate: r.snapshotDate } : {}) }
    }
    case 'edit':
      return { type: 'item', item: await handleEdit(store, cmd, ctx) }
    case 'schedule':
      return { type: 'item', item: await handleSchedule(store, cmd, ctx) }
    case 'unschedule':
      return { type: 'item', item: await handleUnschedule(store, cmd, ctx) }
    case 'defer':
      return { type: 'item', item: await handleDefer(store, cmd, ctx) }
    case 'focus':
      return { type: 'item', item: await handleFocus(store, cmd, ctx) }
    case 'notify':
      return { type: 'item', item: await handleNotify(store, cmd, ctx) }
    case 'tag':
      return { type: 'item', item: await handleTag(store, cmd, ctx) }
    case 'link':
      return { type: 'items', items: await handleLink(store, cmd, ctx) }
    case 'review':
      return await handleReview(store, cmd, ctx)
    case 'search':
      return await handleSearch(store, cmd)
    case 'chains':
      return await handleChains(store)
    case 'followon':
      return { type: 'item', item: await handleFollowon(store, cmd, ctx) }
    case 'tags':
      return await handleTags(store)
    case 'inventory':
      return await handleInventory(store, cmd, ctx)
  }
}
