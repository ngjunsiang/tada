/**
 * Outbox + delta-sync engine (offline-first Layers 3+4). Every mutation the UI
 * issues goes:
 *
 *   1. `dispatchLocal` — @tada/core's own command handlers against the local
 *      MemoryStore, mirrored to IndexedDB (optimistic local apply).
 *   2. `outboxEnqueue` — persistent FIFO entry `{opId, op, args, createdAt}`.
 *   3. `flushOutbox` — serialized single-flight replay over `POST /cmd` with
 *      `opId` (server answers idempotently) and client-minted `uid` for creates.
 *
 * Server delta sync: `sync.pull` paginates a full snapshot (cold boot / epoch
 * change) or incremental changes + tombstones. Triggered on boot, on SSE
 * bumps/reconnects, and on outbox flush completion.
 *
 * Sync failures never hide loaded views: React Query reads are local-backed,
 * flush failures only set the status chip / error banner.
 */
import { v7 as uuidv7 } from 'uuid'
import type { QueryClient } from '@tanstack/react-query'
import { localStore, type LocalStoreSnapshot } from './sync-store.js'
import {
  outboxAll,
  outboxCount,
  outboxDelete,
  outboxEnqueue,
  type OutboxEntry,
} from './offline-db.js'

/** Ops where the client mints the uid for the created entity (Layer 3). */
interface CreateOpUidPlacement {
  /** which args key carries the created uid, if the op creates one */
  key: 'uid' | null
}

function uidPlacement(op: string): CreateOpUidPlacement {
  // add: creates an item or template; followon creates only in insert mode.
  if (op === 'add' || op === 'followon') return { key: 'uid' }
  return { key: null }
}

export interface MutationContext {
  op: string
  args: Record<string, unknown>
}

export interface MutationOutcome {
  opId: string
  /** The CommandResult the local (optimistic) apply produced. */
  result: import('@tada/core').CommandResult
}

let flushInFlight: Promise<FlushOutcome> | null = null
let pullInFlight: Promise<void> | null = null

export interface FlushOutcome {
  flushed: number
  remaining: number
  authExpired: boolean
}

/** The 4xx/domain errors that should quarantine (drop) an op instead of retrying forever. */
function isPermanentReject(status: number, code: string | undefined): boolean {
  if (status === 404 || status === 409 || status === 400) return true
  if (status === 422) return true
  if (code === 'validation' || code === 'not_found' || code === 'conflict') return true
  return false
}

export function currentOutbox(): Promise<OutboxEntry[]> {
  return outboxAll()
}

/** Mint a client UUIDv7 and enqueue an op — the offline-first mutation path. */
export async function queueMutation({ op, args }: MutationContext): Promise<MutationOutcome> {
  const opId = uuidv7()
  const finalArgs: Record<string, unknown> = { ...args }
  const placement = uidPlacement(op)
  if (placement.key && finalArgs[placement.key] === undefined) {
    // Only `add` always creates; `followon` creates only in insert mode.
    const creates = op === 'add' || (op === 'followon' && finalArgs.insert !== undefined)
    if (creates) finalArgs[placement.key] = uuidv7()
  }
  const result = await localStore.dispatchLocal({ op: op as never, args: finalArgs } as never)
  await outboxEnqueue({ opId, op, args: finalArgs, createdAt: new Date().toISOString() })
  await localStore.persistOutboxCount()
  void triggerFlush()
  return { opId, result }
}

/** Pure query — run against the local replica without touching the outbox. */
export async function queryLocal<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  return (await localStore.dispatchLocal({ op: op as never, args } as never)) as T
}

async function postCmd(entry: OutboxEntry): Promise<{ status: number; body: { ok: boolean; result?: unknown; error?: string; code?: string } }> {
  const res = await fetch('/cmd', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: entry.op, args: entry.args, opId: entry.opId }),
  })
  const body = (await res.json().catch(() => null)) as { ok: boolean; result?: unknown; error?: string; code?: string } | null
  return { status: res.status, body: body ?? { ok: false, error: res.statusText, code: 'http' } }
}

/** Serialized single-flight outbox flush. Failures keep remaining entries. */
export function triggerFlush(): Promise<FlushOutcome> {
  flushInFlight ??= flushOutbox().finally(() => {
    flushInFlight = null
  })
  return flushInFlight
}

