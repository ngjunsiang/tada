/**
 * Outbox + delta-sync engine (offline-first Layers 3+4). Every mutation the UI
 * issues goes:
 *
 *   1. `outboxEnqueue` — persistent FIFO entry `{opId, op, args, createdAt}`,
 *      written BEFORE the local apply (S1): an enqueue failure can never leave
 *      unsyncable ghost state, and a per-tab mutation chain serializes the
 *      enqueue+apply pairs so concurrent dispatches can't interleave them.
 *   2. `dispatchLocal` — @tada/core's own command handlers against the local
 *      MemoryStore, mirroring only the touched rows to IndexedDB (optimistic
 *      local apply).
 *   3. `flushOutbox` — under the cross-tab `tada-outbox` Web Lock (S1), a
 *      serialized single-flight replay over `POST /cmd` with `opId` (the
 *      server answers idempotently), draining until the outbox is EMPTY (S2)
 *      so ops enqueued mid-flush go out in the same pass.
 *
 * Server delta sync: `sync.pull` paginates a full snapshot (cold boot / epoch
 * change — accumulated across ALL pages and applied once, atomically, M1) or
 * incremental changes + tombstones. Pulls are deferred while the outbox holds
 * pending ops (S3) — a server pull must never clobber optimistic local state
 * — and run right after a flush empties the outbox.
 *
 * Sync failures never hide loaded views: React Query reads are local-backed,
 * flush failures only set the status chip / error banner.
 */
import { v7 as uuidv7 } from 'uuid'
import type { QueryClient } from '@tanstack/react-query'
import type { Item, Snapshot } from '@tada/core'
import { localStore, type LocalStoreSnapshot } from './sync-store.js'
import {
  outboxAll,
  outboxCount,
  outboxDelete,
  outboxEnqueue,
  type OutboxEntry,
} from './offline-db.js'
import {
  DrainedReadOnlyClientError,
  electronAppkitStatus,
  electronCmd,
  electronDrainNow,
  isElectronRuntime,
} from './electron-bridge.js'
import { isWebappMode } from './base.js'
import { factBackedEntry, isFactOnlyUid, itemFromEntry } from './fact-backed.js'
import { applyAppkitStatus } from './sync-store.js'
import { reportError } from './toast.js'
import { pullCompanion, wireCompanionTriggers } from './companion.js'
import { enqueueEffects, flushSessionLane, translateMutation } from './session-lane.js'
import { enqueueTriggerEffects, translateTriggerEffects } from './session-triggers.js'
import { hasLaneSeenActiveMarker, writeLaneActive } from './write-lane.js'

/** The read-only viewer's mutation guard (slice 5.1b decision 17): the
 *  companion webapp has NO write lane (§5.3 — no drain, no /cmd). The
 *  mutation hooks neutralize affordances before this point; the guard is the
 *  data-layer backstop — nothing may enqueue or dispatch a write. Slice
 *  5.1c C4: when the instance advertises the flipped write lane (§7.2
 *  Core-era flip) the guard steps aside — the lane below is the write path. */
export class ReadOnlyViewerError extends Error {
  constructor() {
    super('read-only viewer — capture and edits happen in the desktop app')
    this.name = 'ReadOnlyViewerError'
  }
}

/** Dead-code backstop (C4): a platform-mode page must NEVER fire /cmd or
 *  sync.pull — the viewer and the write lane both speak /mg + /mg/drain
 *  only. Nothing reaches these gates while the branch structure holds; the
 *  gate makes any future regression loud instead of silently leaking the
 *  legacy wire vocabulary onto the platform origin. */
export class WebappLaneViolationError extends Error {
  constructor(what: string) {
    super(`${what} is dead in platform mode — the webapp speaks /mg + /mg/drain only (§5.2/§7.3)`)
    this.name = 'WebappLaneViolationError'
  }
}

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

