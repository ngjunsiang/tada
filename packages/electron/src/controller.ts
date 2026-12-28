/**
 * TadaElectronController — the testable headless main-process controller
 * (slice plan §3 Slice C). Composes the §6 store, the §7 drain client, the
 * §8 connection registry, the §10.3 enrollment lane, the notification
 * engine, and the TickTick sync engine, and exposes EXACTLY the pinned IPC
 * contract:
 *
 *   appkit:status · appkit:drain · appkit:enroll-start · appkit:enroll-poll ·
 *   appkit:enroll-claim · appkit:connection:get · appkit:connection:set ·
 *   appkit:connection:confirm
 *   app:tada.cmd · app:tada.syncTickTick ·
 *   app:tada.notifications.status · app:tada.notifications.setEnabled ·
 *   app:tada.notifications.sweepNow · app:tada.window.close
 *
 * Main-pushed event channels: 'store-changed' ({ rev, source }),
 * 'navigate', 'drain-status' (the FULL AppkitStatus object).
 *
 * Every `appkit:*` handler answers the uniform envelope pinned in
 * packages/web/src/lib/electron-bridge.ts: `{ ok: true, … }` or
 * `{ ok: false, error: { code, message, … } }` — errors carry stable
 * `.code` strings, and instance-identity mismatches additionally carry
 * `expectedInstanceId` / `actualInstanceId` / `url` so the renderer can
 * offer the §8.1 confirm gesture.
 *
 * `dispatch` (which ALWAYS runs the rollover sweep first) runs over the
 * CachedStore; non-mutating ops run under `withReadOnlyRollover` so the
 * sweep skips drained records offline instead of crashing reads; mutating
 * ops with an `opId` are replay-safe through the AppliedOpsLog persisted at
 * `<rootDir>/app_local/applied-ops.json` (inside the §6 root, §6.1).
 */
import * as path from 'node:path'

import { dispatch, nowNaive, type Command, type CommandResult, type Store, defaultZone } from '@tada/core'
import { CommandError } from '@tada/core'
import { CachedStore, AppliedOpsLog } from '@tada/adapters'
import {
  AppkitError,
  DrainedRecordReadOnlyError,
  InstanceIdMismatchError,
  normalizeInstanceUrl,
  probeHealth,
  type ConnectionRegistry,
  type CoreClient,
  type CredentialAdapter,
  type DrainSummary,
  type DrainClient,
  type EnrollmentClient,
  type EnrollmentIntake,
  type EnrollmentManifest,
  type ClaimOutcome,
  type IdentityMode,
  type InstanceEntry,
  type LocalStore,
} from '@memogarden/appkit'
import type { ElectronNotificationEngine } from './notifications.js'
import type { RedrainBatch, RedrainTakePort } from './redrain.js'
import type { SyncCounts, TickTickSyncEngine } from './ticktick.js'

/** Injectable fetch for best-effort `/-/health` probes (tests); default = globalThis.fetch. */
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

// ============================================================================
// IPC contract types (pinned to packages/web/src/lib/electron-bridge.ts)
// ============================================================================

export interface TadaCmdRequest {
  op: Command['op']
  args: Record<string, unknown>
  opId?: string
}

export type TadaCmdResponse =
  | { ok: true; result: CommandResult; replayed?: boolean }
  | { ok: false; error: string; code: string; internalUuid?: string; globalUuid?: string }

/** UI drain summary — `DrainSummary` with `rejected` narrowed to a count. */
export interface DrainSummaryUi {
  drained: number
  duplicates: number
  deferred: number
  rejected: number
  batchesSent: number
  replayedBatches: number
}

/** Pinned to electron-bridge.ts `AppkitStatus` — keep the shape VERBATIM. */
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

/** Uniform appkit error payload — mismatch errors carry the identity trio. */
export interface AppkitErrorPayload {
  code: string
  message: string
  expectedInstanceId?: string
  actualInstanceId?: string
  url?: string
}

/** The connection view every connection handler answers with. */
export interface ConnectionView {
  instanceUrl: string | null
  instanceId: string | null
  identityMode: string | null
}

