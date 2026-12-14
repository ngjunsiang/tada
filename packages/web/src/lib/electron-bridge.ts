/**
 * Electron dual-runtime bridge (Slice C2). When the renderer runs inside the
 * Electron shell, the preload exposes `window.memogardenAppkit` (§12.3) and
 * EVERY server lane routes through it: reads/writes ride the main process's
 * appkit store over IPC, notifications are desktop-native, and there is no
 * service worker, no web-push, no Access session — the web/PWA behavior is
 * untouched when the bridge is absent (the 340-test suite runs bridge-less).
 *
 * This module is the ONLY place that touches `window.memogardenAppkit`; it
 * stays dependency-light (leaf types only) so every lib can import it without
 * cycles. The IPC contract below is pinned to the preload bridge
 * (packages/electron-shell-template/src/preload.cjs) + the Slice C1 handlers.
 */
import type { SyncTickTickResult } from './api.js'
import { ApiError } from './api-error.js'

/* ------------------------------------------------------------------ *
 * Pinned contract (matches preload.cjs + Slice C1 main handlers)
 * ------------------------------------------------------------------ */

export interface AppkitStatus {
  slug: string
  enrolled: boolean
  agentId: string | null
  instanceUrl: string | null
  instanceId: string | null
  identityMode: 'none' | 'accounts.memogarden.net' | null
  pendingCount: number
  drainedCount: number
  lastDrainAt: string | null
  lastDrainSummary: {
    drained: number
    duplicates: number
    deferred: number
    rejected: number
    batchesSent: number
    replayedBatches: number
  } | null
  lastDrainError: { code: string; message: string } | null
  credentialBackend: string
  storeRoot: string
}

export interface MemogardenAppkitBridge {
  runtime: 'electron'
  platform: {
    runtime: 'electron'
    slug: string | null
    electronVersion: string | null
    origin: string | null
  }
  appkit: {
    getStatus(): Promise<AppkitStatus>
    drainNow(): Promise<
      | { ok: true; summary: NonNullable<AppkitStatus['lastDrainSummary']>; status: AppkitStatus }
      | {
          ok: false
          error: { code: string; message: string; expectedInstanceId?: string; actualInstanceId?: string; url?: string }
        }
    >
    enrollStart(opts: { instanceUrl?: string; displayName?: string }): Promise<
      | { ok: true; id: string; status: string; displayName: string; expiresAt: string; claimToken: string; identityMode: string }
      | { ok: false; error: { code: string; message: string } }
    >
    enrollPoll(id: string): Promise<
      | { ok: true; id: string; status: string; decidedAt?: string | null }
      | { ok: false; error: { code: string; message: string } }
    >
    enrollClaim(id: string, claimToken: string): Promise<
      | { ok: true; agentId?: string; keyId: string; capabilities: string[]; scopeGrants: string[]; status: AppkitStatus }
      | { ok: false; error: { code: string; message: string } }
    >
    getConnection(): Promise<{ instanceUrl: string | null; instanceId: string | null; identityMode: string | null }>
    setConnection(opts: { instanceUrl: string; instanceId?: string | null; identityMode?: string | null }): Promise<
      | { ok: true; connection: { instanceUrl: string | null; instanceId: string | null; identityMode: string | null } }
      | { ok: false; error: { code: string; message: string } }
    >
    confirmInstanceId(url: string, instanceId: string): Promise<
      | { ok: true; connection: { instanceUrl: string | null; instanceId: string | null; identityMode: string | null } }
      | { ok: false; error: { code: string; message: string } }
    >
  }
  app: {
    invoke(action: string, payload?: unknown): Promise<unknown>
    on(event: string, handler: (payload: unknown) => void): () => void
  }
}

declare global {
  interface Window {
    memogardenAppkit?: MemogardenAppkitBridge
  }
}

/** Envelope of the allowlisted `tada.cmd` invoke (Slice C1 dispatcher bridge). */
export type CmdResult<T> =
  | { ok: true; result: T; replayed?: boolean }
  | { ok: false; error: string; code?: string; internalUuid?: string; globalUuid?: string }

export interface ElectronNotificationsStatus {
  enabled: boolean
  supported: boolean
  activeCount: number
  stateCount: number
  recentEvents: unknown[]
}

/* ------------------------------------------------------------------ *
 * Runtime detection — checked at CALL time (never module load), so a
 * test or shell can install/remove the bridge dynamically.
 * ------------------------------------------------------------------ */

/** True only when running inside the Electron shell (preload bridge present). */
export function isElectronRuntime(): boolean {
  return typeof window !== 'undefined' && window.memogardenAppkit?.runtime === 'electron'
}

/** The bridge, or null in the standard web/PWA runtime. */
export function getElectronBridge(): MemogardenAppkitBridge | null {
  if (typeof window === 'undefined') return null
  const bridge = window.memogardenAppkit
  return bridge && bridge.runtime === 'electron' ? bridge : null
}

/* ------------------------------------------------------------------ *
 * Drained-record read-only (§7.2): an offline edit of an
 * already-drained record fails closed in the main process with
 * code 'drained_record_readonly' + the record's uuid mapping.
 * ------------------------------------------------------------------ */

export class DrainedReadOnlyClientError extends Error {
  readonly code = 'drained_record_readonly'
  readonly internalUuid?: string
  readonly globalUuid?: string