// ============================================================================
// Fact-backed composition (retirement recon §6 item 2, S1 write path): a
// follow-on whose SUCCESSOR (`ref`) is a retired uid has no live row to
// amend — the fact-backed overlay (sync-store's dispatch retry) answers
// core's frozen conflict there, and queueing an amend against a retired
// entity would dead-letter server-side. The honest composition rewrites the
// op, BEFORE mint/enqueue/dispatch, into `add {followsFrom: after}`: a NEW
// live successor seeded from the snapshot projection (title/kind/notes/
// start/duration/tags), following the op's `after` anchor. The drained
// create carries follows_from; the server resolves retired relation targets
// (api drain.py 47272c2 fallback). Rewriting before the enqueue keeps the
// queued op (the PWA lane replays ops verbatim), the local apply, and the
// drain translation (a create, never an amend on a dead target) ONE
// consistent op. The dead uid as `after` alone needs NO rewrite: the live
// successor amend carries the raw uid and the same fallback resolves it.
// ============================================================================
async function composeFactBackedFollowon(
  op: string,
  args: Record<string, unknown>,
): Promise<{ op: string; args: Record<string, unknown> }> {
  if (op !== 'followon') return { op, args }
  const after = args['after']
  const ref = args['ref']
  if (
    typeof after !== 'string' ||
    typeof ref !== 'string' ||
    args['detach'] !== undefined ||
    args['insert'] !== undefined
  ) {
    return { op, args }
  }
  await localStore.ensureReady()
  if (!(await isFactOnlyUid(localStore.memory, ref))) return { op, args }
  const hit = await factBackedEntry(localStore.memory, ref)
  if (!hit) return { op, args }
  const composed = itemFromEntry(hit.entry, hit.timeZone)
  return {
    op: 'add',
    args: {
      title: composed.title,
      ...(composed.kind !== 'task' ? { kind: composed.kind } : {}),
      ...(composed.notes !== undefined ? { notes: composed.notes } : {}),
      ...(composed.start !== undefined ? { start: composed.start } : {}),
      ...(composed.duration !== undefined ? { duration: composed.duration } : {}),
      ...(composed.tags.length > 0 ? { tags: composed.tags } : {}),
      followsFrom: after,
    },
  }
}

export interface MutationOutcome {
  opId: string
  /** The CommandResult the local (optimistic) apply produced. */
  result: import('@tada/core').CommandResult
}

let flushInFlight: Promise<FlushOutcome> | null = null
let pullInFlight: Promise<void> | null = null
/** S1: per-tab mutation serialization — each queueMutation chains onto this,
 *  so enqueue+local-apply pairs never interleave within a tab. */
let mutationChain: Promise<unknown> = Promise.resolve()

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

/** Client-minted uids for every op that creates a row (Layer 3 + M7): `add`
 *  always, `followon` in insert mode, and `done <seriesUid>@<start>` — the
 *  occurrence materialized offline must land on the SAME uid when the server
 *  replays the op, or the flush would duplicate/phantom it. */
function mintArgs(op: string, args: Record<string, unknown>): Record<string, unknown> {
  const finalArgs: Record<string, unknown> = { ...args }
  const placement = uidPlacement(op)
  if (placement.key && finalArgs[placement.key] === undefined) {
    // Only `add` always creates; `followon` creates only in insert mode.
    const creates = op === 'add' || (op === 'followon' && finalArgs.insert !== undefined)
    if (creates) finalArgs[placement.key] = uuidv7()
  }
  if (op === 'done' && finalArgs.uid === undefined && typeof finalArgs.ref === 'string' && finalArgs.ref.includes('@')) {
    finalArgs.uid = uuidv7()
  }
  return finalArgs
}

/** Mint a client UUIDv7 and enqueue an op — the offline-first mutation path. */
export async function queueMutation({ op, args }: MutationContext): Promise<MutationOutcome> {
  // S1: serialize through the per-tab mutex so enqueue+apply pairs run one at
  // a time (a previous chain rejection must not strand later mutations).
  const gate = mutationChain.then(
    () => runQueuedMutation(op, args),
    () => runQueuedMutation(op, args),
  )
  mutationChain = gate.catch(() => {})
  return gate
}

