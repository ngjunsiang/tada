/**
 * tada Electron main entry (slice plan §3 Slice C).
 *
 * ELECTRON 41 ESM RULE (Slice A finding): this module MUST NOT top-level-
 * await `bootElectronShell` / `app.whenReady()` — Electron only emits
 * `ready` after the main module finishes evaluating, so a top-level await
 * deadlocks boot. Everything async runs inside `boot()` kicked with
 * `void boot().catch(...)`.
 *
 * Boot order (all normative):
 *   1. §4.1 electron_major gate — BEFORE the single-instance lock, the
 *      store open, or any safeStorage touch: a mismatch exits code 2 with
 *      ZERO side effects.
 *   2. userData isolation — `app.setPath('userData', <storeDir>/app_local/
 *      electron-userdata)` BEFORE `requestSingleInstanceLock()`, so
 *      scratch/E2E launches get their own single-instance lock and never
 *      pollute `~/.config/Electron` or collide with a live user instance.
 *   3. safeStorage lazily — Chromium's safeStorage on Linux only becomes
 *      reliable after `app.whenReady()`; reading it before ready can report
 *      `basic_text` or fail on headless shells. The enrolled flag starts
 *      false and is refreshed right after `bootElectronShell` (which
 *      awaited whenReady) and on every setSecret/deleteSecret — so
 *      `getCoreClient()` stays synchronous while NEVER touching
 *      safeStorage before ready.
 *
 * Config (env):
 *   TADA_ELECTRON_STORE_DIR            store root (default ~/.local/share/memogarden/tada)
 *   MEMOGARDEN_INSTANCES_PATH          shared instance registry (default ~/.config/memogarden/instances.json)
 *   TADA_ELECTRON_VAULT_PATH           credential vault (default <storeDir>/app_local/credentials.vault.json — ciphertext-only)
 *   TADA_ELECTRON_MAJOR_RANGE          optional electron_major override (default reads memogarden.app.yaml)
 *   TADA_ELECTRON_DRAIN_INTERVAL_MS    periodic drain interval (default 60000; 0 disables)
 *   TADA_ELECTRON_TEST_MODE            "1" enables the test-only hooks below
 *   TADA_ELECTRON_MOCK_NOTIFICATIONS   "1" (test mode): in-memory notification sink logged to app_local/notify/mock-log.jsonl
 *   TADA_ELECTRON_ALLOW_BASIC_TEXT_KEYRING  "1" (test mode ONLY, headless CI without a keyring): permit safeStorage basic_text
 *   TADA_ELECTRON_TICKTICK_STUB_JSON   (test mode): canned ticktick-cli responses, keyed by args joined with spaces
 *
 * In production (TADA_ELECTRON_TEST_MODE unset) the fail-closed posture is
 * unconditional: basic_text keyring is ALWAYS refused, and the real
 * Electron Notification + real ticktick-cli binary are used.
 */
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as electron from 'electron'

import {
  ConnectionRegistry,
  CoreClient,
  DrainClient,
  ElectronSafeStorageCredentialAdapter,
  EnrollmentClient,
  LocalStore,
  type CredentialAdapter,
} from '@memogarden/appkit'
import {
  applyMemoryLevers,
  bootElectronShell,
  closeAndDestroyWindow,
  registerAppScheme,
  validateElectronMajor,
  type ElectronRuntime,
  type ElectronWindowInstance,
} from '@memogarden/electron-shell-template'
import { CachedStore } from '@tada/adapters'

import { TadaAppkitStore } from './tada-store.js'
import { TadaElectronController } from './controller.js'
import { SnapshotFactFeeder } from './fact-feeder.js'
import { CompositeFactSource, NoteLane } from './notes-lane.js'
import { readFlipState } from './flip-state.js'
import { RedrainAmendQueue } from './redrain.js'
import { CacheRefresher } from './cache-refresh.js'
import { TriggerDispatcher } from './trigger-dispatch.js'
import {
  ElectronNotificationEngine,
  type CreateNotification,
  type NotificationHandleLike,
} from './notifications.js'
import { TickTickSyncEngine } from './ticktick.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const CREDENTIAL_KEY = 'memogarden:api-key'
const DEFAULT_ZONE = 'Asia/Singapore'

function fileExists(file: string): Promise<boolean> {
  return fsp.access(file).then(
    () => true,
    () => false,
  )
}