  constructor(internalUuid?: string, globalUuid?: string) {
    super(formatDrainedReadOnlyMessage())
    this.name = 'DrainedReadOnlyClientError'
    this.internalUuid = internalUuid
    this.globalUuid = globalUuid
  }
}

/** Clear, non-blocking user feedback for the fail-closed offline edit. */
export function formatDrainedReadOnlyMessage(): string {
  return 'Already synced to MemoGarden — reconnect to edit this item; new items can still be created offline.'
}

/* ------------------------------------------------------------------ *
 * Typed invoke helpers. Each rejects when the bridge is missing —
 * callers gate on isElectronRuntime() first, so this is a programming
 * error, not a runtime lane.
 * ------------------------------------------------------------------ */

function needBridge(): MemogardenAppkitBridge {
  const bridge = getElectronBridge()
  if (!bridge) throw new Error('the Electron bridge is not available in this runtime')
  return bridge
}

/** Allowlisted `tada.cmd` dispatcher invoke — reads and (idempotent, opId'd)
 *  writes both, against the main process's appkit store. */
export async function electronCmd<T>(
  op: string,
  args: Record<string, unknown> = {},
  opId?: string,
): Promise<CmdResult<T>> {
  const payload = opId === undefined ? { op, args } : { op, args, opId }
  return (await needBridge().app.invoke('tada.cmd', payload)) as CmdResult<T>
}

/** In-app TickTick sync (store-direct; no HTTP /sync, no /reload). */
export async function electronSyncTickTick(): Promise<SyncTickTickResult> {
  const body = (await needBridge().app.invoke('tada.syncTickTick')) as
    | { ok: true; counts?: unknown; warnings?: string[]; log?: string }
    | { ok: false; error: string; code?: string }
    | null
  if (!body || body.ok !== true) {
    const err = body && 'error' in body ? body.error : 'ticktick sync failed'
    throw new ApiError(err, 0, (body && 'code' in body ? body.code : undefined) ?? 'ipc')
  }
  // The main process may return the summary object directly or wrap it in
  // `counts` — normalize both into the web client's shape.
  const inner = body.counts as Partial<SyncTickTickResult> | undefined
  if (inner && typeof inner === 'object' && 'counts' in inner) {
    return { counts: inner.counts ?? null, warnings: inner.warnings ?? [], log: inner.log ?? '' }
  }
  return {
    counts: (inner as SyncTickTickResult['counts']) ?? null,
    warnings: body.warnings ?? [],
    log: body.log ?? '',
  }
}

export async function electronNotificationsStatus(): Promise<ElectronNotificationsStatus> {
  const body = (await needBridge().app.invoke('tada.notifications.status')) as Partial<ElectronNotificationsStatus> | null
  return {
    enabled: Boolean(body?.enabled),
    supported: body?.supported !== false,
    activeCount: typeof body?.activeCount === 'number' ? body.activeCount : 0,
    stateCount: typeof body?.stateCount === 'number' ? body.stateCount : 0,
    recentEvents: Array.isArray(body?.recentEvents) ? body.recentEvents : [],
  }
}

export async function electronNotificationsSetEnabled(
  enabled: boolean,
): Promise<{ ok: true; enabled: boolean } | { ok: false; error: { code: string; message: string } }> {
  const body = (await needBridge().app.invoke('tada.notifications.setEnabled', { enabled })) as
    | { ok: true; enabled: boolean }
    | { ok: false; error: { code: string; message: string } }
    | null
  if (!body) return { ok: false, error: { code: 'ipc', message: 'no answer from the notification handler' } }
  return body
}

export async function electronAppkitStatus(): Promise<AppkitStatus> {
  return await needBridge().appkit.getStatus()
}

export async function electronDrainNow(): Promise<Awaited<ReturnType<MemogardenAppkitBridge['appkit']['drainNow']>>> {
  return await needBridge().appkit.drainNow()
}

export async function electronEnrollStart(
  opts: { instanceUrl?: string; displayName?: string } = {},
): Promise<Awaited<ReturnType<MemogardenAppkitBridge['appkit']['enrollStart']>>> {
  return await needBridge().appkit.enrollStart(opts)
}

export async function electronEnrollPoll(
  id: string,
): Promise<Awaited<ReturnType<MemogardenAppkitBridge['appkit']['enrollPoll']>>> {
  return await needBridge().appkit.enrollPoll(id)
}

export async function electronEnrollClaim(
  id: string,
  claimToken: string,
): Promise<Awaited<ReturnType<MemogardenAppkitBridge['appkit']['enrollClaim']>>> {
  return await needBridge().appkit.enrollClaim(id, claimToken)
}

export async function electronGetConnection(): Promise<
  Awaited<ReturnType<MemogardenAppkitBridge['appkit']['getConnection']>>
> {
  return await needBridge().appkit.getConnection()
}

export async function electronSetConnection(
  opts: { instanceUrl: string; instanceId?: string | null; identityMode?: string | null },
): Promise<Awaited<ReturnType<MemogardenAppkitBridge['appkit']['setConnection']>>> {
  return await needBridge().appkit.setConnection(opts)
}

export async function electronConfirmInstanceId(
  url: string,
  instanceId: string,
): Promise<Awaited<ReturnType<MemogardenAppkitBridge['appkit']['confirmInstanceId']>>> {
  return await needBridge().appkit.confirmInstanceId(url, instanceId)
}