async function runQueuedMutation(op: string, args: Record<string, unknown>): Promise<MutationOutcome> {
  // Companion webapp: the 5.1b viewer rejects BEFORE any outbox enqueue or
  // local apply (no ghost state can diverge from the Core view); the C4
  // write lane — only when the instance advertises it — takes the branch
  // below instead. The UI hooks keep the viewer case from ever firing; this
  // is the backstop.
  // OF-29: the lane-seen-active marker degrades the cold-boot edge instead
  // of throwing — writeLaneActive() already ORs the marker in, so the
  // explicit re-check here is belt-and-braces: even if the flag lane's
  // verdict and the marker ever diverge, a device that has SEEN the lane
  // routes into it (the op queues offline; the flush's own
  // 'offline'/'pending' chip is the sync-pending banner) and drains on the
  // reconnect trigger. Only a device that has never seen the lane (fresh
  // profile / pre-C4 instance) keeps the viewer throw.
  if (isWebappMode()) {
    if (!writeLaneActive() && !hasLaneSeenActiveMarker()) throw new ReadOnlyViewerError()
    return runWebappLaneMutation(op, args)
  }
  // Electron runtime: the op executes in the MAIN process against the appkit
  // store — the main process is the outbox (§7.2), so the renderer does zero
  // IndexedDB and zero HTTP. opId keeps the replay idempotent across the
  // store's crash-resume; mintArgs still mints client uids so the drain
  // identity is deterministic and the optimistic UI hooks keep working.
  if (isElectronRuntime()) return runElectronMutation(op, args)
  const lane = await composeFactBackedFollowon(op, args)
  const opId = uuidv7()
  const finalArgs = mintArgs(lane.op, lane.args)
  // Enqueue BEFORE the local apply (S1): the outbox entry is the source of
  // truth for "this happened"; if the enqueue fails, nothing applied locally
  // and there is no unsyncable ghost row.
  const seq = await outboxEnqueue({ opId, op: lane.op, args: finalArgs, createdAt: new Date().toISOString() })
  let result: import('@tada/core').CommandResult
  try {
    result = await localStore.dispatchLocal({ op: lane.op as never, args: finalArgs } as never)
  } catch (err) {
    // The op never applied locally (e.g. a core domain rejection) — don't
    // leave it queued to be quarantined by the server for the same reason.
    await outboxDelete(seq).catch(() => {})
    await localStore.persistOutboxCount()
    throw err
  }
  await localStore.persistOutboxCount()
  void triggerFlush()
  return { opId, result }
}

/** Electron mutation path: `tada.cmd` over IPC, rejecting on failure so React
 *  Query's optimistic rollback restores the read-only cached view cleanly. A
 *  `drained_record_readonly` rejection (§7.2: offline edits of drained
 *  records fail closed) surfaces as DrainedReadOnlyClientError AND raises the
 *  clear non-blocking toast here, so the feedback lands even if a caller
 *  swallows the rejection. */
async function runElectronMutation(op: string, args: Record<string, unknown>): Promise<MutationOutcome> {
  const opId = uuidv7()
  const finalArgs = mintArgs(op, args)
  const res = await electronCmd<import('@tada/core').CommandResult>(op, finalArgs, opId)
  if (!res.ok) {
    if (res.code === 'drained_record_readonly') {
      const err = new DrainedReadOnlyClientError(res.internalUuid, res.globalUuid)
      reportError(err)
      throw err
    }
    throw new Error(res.error || `command "${op}" failed`)
  }
  return { opId, result: res.result }
}

/** C4 write-lane mutation path (webapp + advertised flip, §7.2 Core era):
 *  the op applies optimistically to the tada replica exactly as in the PWA
 *  (instant UI), then the applied op is TRANSLATED into drain-wire effects
 *  (entity create / full-mirror amend / Event-Note fact pair — session-lane
 *  translateMutation) and enqueued in the C3 outbox journal (IndexedDB,
 *  persist-before-send). The flush is the replay through the session-drain
 *  lane; client-minted internal uuids are the idempotency identity (the
 *  legacy opId's role), so replaying after a crash double-mints nothing.
 *  A locally-rejected op never enqueues (translation runs after the local
 *  apply), and the next sessionPull's full replace heals any crash window
 *  between the local apply and the enqueue (the S1 ghost-state hazard
 *  self-heals — no cursor to reset). */