/** Ops whose dispatch must never write outside the automatic rollover sweep. */
export const READ_ONLY_OPS = new Set<Command['op']>([
  'list',
  'show',
  'review',
  'search',
  'chains',
  'tags',
  'inventory',
])

export interface TadaElectronControllerOptions {
  localStore: LocalStore
  /** The tada store wrapped by cachedStore; also drives notifications/sync. */
  tadaStore: Store
  cachedStore: CachedStore
  zone?: string
  /** Injectable clock for `lastDrainAt` (tests); defaults to wall clock. */
  clock?: () => Date
  registry: ConnectionRegistry
  credentials: CredentialAdapter
  enrollment: EnrollmentClient
  /** Live Core client when enrolled, else null (§7.2 drained-edit lane). */
  getCoreClient: () => CoreClient | null
  drainClient: DrainClient
  notifications: ElectronNotificationEngine
  ticktick: TickTickSyncEngine
  /** Periodic drain interval; default 60s, 0 disables (tests). */
  drainIntervalMs?: number
  /** app:tada.window.close lane (main wires closeAndDestroyWindow(win)). */
  closeWindow?: () => void
  /** Injectable fetch for `/-/health` probes; defaults to globalThis.fetch. */
  healthFetch?: FetchLike
  /**
   * POST-FLIP only (C4): the persisted redrain queue — every drain run
   * takes its entries as `drainNow({amends, retires})` (retires = the
   * conversion lane, 2026-12-28) and settles them by the run's outcome:
   * complete (file-remove-on-success) after a run that drained them,
   * restore on a thrown run or a joined run. Absent (pre-flip) = plain
   * `drainNow()`.
   */
  redrainQueue?: RedrainTakePort
  /**
   * POST-FLIP only (C4): the cache-refresh re-pull (Core reads refresh the
   * §6 cache on launch + after successful drains). Failures keep local —
   * the refresher never throws into the trigger's caller.
   */
  cacheRefresh?: { refresh(): Promise<unknown> }
  /**
   * The notify → Trigger dispatcher (Slice B half 2): flushed after every
   * successful drain outcome — a just-drained record's trigger effect
   * (queued while the entity was undrained) fires once its target_uuid
   * resolves. Fire-and-forget, never throws into the caller.
   */
  triggerDispatch?: { flush(): Promise<void> }
}

type WindowGetter = () => { isDestroyed(): boolean; webContents: { send(channel: string, payload: unknown): void } } | null | undefined

interface IpcMainLike {
  handle(channel: string, handler: (...args: unknown[]) => unknown): void
}

/** `app_local/enrollment.json` — the persisted RFC-018 claim outcome (no key material). */
interface EnrollmentRecord {
  agentId: string | null
  keyId: string | null
}

const ENROLLMENT_FILE = 'enrollment.json'

export class TadaElectronController {
  readonly localStore: LocalStore
  readonly tadaStore: Store
  readonly cachedStore: CachedStore
  readonly zone: string
  private readonly opts: TadaElectronControllerOptions
  private readonly clock: () => Date
  private readonly healthFetch: FetchLike
  private appliedOps: AppliedOpsLog | null = null
  private appliedOpsOpening: Promise<AppliedOpsLog> | null = null
  private getWindow: WindowGetter = () => null
  private lastDrainSummary: DrainSummary | null = null
  private lastDrainAt: string | null = null
  private lastDrainError: { code: string; message: string } | null = null
  private enrollmentRecord: EnrollmentRecord | null = null

  constructor(opts: TadaElectronControllerOptions) {
    this.opts = opts
    this.localStore = opts.localStore
    this.tadaStore = opts.tadaStore
    this.cachedStore = opts.cachedStore
    this.zone = opts.zone ?? defaultZone()
    this.clock = opts.clock ?? (() => new Date())
    this.healthFetch = opts.healthFetch ?? ((...args) => globalThis.fetch(...args))
  }