async function boot(): Promise<void> {
  const testMode = process.env['TADA_ELECTRON_TEST_MODE'] === '1'
  const allowBasicTextForTesting =
    testMode && process.env['TADA_ELECTRON_ALLOW_BASIC_TEXT_KEYRING'] === '1'

  const home = process.env['HOME'] ?? ''
  const storeDir =
    process.env['TADA_ELECTRON_STORE_DIR'] ?? path.join(home, '.local', 'share', 'memogarden', 'tada')
  const instancesPath =
    process.env['MEMOGARDEN_INSTANCES_PATH'] ?? path.join(home, '.config', 'memogarden', 'instances.json')
  const vaultPath =
    process.env['TADA_ELECTRON_VAULT_PATH'] ?? path.join(storeDir, 'app_local', 'credentials.vault.json')
  const drainRaw = Number(process.env['TADA_ELECTRON_DRAIN_INTERVAL_MS'] ?? '60000')
  const drainIntervalMs = Number.isFinite(drainRaw) && drainRaw >= 0 ? drainRaw : 60_000

  // 1. §4.1 electron_major gate — synchronously BEFORE the single-instance
  //    lock, memory levers, scheme registration, store open, or safeStorage:
  //    a major mismatch exits code 2 immediately with zero side effects.
  const manifestPath = path.join(REPO_ROOT, 'memogarden.app.yaml')
  const majorRange = process.env['TADA_ELECTRON_MAJOR_RANGE']
  let earlyRange = majorRange
  if (!earlyRange && fs.existsSync(manifestPath)) {
    const raw = fs.readFileSync(manifestPath, 'utf8')
    const m = raw.match(/^\s*electron_major:\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/m)
    if (m?.[1]) earlyRange = m[1].trim()
  }
  if (typeof earlyRange === 'string' && earlyRange.trim() !== '') {
    const verdict = validateElectronMajor(process.versions['electron'], earlyRange)
    if (!verdict.ok) {
      process.stderr.write(`[tada-electron] refusing to start: ${verdict.message}\n`)
      process.exit(2)
      return
    }
  }

  // 2. userData isolation + single-instance lock + Appendix-A memory levers +
  //    app:// privileged scheme — ALL synchronously BEFORE any `await`, so
  //    Electron's `ready` event cannot fire before disableHardwareAcceleration()
  //    or registerSchemesAsPrivileged().
  if (typeof electron.app.setPath === 'function') {
    const userDataDir = path.join(storeDir, 'app_local', 'electron-userdata')
    fs.mkdirSync(userDataDir, { recursive: true })
    electron.app.setPath('userData', userDataDir)
  }

  if (electron.app.requestSingleInstanceLock && !electron.app.requestSingleInstanceLock()) {
    electron.app.quit()
    return
  }

  applyMemoryLevers(electron.app)
  registerAppScheme(electron.protocol, 'app')

  // Platform layers (§6–§8, §10.3).
  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: storeDir })
  const registry = new ConnectionRegistry({ configPath: instancesPath })
  const credentials: CredentialAdapter = new ElectronSafeStorageCredentialAdapter({
    safeStorage: electron.safeStorage,
    vaultPath,
    allowBasicTextForTesting,
  })
  const enrollment = new EnrollmentClient()

  const coreClient = new CoreClient({
    instanceUrl: async () => (await registry.resolveInstance('tada'))?.instance_url ?? '',
    getApiKey: async () => (await credentials.getSecret(CREDENTIAL_KEY)) ?? '',
  })

  // Enrollment observation: the §7.2 drained-edit lane consults this flag
  // synchronously; claims/unclaims update it through the credential lane.
  // Starts FALSE and is refreshed lazily AFTER app.whenReady() (see the
  // boot-order note above) — never touch safeStorage before ready.
  const enrolled = { value: false }
  const observingCredentials: CredentialAdapter = {
    getSecret: (key) => credentials.getSecret(key),
    setSecret: async (key, value) => {
      await credentials.setSecret(key, value)
      if (key === CREDENTIAL_KEY) enrolled.value = true
    },
    deleteSecret: async (key) => {
      await credentials.deleteSecret(key)
      if (key === CREDENTIAL_KEY) enrolled.value = false
    },
    backendName: () => credentials.backendName(),
  }
  const getCoreClient = (): CoreClient | null => (enrolled.value ? coreClient : null)

  // The Core-era flip state (slice 5.1c C4, §7.2): the operator-run flip
  // tooling writes app_local/flip.json after a verified full drain. Absent
  // = exactly the pre-flip behavior; present = POST-FLIP MODE — §6 demoted
  // to cache + outbox (optimistic local writes + queued redrain amends via
  // the app-key drain lane) and the cache-refresh re-pull authorized. The
  // flip is one-way: nothing here removes the file.
  const flipState = await readFlipState(localStore)
  const postFlip = flipState !== null
  const redrainQueue = new RedrainAmendQueue({ localStore, appId: 'tada' })
  // The desktop notes lane (tada#8): the note-fact cache + the live-note
  // effect queue + the webapp-decider translation. Loads its persisted
  // state at boot; drains ride the fact lane with the feeder below.
  const noteLane = new NoteLane({
    localStore,
    appId: 'tada',
    log: (message) => process.stderr.write(`[tada-electron] ${message}\n`),
  })
  await noteLane.load()
  if (postFlip) {
    const queued = await redrainQueue.load()
    process.stdout.write(
      `[tada-electron] POST-FLIP MODE (flipped_at ${flipState.flipped_at}) — §6 demoted to cache + outbox` +
        (queued > 0 ? `, ${queued} redrain amend(s) queued` : '') +
        (noteLane.pendingCount > 0 ? `, ${noteLane.pendingCount} note effect(s) queued\n` : '\n'),
    )
  }

  // The notify → Trigger dispatcher (Slice B half 2): couples trigger
  // upsert/cancel effects to item notify/start mutations via the enrolled
  // key; effects enqueue durably and flush alongside the drain path.
  const triggerDispatcher = new TriggerDispatcher({
    localStore,
    getConnection: async () => (await registry.resolveInstance('tada'))?.instance_url ?? '',
    getApiKey: async () => (await credentials.getSecret(CREDENTIAL_KEY)) ?? '',
    log: (message) => process.stderr.write(`[tada-electron] ${message}\n`),
  })

  // Stores.
  const tadaStore = new TadaAppkitStore({
    localStore,
    zone: DEFAULT_ZONE,
    getCoreClient,
    triggerDispatch: triggerDispatcher,
    noteLane,
    ...(postFlip ? { postFlip: true, redrainQueue } : {}),
  })
  const cachedStore = CachedStore.over(tadaStore)

  // Engines (gesture lambdas defer to the controller via a ref set below —
  // construction order cannot have cycles).
  let controllerRef: TadaElectronController | null = null

  const createNotification: CreateNotification | undefined =
    testMode && process.env['TADA_ELECTRON_MOCK_NOTIFICATIONS'] === '1'
      ? (opts) => {
          void localStore.appendAppLocalLine(
            'notify/mock-log.jsonl',
            JSON.stringify({ ts: new Date().toISOString(), ...opts }),
          )
          const listeners: Record<string, (...args: unknown[]) => void> = {}
          let closed = false
          const handle: NotificationHandleLike & {
            __mock: { click(): void; action(): void; isClosed(): boolean }
          } = {
            on(event, listener) {
              listeners[event] = listener as (...args: unknown[]) => void
              return undefined
            },
            close() {
              closed = true
            },
            __mock: {
              click: () => listeners['click']?.(),
              action: () => listeners['action']?.(),
              isClosed: () => closed,
            },
          }
          return handle
        }
      : (opts) =>
          new electron.Notification({
            title: opts.title,
            body: opts.body,
            ...(opts.actions ? { actions: opts.actions } : {}),
          }) as unknown as NotificationHandleLike

  const notifications = new ElectronNotificationEngine({
    store: cachedStore,
    localStore,
    zone: DEFAULT_ZONE,
    createNotification,
    onNavigate: (ref) => controllerRef?.navigateToRef(ref),
    onDoneAction: (ref) => {
      void controllerRef?.completeRef(ref)
    },
  })

  // TickTick sync engine (test hook: canned stub responses from a JSON map).
  const stubPath = process.env['TADA_ELECTRON_TICKTICK_STUB_JSON']
  const ticktickRunner =
    testMode && stubPath
      ? async (args: string[]): Promise<string> => {
          const stub = JSON.parse(await fsp.readFile(stubPath, 'utf8')) as Record<string, string>
          const value = stub[args.join(' ')]
          if (value === undefined) {
            throw new Error(`TADA_ELECTRON_TICKTICK_STUB_JSON has no entry for: ${args.join(' ')}`)
          }
          return value
        }
      : undefined
  const ticktick = new TickTickSyncEngine({
    store: tadaStore,
    localStore,
    zone: DEFAULT_ZONE,
    runner: ticktickRunner,
    getCoreClient,
  })

  // Window ref — declared before the controller so the closeWindow lane can
  // destroy the CURRENT window on app:tada.window.close (§12.3 destroy(),
  // never hide).
  const winRef: { win: ElectronWindowInstance | null } = { win: null }

  // Snapshot fact feeder (slice 5.1b): feeds app_local/snapshots into the
  // drain as Event/Note facts through the DrainClient's fact-source hook;
  // every trigger (launch / periodic / manual) picks it up unchanged.
  // tada#8: the conversion polarity rides the note lane's cached head — a
  // NON-BLANK live head sheds the Note half and emits the retarget that
  // moves the head's edge onto the conversion's Event fact (contract §7).
  const factFeeder = new SnapshotFactFeeder({
    localStore,
    appId: 'tada',
    notesHead: (uid) => Promise.resolve(noteLane.headRowFor(uid)),
    entityRefOf: (uid) => noteLane.entityRefOf(uid),
    globalRefOf: (internal) => noteLane.globalRefOf(internal),
  })

  // Drain client (§7.2–§7.5); background/periodic outcomes ride the
  // controller's recording lane, which pushes the FULL AppkitStatus on
  // 'drain-status' (matching PlatformPanel's direct-payload consumption).
  // The fact source is the feeder (done snapshots) COMPOSITED with the note
  // lane (live-note mints/supersedes — tada#8): records merge into one
  // pending set before topological ordering; acks fan back to each source.
  const drainClient = new DrainClient({
    store: localStore,
    appId: 'tada',
    deviceLabel: 'tada-electron',
    getConnection: async () => (await registry.resolveInstance('tada'))?.instance_url ?? '',
    getApiKey: async () => (await credentials.getSecret(CREDENTIAL_KEY)) ?? '',
    registry,
    slug: 'tada',
    factSource: new CompositeFactSource([factFeeder, noteLane]),
    // DrainClientOptions.core declares the loose query shape; CoreClient's
    // target_type is the strict literal union — adapt explicitly. The
    // §7.4 reconciliation also queries FACTS (target_type "fact" +
    // metadata.* filters), so type/filters pass through too (slice 5.1b).
    core: {
      query: async (opts) =>
        coreClient.query({
          target_type: (opts.target_type as 'entity' | 'fact' | undefined) ?? 'entity',
          ...(opts.type !== undefined && opts.type !== null ? { type: opts.type } : {}),
          ...(opts.filters ? { filters: opts.filters } : {}),
          ...(opts.count !== undefined ? { count: opts.count } : {}),
          ...(opts.start_index !== undefined ? { start_index: opts.start_index } : {}),
        }),
    },
    intervalMs: drainIntervalMs > 0 ? drainIntervalMs : 60_000,
    allowAmend: true,
    onDrainComplete: (summary) => void controllerRef?.recordDrainOutcome(summary),
    onDrainError: (err) => void controllerRef?.recordDrainFailure(err),
  })

  const controller = new TadaElectronController({
    localStore,
    tadaStore,
    cachedStore,
    zone: DEFAULT_ZONE,
    registry,
    credentials: observingCredentials,
    enrollment,
    getCoreClient,
    drainClient,
    notifications,
    ticktick,
    drainIntervalMs,
    triggerDispatch: triggerDispatcher,
    closeWindow: () => {
      if (winRef.win) closeAndDestroyWindow(winRef.win)
    },
    ...(postFlip
      ? {
          redrainQueue,
          cacheRefresh: (() => {
            const refresher = new CacheRefresher({
              localStore,
              appId: 'tada',
              entityTypes: ['Task', 'Recurrence'],
              core: {
                query: async (opts) =>
                  coreClient.query({
                    target_type: (opts.target_type as 'entity' | 'fact' | undefined) ?? 'entity',
                    ...(opts.type !== undefined && opts.type !== null ? { type: opts.type } : {}),
                    ...(opts.filters ? { filters: opts.filters } : {}),
                    ...(opts.count !== undefined ? { count: opts.count } : {}),
                    ...(opts.start_index !== undefined ? { start_index: opts.start_index } : {}),
                  }),
              },
              log: (message) => process.stderr.write(`[tada-electron] ${message}\n`),
            })
            // tada#8: the note-fact pull rides the same refresh cadence
            // (launch + post-drain). A pull that changed cached rows
            // invalidates the CachedStore so the renderer's next read
            // projects the fresh head (the pull writes behind the store's
            // back, exactly like the entity refresh's refreshDrainedCache).
            const coreQuery = async (opts: {
              target_type?: string
              type?: string | null
              filters?: Record<string, unknown> | null
              count?: number
              start_index?: number
            }) =>
              coreClient.query({
                target_type: (opts.target_type as 'entity' | 'fact' | undefined) ?? 'entity',
                ...(opts.type !== undefined && opts.type !== null ? { type: opts.type } : {}),
                ...(opts.filters ? { filters: opts.filters } : {}),
                ...(opts.count !== undefined ? { count: opts.count } : {}),
                ...(opts.start_index !== undefined ? { start_index: opts.start_index } : {}),
              })
            return {
              refresh: async () => {
                const summary = await refresher.refresh()
                const pulled = await noteLane.pullNotes(coreQuery)
                if (pulled.updated) {
                  cachedStore.invalidateAll()
                  controllerRef?.emit('store-changed', {
                    rev: cachedStore.writes,
                    source: 'note-pull',
                  })
                }
                return summary
              },
            }
          })(),
        }
      : {}),
  })
  controllerRef = controller
  await controller.prepare()

  // Window ref consulted on every push; IPC handlers registered BEFORE the
  // shell creates the window so the first renderer invoke cannot race
  // (ipcMain.handle works before app.whenReady()). The handlers themselves
  // only touch safeStorage lazily, i.e. after bootElectronShell awaited
  // whenReady.
  const pushWindow = (): {
    isDestroyed(): boolean
    webContents: { send(channel: string, payload: unknown): void }
  } | null => winRef.win as unknown as ReturnType<typeof pushWindow>
  controller.registerIpc(
    // the real module's handler/event types are stricter in the template's
    // structural slice — runtime-compatible, cast to the controller's lane
    electron.ipcMain as unknown as {
      handle(channel: string, handler: (...args: unknown[]) => unknown): void
    },
    pushWindow,
  )

  // Preload: the per-app §12.3 copy. Packaging puts it next to main.js in
  // dist; direct-from-repo runs fall back to the checked-in src copy.
  const here = path.dirname(fileURLToPath(import.meta.url))
  const preloadDist = path.join(here, 'preload.cjs')
  const preloadSrc = path.join(here, '..', 'src', 'preload.cjs')
  const preloadPath = (await fileExists(preloadDist)) ? preloadDist : preloadSrc

  const webDist = path.join(REPO_ROOT, 'packages', 'web', 'dist')
  if (!(await fileExists(webDist))) {
    throw new Error(`web bundle missing at ${webDist} — build @tada/web first`)
  }

  const runtime: ElectronRuntime = {
    app: electron.app,
    BrowserWindow: electron.BrowserWindow as unknown as ElectronRuntime['BrowserWindow'],
    protocol: electron.protocol,
    Menu: electron.Menu,
    shell: electron.shell,
    ipcMain: electron.ipcMain as unknown as ElectronRuntime['ipcMain'],
    electronVersion: process.versions['electron'],
  }

  const booted = await bootElectronShell(runtime, {
    slug: 'tada',
    distDir: webDist,
    preloadPath,
    title: 'tada',
    devTools: testMode,
    ...(majorRange
      ? { electronMajorRange: majorRange }
      : (await fileExists(manifestPath))
        ? { manifestPath }
        : {}),
  })
  winRef.win = booted.window

  // 3. safeStorage is reliable only after app.whenReady() (bootElectronShell
  //    awaited it) — refresh the enrolled flag NOW, before any launch drain,
  //    and keep it current via the observing credential lane afterwards.
  enrolled.value = Boolean(await credentials.getSecret(CREDENTIAL_KEY))

  // Launch triggers: periodic drain + 20s notification sweep + drain check.
  controller.start()

  electron.app.on('will-quit', () => {
    controller.stop()
  })
  electron.app.on('window-all-closed', () => {
    // The shell quits on window-all-closed; stop timers deterministically too.
    controller.stop()
  })
}

void boot().catch((err: unknown) => {
  process.stderr.write(`[tada-electron] boot failed: ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
})