async function flushOutbox(): Promise<FlushOutcome> {
  await localStore.ensureReady()
  let authExpired = false
  let flushed = 0
  let remaining = await outboxCount()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    localStore.setSyncStatus('offline')
    return { flushed: 0, remaining, authExpired: false }
  }
  localStore.setSyncStatus('syncing')
  let quarantined: string | null = null
  try {
    const entries = await outboxAll()
    for (const entry of entries) {
      try {
        const r = await postCmd(entry)
        const body = r.body
        if (r.status >= 200 && r.status < 300 && body.ok) {
          await outboxDelete(entry.seq!)
          flushed++
          continue
        }
        if (isPermanentReject(r.status, body.code)) {
          // Quarantine: drop the poisoned op, surface a dismissible banner.
          await outboxDelete(entry.seq!)
          quarantined = `sync rejected "${entry.op}": ${body.error ?? r.status}`
          localStore.setSyncError(quarantined)
          continue
        }
        // 5xx / transient — stop this pass; next trigger retries.
        remaining = await outboxCount()
        break
      } catch (err) {
        // Network-level death. Probe for a dead Access session — if it IS
        // dead, pause sync (auth-expired) and keep offline reads/writes.
        const { authSessionDead } = await import('./session.js')
        const dead = await authSessionDead()
        if (dead) {
          authExpired = true
          localStore.setSyncStatus('auth-expired')
          localStore.setSyncError(null)
        } else {
          localStore.setSyncStatus(navigator.onLine === false ? 'offline' : 'error')
          localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
        }
        remaining = await outboxCount()
        return { flushed, remaining, authExpired }
      }
    }
    remaining = await outboxCount()
    // a quarantine banner from this pass must survive — only clear a stale one
    if (quarantined === null) localStore.setSyncError(null)
    localStore.setSyncStatus(quarantined !== null ? 'error' : remaining > 0 ? 'pending' : 'idle')
    if (flushed > 0) {
      await pullLatest()
      // pullLatest's own status write must not clobber a fresh quarantine banner
      if (quarantined !== null) {
        localStore.setSyncError(quarantined)
        localStore.setSyncStatus('error')
      }
    }
  } catch (err) {
    localStore.setSyncStatus('error')
    localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
  } finally {
    await localStore.persistOutboxCount()
  }
  return { flushed, remaining, authExpired }
}

/** Delta sync pull (Layer 4). Full snapshot on cold boot / epoch change. */
export async function pullLatest(pageOffset?: number): Promise<void> {
  await localStore.ensureReady()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  pullInFlight ??= pullSync(pageOffset).finally(() => {
    pullInFlight = null
  })
  return pullInFlight
}

async function pullSync(pageOffset?: number): Promise<void> {
  let offset = pageOffset
  try {
    localStore.setSyncStatus('syncing')
    // Paginated loop — each pass pulls one page until hasMore is false.
    for (;;) {
      const args: Record<string, unknown> = {
        ...(offset !== undefined ? { pageOffset: offset, limit: 2000 } : { cursor: localStore.syncCursor, dbEpoch: localStore.dbEpoch ?? undefined, limit: 2000 }),
      }
      const res = await fetch('/cmd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'sync.pull', args }),
      })
      const body = (await res.json().catch(() => null)) as { ok: boolean; result?: import('@tada/core').SyncPullResult; error?: string } | null
      if (!res.ok || !body?.ok || !body.result) {
        throw new Error(body?.error ?? `sync.pull failed (${res.status})`)
      }
      const payload = body.result
      await localStore.applySyncPull(payload)
      if (!payload.hasMore || payload.nextCursor === null) break
      offset = payload.nextCursor
    }
    localStore.setSyncError(null)
    const pending = await outboxCount()
    localStore.setSyncStatus(pending > 0 ? 'pending' : 'idle')
    invalidateReadQueries()
  } catch (err) {
    // A failed sync.pull must never blank loaded views — just flag the chip.
    localStore.setSyncStatus(navigator.onLine === false ? 'offline' : 'error')
    localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
  }
}

/** Invalidate every locally-backed React Query read so views refetch from the replica. */
export function invalidateReadQueries(): void {
  readQueryClient?.invalidateQueries()
}

let readQueryClient: QueryClient | null = null

/** Wire the QueryClient used by the app (called once from App boot). */
export function bindQueryClient(qc: QueryClient): void {
  readQueryClient = qc
}

/** Full reset (tests): clear status + error and re-enable pulling. */
export function resetSyncEngine(): void {
  flushInFlight = null
  pullInFlight = null
  readQueryClient = null
  localStore.setSyncError(null)
  localStore.setSyncStatus('idle')
}

/** Subscribe for UI chip rendering. */
export function subscribeSyncState(fn: () => void): () => void {
  return localStore.subscribe(fn)
}

/** Stable cached snapshot — safe as a useSyncExternalStore getSnapshot
 *  (returns the store's cached object; never a fresh allocation). */
export function getSyncState(): LocalStoreSnapshot {
  return localStore.snapshotState()
}

/** Wire global triggers: online, visibilitychange, focus + SW outbox messages. */
export function wireSyncTriggers(): () => void {
  const onOnline = () => void triggerFlush()
  const onVisible = () => {
    if (document.visibilityState === 'visible') void triggerFlush()
  }
  const onFocus = () => void triggerFlush()
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type === 'tada-outbox-enqueued') {
      void localStore.persistOutboxCount()
      void triggerFlush()
    }
  }
  window.addEventListener('online', onOnline)
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onFocus)
  navigator.serviceWorker?.addEventListener('message', onMessage)
  return () => {
    window.removeEventListener('online', onOnline)
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onFocus)
    navigator.serviceWorker?.removeEventListener('message', onMessage)
  }
}