async function runWebappLaneMutation(op: string, args: Record<string, unknown>): Promise<MutationOutcome> {
  const lane = await composeFactBackedFollowon(op, args)
  const opId = uuidv7()
  const finalArgs = mintArgs(lane.op, lane.args)
  // Uids mintArgs ADDED (absent in the caller's args) are the created rows —
  // the create/amend discriminator in the translation.
  const mintedUids =
    typeof finalArgs['uid'] === 'string' && lane.args['uid'] === undefined ? [finalArgs['uid'] as string] : []
  const result = await localStore.dispatchLocal({ op: lane.op as never, args: finalArgs } as never)
  // tada#10 instrumentation: an enqueue-side failure used to be
  // device-journal-only — the 12-30 create-lag family (the create surfaced
  // in the journal ~28s AFTER its capture with no client-side trace). Name
  // the op + the minted uids + the error on the console (the device-visible
  // diagnostic surface), then rethrow — behavior preserved: the mutation
  // hooks' onError still routes the rejection to the toast lane.
  try {
    const effects = await translateMutation(lane.op, finalArgs, mintedUids, result)
    if (effects.length > 0) await enqueueEffects(effects)
  } catch (err) {
    console.error(
      `[write-lane] translate/enqueue failed: op=${lane.op} mintedUids=${JSON.stringify(mintedUids)}`,
      err,
    )
    throw err
  }
  // The notify → Trigger coupling (Slice B half 2): the op's notify /
  // terminal-state implications ride the trigger queue beside the outbox
  // (replayed after the flush + refresh, when the targets exist in Core).
  const triggerEffects = await translateTriggerEffects(
    lane.op,
    finalArgs,
    result as Parameters<typeof translateTriggerEffects>[2],
  )
  await enqueueTriggerEffects(triggerEffects)
  await localStore.persistOutboxCount()
  void triggerFlush()
  return { opId, result }
}

/** Pure query — Electron mode: straight over IPC to the main-process store
 *  (zero IndexedDB, zero HTTP). Web mode: run against the local replica
 *  without touching the outbox. */
export async function queryLocal<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
  if (isElectronRuntime()) {
    const res = await electronCmd<T>(op, args)
    if (!res.ok) throw new Error(res.error || `query "${op}" failed`)
    return res.result
  }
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

/** Serialized single-flight flush. Companion webapp mode: the write lane
 *  (C4, when advertised) replays the outbox through the session-drain lane
 *  and refreshes from Core; the pre-flip viewer has nothing to flush (no
 *  outbox, no /cmd) — the trigger doubles as a pull nudge. Web mode: outbox
 *  replay over POST /cmd. Electron mode: a manual drain trigger (§7.2) in
 *  the main process — zero HTTP /cmd, zero /health. Failures keep remaining
 *  entries. */
export function triggerFlush(): Promise<FlushOutcome> {
  if (isWebappMode()) {
    if (writeLaneActive()) {
      flushInFlight ??= flushSessionLane()
        .then((outcome): FlushOutcome => ({ flushed: outcome.flushed, remaining: outcome.remaining, authExpired: outcome.authExpired }))
        .finally(() => {
          flushInFlight = null
        })
      return flushInFlight
    }
    flushInFlight ??= (async (): Promise<FlushOutcome> => {
      await pullCompanion()
      return { flushed: 0, remaining: 0, authExpired: localStore.snapshotState().syncStatus === 'auth-expired' }
    })().finally(() => {
      flushInFlight = null
    })
    return flushInFlight
  }
  if (isElectronRuntime()) {
    flushInFlight ??= runElectronFlush().finally(() => {
      flushInFlight = null
    })
    return flushInFlight
  }
  flushInFlight ??= runFlush().finally(() => {
    flushInFlight = null
  })
  return flushInFlight
}

/** Electron flush: "sync now" = drainNow in the main process (the main
 *  process also drains on its own launch/periodic triggers and pushes
 *  drain-status events; this only adds the explicit user gesture). A drain
 *  with nothing pending is skipped — the status refresh is the answer. */