  /**
   * Open the AppliedOpsLog at `<rootDir>/app_local/applied-ops.json` (§6.1:
   * rides INSIDE the store root) and load the persisted enrollment record
   * (`app_local/enrollment.json`) so `agentId` survives restart. Called by
   * boot; handleCmd self-prepares for safety.
   */
  async prepare(): Promise<this> {
    this.enrollmentRecord ??= await this.readEnrollmentRecord()
    await this.ensureAppliedOps()
    return this
  }

  private ensureAppliedOps(): Promise<AppliedOpsLog> {
    if (this.appliedOps) return Promise.resolve(this.appliedOps)
    this.appliedOpsOpening ??= AppliedOpsLog.open(
      path.join(this.localStore.rootDir, 'app_local'),
    ).then((log) => {
      this.appliedOps = log
      return log
    })
    return this.appliedOpsOpening
  }

  // -- lifecycle -----------------------------------------------------------------

  /** Launch triggers (§7.2): non-blocking drain + periodic drain + 20s sweep.
   *  POST-FLIP (C4): the launch also fires the cache-refresh re-pull. */
  start(): void {
    const intervalMs = this.opts.drainIntervalMs ?? 60_000
    if (intervalMs > 0) this.opts.drainClient.startPeriodic(intervalMs)
    this.opts.notifications.start(20_000)
    this.drainNowNonBlocking()
    this.refreshCacheBestEffort()
  }

  stop(): void {
    this.opts.drainClient.stopPeriodic()
    this.opts.notifications.stop()
  }

  /** POST-FLIP cache-refresh re-pull (launch + post-drain cadence): Core
   *  reads refresh the local cache; failures keep local + log (the
   *  refresher never throws). Skipped when not enrolled — a keyless query
   *  can only fail. */
  private refreshCacheBestEffort(): void {
    if (!this.opts.cacheRefresh) return
    if (this.opts.getCoreClient() === null) return
    void this.opts.cacheRefresh.refresh().catch(() => {
      /* the refresher degrades internally; this is belt and braces */
    })
  }

  /** Non-blocking drain check; safe when not enrolled (error lands in status).
   *  POST-FLIP: carries the redrain entries — amends + conversion retires —
   *  taken from the persisted queue and settled by the run's outcome:
   *  complete (file-remove-on-success) after a run that drained them,
   *  restore after a thrown run or a joined run (a rejected entry inside a
   *  completed run is NOT restored: permanently invalid payloads would
   *  loop forever, and the rejection rides the DrainSummary). */
  drainNowNonBlocking(): void {
    void this.takeRedrainAndDrain()
      .then((summary) => this.recordDrainOutcome(summary))
      .catch(() => {
        /* takeRedrainAndDrain's own failure path already recorded it */
      })
  }

  /** One queue-fed drain run (shared by the non-blocking and IPC lanes):
   *  take the batch, drain, settle the batch by the run's outcome. The
   *  durability contract (review P1): the taken entries stay in the queue
   *  file until settle — a kill anywhere inside the window re-drains them
   *  idempotently. A run owned by another trigger (the DrainClient's
   *  periodic timer drains the store outbox only, never this batch):
   *  joining it must not settle the batch — the entries are restored and
   *  ride the next trigger instead of being dropped undrained. */
  private async takeRedrainAndDrain(): Promise<DrainSummary> {
    const empty: RedrainBatch = { amends: [], retires: [] }
    const batch = this.opts.redrainQueue ? await this.opts.redrainQueue.takeAll() : empty
    const took = batch.amends.length > 0 || batch.retires.length > 0
    const opts: { amends?: typeof batch.amends; retires?: typeof batch.retires } = {}
    if (batch.amends.length > 0) opts.amends = batch.amends
    if (batch.retires.length > 0) opts.retires = batch.retires
    // Join detection: read busy synchronously right before drainNow — no
    // await may sit between the read and the call (a run started in that
    // gap would turn this call into an undetected join).
    const joined = took && this.opts.redrainQueue ? this.opts.drainClient.busy : false
    try {
      const summary = await this.opts.drainClient.drainNow(opts)
      if (this.opts.redrainQueue && took) {
        if (joined) await this.opts.redrainQueue.restore(batch).catch(() => {})
        else await this.opts.redrainQueue.complete(batch).catch(() => {})
      }
      return summary
    } catch (err) {
      if (this.opts.redrainQueue && took) {
        await this.opts.redrainQueue.restore(batch).catch(() => {})
      }
      await this.recordDrainFailure(err)
      throw err
    }
  }

