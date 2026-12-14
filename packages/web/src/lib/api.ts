import type { CommandResult } from '@tada/core'
import { ApiError } from './api-error.js'
import { electronSyncTickTick, isElectronRuntime } from './electron-bridge.js'

export type FloatingResult = Extract<CommandResult, { type: 'floating' }>
export type DayResult = Extract<CommandResult, { type: 'day' }>
export type ReviewResult = Extract<CommandResult, { type: 'review' }>
export type SearchResult = Extract<CommandResult, { type: 'search' }>
export type DoneResult = Extract<CommandResult, { type: 'done' }>
export type ItemResult = Extract<CommandResult, { type: 'item' }>
export type ChainsResult = Extract<CommandResult, { type: 'chains' }>
export type TagsResult = Extract<CommandResult, { type: 'tags' }>
export type TodayResult = Extract<CommandResult, { type: 'today' }>
export type ItemsResult = Extract<CommandResult, { type: 'items' }>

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

export { ApiError }

/** Network-backed thin client — used only where a server roundtrip is
 *  mandatory (TickTick sync, manual reload). Regular reads + writes go
 *  through the offline-first local engine (`sync-engine.ts`). */
export const api = {
  /** Manual TickTick sync — not a dispatcher op; its own serve bridge endpoint.
   *  Electron mode: the in-app sync engine runs store-direct in the main
   *  process (no HTTP, no /reload) — routed through the IPC bridge. */
  syncTickTick: async (): Promise<SyncTickTickResult> => {
    if (isElectronRuntime()) return electronSyncTickTick()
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

export type { CommandResult }