async function runElectronFlush(): Promise<FlushOutcome> {
  try {
    const status = await electronAppkitStatus()
    if (!status.enrolled) {
      applyAppkitStatus(status) // local-only chip label
      return { flushed: 0, remaining: status.pendingCount, authExpired: false }
    }
    if (status.pendingCount === 0) {
      applyAppkitStatus(status)
      return { flushed: 0, remaining: 0, authExpired: false }
    }
    localStore.setSyncStatus('syncing')
    const res = await electronDrainNow()
    if (res.ok) {
      applyAppkitStatus(res.status)
      return { flushed: res.summary.drained, remaining: res.status.pendingCount, authExpired: false }
    }
    // Failure: fold the freshest status in (its lastDrainError mirrors this
    // failure), then make sure THIS message is what the chip shows. An
    // instance_id_mismatch keeps its confirm gesture in the platform panel.
    const fresh = await electronAppkitStatus()
    applyAppkitStatus(fresh)
    if (!localStore.snapshotState().syncError) localStore.setSyncError(res.error.message)
    return { flushed: 0, remaining: fresh.pendingCount, authExpired: false }
  } catch (err) {
    localStore.setSyncStatus('error')
    localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
    return { flushed: 0, remaining: 0, authExpired: false }
  }
}

/** S1: the whole drain runs under the cross-tab `tada-outbox` Web Lock, so
 *  two tabs can never replay the same outbox concurrently. Graceful fallback
 *  where navigator.locks is unavailable (old browsers, test hosts). */
async function runFlush(): Promise<FlushOutcome> {
  if (isWebappMode()) throw new WebappLaneViolationError('POST /cmd (flushOutbox)')
  await localStore.ensureReady()
  const locks = (typeof navigator !== 'undefined' ? navigator.locks : undefined) as
    | { request?: (name: string, cb: () => Promise<FlushOutcome>) => Promise<FlushOutcome> }
    | undefined
  if (typeof locks?.request !== 'function') return drainOutbox()
  return locks.request('tada-outbox', () => drainOutbox())
}

/** S2: drain-until-empty — ops enqueued mid-flush join the same pass instead
 *  of waiting for the next trigger. A pass that makes no progress (transient
 *  5xx / offline / dead session) ends the loop; the next trigger retries. */
async function drainOutbox(): Promise<FlushOutcome> {
  let total: FlushOutcome = { flushed: 0, remaining: 0, authExpired: false }
  for (;;) {
    const pass = await flushOutbox()
    total = {
      flushed: total.flushed + pass.flushed,
      remaining: pass.remaining,
      authExpired: total.authExpired || pass.authExpired,
    }
    if (total.remaining === 0 || pass.flushed === 0 || total.authExpired) break
  }
  return total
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
  // S9: recovering from auth-expired — probe before doing anything. A still
  // dead Access session stays paused (Sign-in chip); a live /health answers
  // with a clean transition back to idle (the tail's catch-up pull runs
  // whenever the outbox is empty — with leftovers it drains first).
  if (localStore.syncStatus === 'auth-expired') {
    const { authSessionDead } = await import('./session.js')
    if (await authSessionDead()) {
      return { flushed: 0, remaining, authExpired: true }
    }
    localStore.setSyncError(null)
    localStore.setSyncStatus('idle')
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
    if (quarantined !== null && remaining === 0) {
      // S3: a quarantined op diverged the replica — once the outbox has
      // emptied, drop the cursor so the pull below resyncs local state back
      // to server truth instead of staying diverged on a stale cursor.
      await localStore.resetSyncCursorForResync()
    }
    if (remaining === 0) {
      // S3: pull right after the outbox empties — post-flush catch-up, boot
      // with leftovers, auth-expired recovery, and the post-quarantine clean
      // resync above. NEVER while ops are pending: a server pull must not
      // clobber pending optimistic local state (pullSync defers on a
      // non-empty outbox as a belt-and-braces guard).
      await pullLatest()
    }
    if (quarantined !== null) {
      // pullLatest's own status write must not clobber a fresh quarantine banner
      localStore.setSyncError(quarantined)
      localStore.setSyncStatus('error')
    }
  } catch (err) {
    localStore.setSyncStatus('error')
    localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
  } finally {
    await localStore.persistOutboxCount()
  }
  return { flushed, remaining, authExpired }
}