  /**
   * Record any drain outcome (manual, launch, periodic — main.ts wires the
   * DrainClient callbacks here too) and push the FULL AppkitStatus on
   * 'drain-status' so every subscriber sees one consistent snapshot.
   * POST-FLIP: a successful run also fires the cache-refresh re-pull (Core
   * truth converges the local cache, including the just-amended records).
   */
  async recordDrainOutcome(summary: DrainSummary): Promise<AppkitStatus> {
    this.lastDrainSummary = summary
    this.lastDrainAt = this.clock().toISOString()
    this.lastDrainError = null
    this.refreshCacheBestEffort()
    // The notify → Trigger lane rides every successful drain (Slice B
    // half 2): effects queued while records were undrained now resolve.
    // Fire-and-forget — a dispatch failure never masks the drain status.
    try {
      void this.opts.triggerDispatch?.flush()
    } catch {
      /* listener errors never mask the drain outcome */
    }
    const status = await this.getStatus()
    this.emit('drain-status', status)
    return status
  }

  /** Record a drain failure and push the FULL AppkitStatus. */
  async recordDrainFailure(err: unknown): Promise<AppkitStatus> {
    this.lastDrainError = { code: drainCodeOf(err), message: msg(err) }
    const status = await this.getStatus()
    this.emit('drain-status', status)
    return status
  }

  // -- event push ------------------------------------------------------------------

