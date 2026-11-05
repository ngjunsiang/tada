import type { CommandResult } from '@tada/core'
import { watchForAuthDeath } from './session.js'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function post(op: string, args: Record<string, unknown>): Promise<CommandResult> {
  let res: Response
  try {
    res = await fetch('/cmd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, args }),
    })
  } catch (e) {
    // network-level death: offline, tunnel down — or a dead Cloudflare
    // Access session, which the probe detects and surfaces (§10.36)
    watchForAuthDeath(e)
    throw e
  }
  const body = (await res.json().catch(() => null)) as { ok: boolean; result?: CommandResult; error?: string; code?: string } | null
  if (!res.ok || !body || body.ok !== true) {
    throw new ApiError(body?.error ?? res.statusText, res.status, body?.code ?? 'http')
  }
  return body.result as CommandResult
}

export type FloatingResult = Extract<CommandResult, { type: 'floating' }>
export type DayResult = Extract<CommandResult, { type: 'day' }>
export type ReviewResult = Extract<CommandResult, { type: 'review' }>
export type SearchResult = Extract<CommandResult, { type: 'search' }>
export type DoneResult = Extract<CommandResult, { type: 'done' }>
export type ItemResult = Extract<CommandResult, { type: 'item' }>
export type ChainsResult = Extract<CommandResult, { type: 'chains' }>
export type TagsResult = Extract<CommandResult, { type: 'tags' }>

/** POST /sync/ticktick payload (§9.3); counts is null if the script's summary line went missing. */
export interface SyncTickTickResult {
  counts: {
    pushed: number
    completedNew: number
    completedTransition: number
    deduped: number
    added: number
    updated: number
    removed: number
  } | null
  warnings: string[]
  log: string
}

/** Typed thin client over the §9.3 command bridge. */
export const api = {
  add: (args: { title: string; kind?: 'task' | 'event'; start?: string; duration?: string; tags?: string[]; defer?: string; rrule?: string; notes?: string; followsFrom?: string; adopt?: string }) =>
    post('add', args) as Promise<ItemResult>,
  show: (ref: string) => post('show', { ref }) as Promise<ItemResult>,
  listFloating: () => post('list', { floating: true }) as Promise<FloatingResult>,
  listDay: (day: string) => post('list', { day }) as Promise<DayResult>,
  done: (ref: string) => post('done', { ref }) as Promise<DoneResult>,
  cancel: (ref: string) => post('cancel', { ref }) as Promise<ItemResult>,
  edit: (ref: string, input: { title?: string; notes?: string; recurrenceRule?: string; start?: string; duration?: string; notify?: boolean }) =>
    post('edit', { ref, ...input }) as Promise<ItemResult>,
  tag: (ref: string, action: 'add' | 'remove', tag: string) => post('tag', { ref, action, tag }) as Promise<ItemResult>,
  schedule: (ref: string, when: string, duration?: string) => post('schedule', duration ? { ref, when, duration } : { ref, when }) as Promise<ItemResult>,
  unschedule: (ref: string) => post('unschedule', { ref }) as Promise<ItemResult>,
  defer: (ref: string, date: string) => post('defer', { ref, date }) as Promise<ItemResult>,
  focus: (ref: string, on?: boolean) => post('focus', on === undefined ? { ref } : { ref, on }) as Promise<ItemResult>,
  notify: (ref: string, on?: boolean) => post('notify', on === undefined ? { ref } : { ref, on }) as Promise<ItemResult>,
  review: (date?: string) => post('review', date ? { date } : {}) as Promise<ReviewResult>,
  search: (query: string) => post('search', { query }) as Promise<SearchResult>,
  chains: () => post('chains', {}) as Promise<ChainsResult>,
  tags: () => post('tags', {}) as Promise<TagsResult>,
  followon: (args: { ref: string; after?: string; detach?: boolean; insert?: string; tags?: string[] }) => post('followon', args) as Promise<ItemResult>,
  /** Manual TickTick sync — not a dispatcher op; its own serve bridge endpoint. */
  syncTickTick: async (): Promise<SyncTickTickResult> => {
    const res = await fetch('/sync/ticktick', { method: 'POST' })
    const body = (await res.json().catch(() => null)) as
      | ({ ok: true } & SyncTickTickResult)
      | { ok: false; error: string; code?: string }
      | null
    if (!res.ok || !body || body.ok !== true) {
      const err = body && 'error' in body ? body.error : res.statusText
      throw new ApiError(err, res.status, (body as { code?: string } | null)?.code ?? 'http')
    }
    return { counts: body.counts, warnings: body.warnings, log: body.log }
  },
}