/** Delta sync pull (Layer 4). Full snapshot on cold boot / epoch change.
 *  Companion webapp mode: the /mg inventory lane (companion.ts) — same
 *  replica, no /cmd. Electron mode: a clean no-op — the main process owns
 *  pulls/drain; the renderer never speaks HTTP to a server. */
export async function pullLatest(pageOffset?: number): Promise<void> {
  if (isWebappMode()) return pullCompanion()
  if (isElectronRuntime()) return
  await localStore.ensureReady()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  pullInFlight ??= pullSync(pageOffset).finally(() => {
    pullInFlight = null
  })
  return pullInFlight
}

interface AccumulatedFull {
  items: Item[]
  series: Item[]
  snapshots: Snapshot[]
}

async function pullSync(pageOffset?: number): Promise<void> {
  if (isWebappMode()) throw new WebappLaneViolationError('sync.pull')
  let offset = pageOffset
  try {
    // S3: never pull while ops are pending — the server's answer would
    // clobber the optimistic local state those ops describe. The flush that
    // empties the outbox pulls immediately after.
    if ((await outboxCount()) > 0) {
      localStore.setSyncStatus('pending')
      return
    }
    localStore.setSyncStatus('syncing')
    // M1: a paginated full sync (hasMore: true across pages) accumulates EVERY
    // page first — items, series, snapshots, and the FINAL page's cursor /
    // epoch — and applies the complete snapshot exactly once, atomically.
    // Intermediate pages must never clear memory or delete rows.
    let acc: AccumulatedFull | null = null
    let finalCursor = 0
    let finalEpoch = ''
    let changed = false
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
      if (payload.full) {
        acc ??= { items: [], series: [], snapshots: [] }
        acc.items.push(...payload.items)
        acc.series.push(...payload.series)
        acc.snapshots.push(...payload.snapshots)
        finalCursor = payload.syncCursor
        finalEpoch = payload.dbEpoch
        if (!payload.hasMore || payload.nextCursor === null) {
          // The complete accumulated snapshot is in hand — replace the
          // replica once, cleanly (stale uids not in the set are removed).
          changed =
            (await localStore.applySyncPull({
              ...payload,
              items: acc.items,
              series: acc.series,
              snapshots: acc.snapshots,
              deletedItems: [],
              deletedSeries: [],
              syncCursor: finalCursor,
              dbEpoch: finalEpoch,
            })) || changed
          break
        }
        offset = payload.nextCursor
        continue
      }
      changed = (await localStore.applySyncPull(payload)) || changed
      if (!payload.hasMore || payload.nextCursor === null) break
      offset = payload.nextCursor
    }
    localStore.setSyncError(null)
    const pending = await outboxCount()
    localStore.setSyncStatus(pending > 0 ? 'pending' : 'idle')
    // S6: a zero-delta pull changed nothing — don't churn every mounted query.
    if (changed) invalidateReadQueries()
  } catch (err) {
    // A failed sync.pull must never blank loaded views — just flag the chip.
    // S9: an expired CF Access session during pull transitions cleanly to
    // auth-expired (the Sign-in chip), not a generic error.
    const { authSessionDead } = await import('./session.js')
    if (await authSessionDead()) {
      localStore.setSyncStatus('auth-expired')
      localStore.setSyncError(null)
    } else {
      localStore.setSyncStatus(navigator.onLine === false ? 'offline' : 'error')
      localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
    }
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
  mutationChain = Promise.resolve()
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

/** Wire global triggers: online, visibilitychange, focus + SW outbox messages.
 *  Companion webapp mode: the viewer's own trigger set (companion.ts) — a
 *  comeback re-probes the session through a pull; no SW outbox lane.
 *  Electron mode: no service worker exists — the window-level triggers stay
 *  (they nudge the main-process drain) and the SW lane is skipped. */
export function wireSyncTriggers(): () => void {
  if (isWebappMode()) return wireCompanionTriggers()
  if (isElectronRuntime()) {
    const onOnline = () => void triggerFlush()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void triggerFlush()
    }
    const onFocus = () => void triggerFlush()
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
  }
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