  emit(channel: string, payload: unknown): void {
    const win = this.getWindow()
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send(channel, payload)
      } catch {
        /* window died mid-send */
      }
    }
  }

  /**
   * Bind every pinned channel. `getWindow` is consulted on every push so a
   * destroyed window never receives events. Handlers are registered BEFORE
   * the window loads (ipcMain.handle works before app.whenReady), so the
   * first renderer invoke cannot race registration.
   */
  registerIpc(ipcMain: IpcMainLike, getWindow: WindowGetter): void {
    this.getWindow = getWindow
    // ipcMain.handle invokes handlers as (event, ...invokeArgs) — the wrappers
    // below destructure positionally.
    ipcMain.handle('appkit:status', () => this.getStatus())
    ipcMain.handle('appkit:drain', () => this.handleDrain())
    ipcMain.handle('appkit:enroll-start', (...a: unknown[]) =>
      this.handleEnrollStart(a[1] as { instanceUrl?: string; displayName?: string; capabilities?: string[] } | undefined),
    )
    ipcMain.handle('appkit:enroll-poll', (...a: unknown[]) => this.handleEnrollPoll(a[1] as string | undefined))
    ipcMain.handle('appkit:enroll-claim', (...a: unknown[]) =>
      this.handleEnrollClaim(a[1] as string | undefined, a[2] as string | undefined),
    )
    ipcMain.handle('appkit:connection:get', () => this.handleConnectionGet())
    ipcMain.handle('appkit:connection:set', (...a: unknown[]) =>
      this.handleConnectionSet(a[1] as { instanceUrl?: string; url?: string; instanceId?: string | null; identityMode?: string | null } | undefined),
    )
    ipcMain.handle('appkit:connection:confirm', (...a: unknown[]) =>
      this.handleConnectionConfirm(a[1] as string | undefined, a[2] as string | undefined),
    )
    ipcMain.handle('app:tada.cmd', (...a: unknown[]) => this.handleCmd(a[1] as TadaCmdRequest | undefined))
    ipcMain.handle('app:tada.syncTickTick', () => this.handleSyncTickTick())
    ipcMain.handle('app:tada.notifications.status', () => this.opts.notifications.getStatus())
    ipcMain.handle('app:tada.notifications.setEnabled', (...a: unknown[]) => {
      // Accept { enabled: boolean } (the pinned bridge payload) or a bare boolean.
      const arg = a[1] as { enabled?: unknown } | boolean | undefined
      const enabled =
        typeof arg === 'object' && arg !== null && 'enabled' in arg
          ? Boolean((arg as { enabled: unknown }).enabled)
          : Boolean(arg)
      return this.opts.notifications.setEnabled(enabled).then(() => ({ ok: true, enabled }))
    })
    ipcMain.handle('app:tada.notifications.sweepNow', (...a: unknown[]) => {
      const arg = a[1] as { nowIso?: string } | undefined
      const parsed = arg?.nowIso ? new Date(arg.nowIso) : undefined
      const now = parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined
      return this.opts.notifications.sweepNow(now).then((res) => ({
        ok: true,
        fired: res.fired,
        retracted: res.retracted,
        activeTags: this.opts.notifications.getActiveTags(),
      }))
    })
    ipcMain.handle('app:tada.window.close', () => {
      this.opts.closeWindow?.()
      return { ok: true }
    })
  }

  /** Navigation gesture from the notification engine → 'navigate' push. */
  navigateToRef(ref: string): void {
    this.emit('navigate', { ref, path: `/i/${ref}` })
  }

  /** Done gesture from the notification engine → dispatch `done` + pushes. */
  async completeRef(ref: string): Promise<TadaCmdResponse> {
    const response = await this.handleCmd({ op: 'done', args: { ref } })
    return response
  }

  // -- appkit handlers ----------------------------------------------------------------

  /** The FULL pinned status (electron-bridge.ts AppkitStatus, verbatim shape). */
  async getStatus(): Promise<AppkitStatus> {
    const entry = await this.opts.registry.resolveInstance('tada').catch(() => null)
    const [entities, remap] = await Promise.all([
      this.localStore.listAllEntities(),
      this.localStore.getRemap(),
    ])
    let drainedCount = 0
    for (const record of entities) {
      if (remap[record.internal_uuid]) drainedCount++
    }
    this.enrollmentRecord ??= await this.readEnrollmentRecord()
    return {
      slug: 'tada',
      enrolled: this.opts.getCoreClient() !== null,
      agentId: this.enrollmentRecord.agentId,
      instanceUrl: entry?.instance_url ?? null,
      instanceId: entry?.instance_id ?? null,
      identityMode: entry?.identity_mode ?? null,
      pendingCount: entities.length - drainedCount,
      drainedCount,
      lastDrainAt: this.lastDrainAt,
      lastDrainSummary: this.lastDrainSummary ? summaryForUi(this.lastDrainSummary) : null,
      lastDrainError: this.lastDrainError,
      credentialBackend: this.opts.credentials.backendName(),
      storeRoot: this.localStore.rootDir,
    }
  }

  private async handleDrain(): Promise<
    | { ok: true; summary: DrainSummaryUi; status: AppkitStatus }
    | { ok: false; error: AppkitErrorPayload }
  > {
    try {
      const summary = await this.takeRedrainAndDrain()
      const status = await this.recordDrainOutcome(summary)
      return { ok: true, summary: summaryForUi(summary), status }
    } catch (err) {
      return { ok: false, error: this.errorOf(err, 'drain_failed') }
    }
  }

  private async handleEnrollStart(opts?: {
    instanceUrl?: string
    displayName?: string
    capabilities?: string[]
  }): Promise<
    | { ok: true; id: string; status: string; displayName: string; expiresAt: string; claimToken: string; identityMode: string }
    | { ok: false; error: AppkitErrorPayload }
  > {
    try {
      // A URL typed alongside "enroll" is saved first so the enrollment lane
      // (and every later handler) resolves the same instance.
      if (typeof opts?.instanceUrl === 'string' && opts.instanceUrl.trim() !== '') {
        const saved = await this.handleConnectionSet({ instanceUrl: opts.instanceUrl })
        if (!saved.ok) return saved
      }
      const entry = await this.requireInstance()
      const intake: EnrollmentIntake = await this.opts.enrollment.startNativeEnrollment(entry.instance_url, {
        appSlug: 'tada',
        displayName: opts?.displayName ?? 'tada (Electron)',
        capabilities: (opts?.capabilities ?? ['mg_api', 'sse', 'app_drain']) as Array<
          'mg_api' | 'sse' | 'app_drain'
        >,
      })
      const identityMode = await this.resolveIdentityMode(entry)
      return {
        ok: true,
        id: intake.id,
        status: intake.status,
        displayName: intake.display_name,
        expiresAt: intake.expires_at,
        claimToken: intake.claim_token,
        identityMode,
      }
    } catch (err) {
      return { ok: false, error: this.errorOf(err) }
    }
  }

  private async handleEnrollPoll(id?: string): Promise<
    | { ok: true; id: string; status: string; decidedAt: string | null }
    | { ok: false; error: AppkitErrorPayload }
  > {
    try {
      const entry = await this.requireInstance()
      if (!id || typeof id !== 'string') throw new AppkitError('enrollment id is required', 'validation')
      const manifest: EnrollmentManifest = await this.opts.enrollment.pollEnrollment(entry.instance_url, id)
      return { ok: true, id: manifest.id, status: manifest.status, decidedAt: manifest.decided_at ?? null }
    } catch (err) {
      return { ok: false, error: this.errorOf(err) }
    }
  }

  private async handleEnrollClaim(id?: string, token?: string): Promise<
    | { ok: true; agentId?: string; keyId: string; capabilities: string[]; scopeGrants: string[]; status: AppkitStatus }
    | { ok: false; error: AppkitErrorPayload }
  > {
    try {
      const entry = await this.requireInstance()
      if (!id || typeof id !== 'string') throw new AppkitError('enrollment id is required', 'validation')
      if (!token || typeof token !== 'string') throw new AppkitError('claim token is required', 'validation')
      // The api key goes straight into the credential adapter (§2.2) and is
      // NOT part of the returned outcome.
      const outcome: ClaimOutcome = await this.opts.enrollment.claimEnrollment(
        entry.instance_url,
        id,
        token,
        this.opts.credentials,
      )
      // Persist the claim identity (agent survives restart; no key material).
      this.enrollmentRecord = { agentId: outcome.agent_id ?? null, keyId: outcome.key_id }
      await this.localStore.writeAppLocalJson(ENROLLMENT_FILE, this.enrollmentRecord)
      if (entry.instance_id) await this.localStore.setInstanceId(entry.instance_id)
      const status = await this.getStatus()
      this.emit('drain-status', status)
      return {
        ok: true,
        ...(outcome.agent_id !== undefined ? { agentId: outcome.agent_id } : {}),
        keyId: outcome.key_id,
        capabilities: outcome.capabilities,
        scopeGrants: outcome.scope_grants,
        status,
      }
    } catch (err) {
      return { ok: false, error: this.errorOf(err) }
    }
  }

  private async handleConnectionGet(): Promise<ConnectionView> {
    const entry = await this.opts.registry.resolveInstance('tada').catch(() => null)
    return {
      instanceUrl: entry?.instance_url ?? null,
      instanceId: entry?.instance_id ?? null,
      identityMode: entry?.identity_mode ?? null,
    }
  }

  private async handleConnectionSet(opts?: {
    instanceUrl?: string
    url?: string
    instanceId?: string | null
    identityMode?: string | null
  }): Promise<{ ok: true; connection: ConnectionView } | { ok: false; error: AppkitErrorPayload }> {
    try {
      const rawUrl = typeof opts?.instanceUrl === 'string' && opts.instanceUrl.trim() !== '' ? opts.instanceUrl : opts?.url
      if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
        throw new AppkitError('instanceUrl is required', 'validation')
      }
      const url = normalizeInstanceUrl(rawUrl)

      // Best-effort probe: learn instance_id / identity_mode when not given
      // explicitly. Offline / unreachable → still save the URL (offline
      // configuration must work).
      const previous = await this.opts.registry.resolveInstance('tada').catch(() => null)
      let instanceId = typeof opts?.instanceId === 'string' && opts.instanceId ? opts.instanceId : null
      let identityMode: IdentityMode | string | null = opts?.identityMode ?? null
      if (!instanceId || !identityMode) {
        try {
          const health = await probeHealth(url, this.healthFetch)
          if (!instanceId && health.instance_id) instanceId = health.instance_id
          if (!identityMode && health.identity_mode) identityMode = health.identity_mode
        } catch {
          /* probe is best-effort — save the URL regardless */
        }
      }

      // Fail closed: a DIFFERENT instance_id observed on the SAME url means
      // possible re-point or spoof — the explicit confirm gesture decides.
      if (
        previous?.instance_id &&
        previous.instance_url === url &&
        instanceId &&
        instanceId !== previous.instance_id
      ) {
        throw new InstanceIdMismatchError(url, previous.instance_id, instanceId)
      }

      await this.opts.registry.setOverride('tada', {
        instance_url: url,
        discovered_via: 'manual',
        last_seen: new Date().toISOString(),
        ...(instanceId ? { instance_id: instanceId } : {}),
        ...(identityMode ? { identity_mode: identityMode as IdentityMode } : {}),
      })
      if (instanceId) await this.localStore.setInstanceId(instanceId)
      return { ok: true, connection: await this.handleConnectionGet() }
    } catch (err) {
      return { ok: false, error: this.errorOf(err) }
    }
  }

  private async handleConnectionConfirm(
    url?: string,
    instanceId?: string,
  ): Promise<{ ok: true; connection: ConnectionView } | { ok: false; error: AppkitErrorPayload }> {
    try {
      if (typeof url === 'string' && url.trim() !== '') {
        const normalized = normalizeInstanceUrl(url)
        const previous = await this.opts.registry.resolveInstance('tada').catch(() => null)
        if (!previous || previous.instance_url !== normalized) {
          await this.opts.registry.setOverride('tada', {
            instance_url: normalized,
            discovered_via: 'manual',
            last_seen: new Date().toISOString(),
          })
        }
      }
      let id = instanceId
      if (!id) {
        // No explicit id: pin whatever the instance currently advertises
        // (probe fails closed when unreachable or already mismatched).
        const health = await this.opts.registry.verifyPinnedInstance('tada', this.healthFetch)
        id = health.instance_id
      }
      await this.opts.registry.confirmInstanceId('tada', id)
      await this.localStore.setInstanceId(id)
      // The §8.1 confirm gesture resolves a recorded mismatch.
      if (this.lastDrainError?.code === 'instance_id_mismatch') this.lastDrainError = null
      const connection = await this.handleConnectionGet()
      this.emit('drain-status', await this.getStatus())
      return { ok: true, connection }
    } catch (err) {
      return { ok: false, error: this.errorOf(err) }
    }
  }

  private async requireInstance(): Promise<InstanceEntry> {
    const entry = await this.opts.registry.resolveInstance('tada')
    if (!entry) {
      throw new AppkitError(
        'no MemoGarden instance configured — set a connection first (appkit:connection:set)',
        'unknown_instance',
      )
    }
    return entry
  }

  /** identity_mode for enroll-start: stored first, else probe, else 'none'. */
  private async resolveIdentityMode(entry: InstanceEntry): Promise<string> {
    if (entry.identity_mode) return entry.identity_mode
    try {
      return await this.opts.enrollment.discoverIdentityMode(entry.instance_url)
    } catch {
      return 'none'
    }
  }

  private async readEnrollmentRecord(): Promise<EnrollmentRecord> {
    const raw = await this.localStore.readAppLocalJson<Partial<EnrollmentRecord>>(ENROLLMENT_FILE)
    return {
      agentId: typeof raw?.agentId === 'string' && raw.agentId ? raw.agentId : null,
      keyId: typeof raw?.keyId === 'string' && raw.keyId ? raw.keyId : null,
    }
  }

  /** Uniform appkit error payload; mismatch errors carry the identity trio. */
  private errorOf(err: unknown, fallbackCode = 'internal'): AppkitErrorPayload {
    const base: AppkitErrorPayload = { code: (err as AppkitError | undefined)?.code ?? fallbackCode, message: msg(err) }
    if (err instanceof InstanceIdMismatchError) {
      return {
        ...base,
        expectedInstanceId: err.expectedInstanceId,
        actualInstanceId: err.actualInstanceId,
        url: err.url,
      }
    }
    return base
  }

  // -- app:tada handlers -----------------------------------------------------------------

  async handleCmd(payload?: Partial<TadaCmdRequest>): Promise<TadaCmdResponse> {
    if (!payload || typeof payload.op !== 'string') {
      return { ok: false, error: 'op is required', code: 'validation' }
    }
    const op = payload.op as Command['op']
    const cmd = { op, args: payload.args ?? {} } as Command
    const mutating = !READ_ONLY_OPS.has(op)
    const ctx = { zone: this.zone, now: nowNaive(this.zone) }
    const writesBefore = this.cachedStore.writes

    const run = async (): Promise<CommandResult> => {
      if (!mutating) {
        return this.tadaStoreHasReadOnly()
          ? await (
              this.opts.tadaStore as unknown as {
                withReadOnlyRollover<T>(fn: () => Promise<T>): Promise<T>
              }
            ).withReadOnlyRollover(() => dispatch(this.cachedStore, cmd, ctx))
          : await dispatch(this.cachedStore, cmd, ctx)
      }
      return dispatch(this.cachedStore, cmd, ctx)
    }

    try {
      if (mutating && payload.opId) {
        const appliedOps = await this.ensureAppliedOps()
        const { result, replayed } = await appliedOps.run(payload.opId, run)
        this.emitChanged(writesBefore)
        return { ok: true, result, replayed }
      }
      const result = await run()
      this.emitChanged(writesBefore)
      return { ok: true, result }
    } catch (err) {
      if (err instanceof DrainedRecordReadOnlyError) {
        return {
          ok: false,
          error: err.message,
          code: 'drained_record_readonly',
          internalUuid: err.internalUuid,
          globalUuid: err.globalUuid,
        }
      }
      if (err instanceof CommandError) {
        return { ok: false, error: err.message, code: err.code }
      }
      return { ok: false, error: msg(err), code: 'internal' }
    }
  }

  private tadaStoreHasReadOnly(): boolean {
    return typeof (this.opts.tadaStore as { withReadOnlyRollover?: unknown }).withReadOnlyRollover === 'function'
  }

  private emitChanged(writesBefore: number): void {
    if (this.cachedStore.writes !== writesBefore) {
      this.emit('store-changed', { rev: this.cachedStore.writes, source: 'cmd' })
    }
  }

  async handleSyncTickTick(): Promise<
    { ok: true; counts: SyncCounts } | { ok: false; error: string; code: string }
  > {
    try {
      const counts = await this.opts.ticktick.run()
      this.cachedStore.invalidateAll()
      this.emit('store-changed', { rev: this.cachedStore.writes, source: 'ticktick' })
      // Non-blocking drain check when enrolled (the store doubles as the outbox).
      if (this.opts.getCoreClient() !== null) this.drainNowNonBlocking()
      return { ok: true, counts }
    } catch (err) {
      return { ok: false, error: msg(err), code: codeOf(err) }
    }
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function codeOf(err: unknown): string {
  return (err as AppkitError | undefined)?.code ?? 'internal'
}

function drainCodeOf(err: unknown): string {
  return (err as AppkitError | undefined)?.code ?? 'drain_failed'
}

/** DrainSummary → the pinned UI shape (`rejected` array → count). */
function summaryForUi(summary: DrainSummary): DrainSummaryUi {
  return {
    drained: summary.drained,
    duplicates: summary.duplicates,
    deferred: summary.deferred,
    rejected: summary.rejected.length,
    batchesSent: summary.batchesSent,
    replayedBatches: summary.replayedBatches,
  }
}
