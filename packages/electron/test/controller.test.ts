/**
 * Headless controller tests: every pinned IPC channel against a mock Core
 * server — cmd + opId replay, drained-record fail-closed, the FULL pinned
 * AppkitStatus (pending/drained counts, agentId, credentialBackend,
 * storeRoot), the uniform { ok:false, error:{ code, message, … } } envelope
 * (incl. the instance_id_mismatch identity trio), enroll start/poll/claim
 * with the flattened contract shapes + agentId restart persistence, drain +
 * remap, notifications ({ enabled } object payload, { nowIso } sweep,
 * activeTags), connection get/set/confirm ({ instanceUrl } + health-probe
 * learning + fail-closed mismatch), window pushes, and the
 * app:tada.window.close lane.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as path from 'node:path'

import {
  ConnectionRegistry,
  CoreClient,
  DrainClient,
  EnrollmentClient,
  LocalStore,
  MemoryCredentialAdapter,
} from '@memogarden/appkit'
import { CachedStore } from '@tada/adapters'

import { TadaAppkitStore } from '../src/tada-store.js'
import { TadaElectronController, type AppkitStatus } from '../src/controller.js'
import { ElectronNotificationEngine } from '../src/notifications.js'
import { TickTickSyncEngine } from '../src/ticktick.js'
import { drainHandler, makeItem, makeTempRoot, startMockServer, type MockServer } from './helpers.js'

const ZONE = 'Asia/Singapore'

type IpcHandler = (...args: unknown[]) => unknown

interface Harness {
  controller: TadaElectronController
  localStore: LocalStore
  tadaStore: TadaAppkitStore
  cachedStore: CachedStore
  credentials: MemoryCredentialAdapter
  registry: ConnectionRegistry
  enrollment: EnrollmentClient
  drainClient: DrainClient
  server: MockServer
  sent: Array<{ channel: string; payload: unknown }>
  handlers: Map<string, IpcHandler>
  notifications: ElectronNotificationEngine
  ticktick: TickTickSyncEngine
  closeCalls: number
  root: string
  cleanup(): Promise<void>
  makeController(): Promise<TadaElectronController>
}

async function makeHarness(
  opts: { enrolled?: boolean; withConnection?: boolean; closeWindow?: () => void } = {},
): Promise<Harness> {
  const tmp = await makeTempRoot()
  const server = await startMockServer()
  server.setHandler(drainHandler({}))

  const localStore = await LocalStore.open({ appSlug: 'tada', rootDir: path.join(tmp.root, 'store') })
  const registryPath = path.join(tmp.root, 'instances.json')
  const registry = new ConnectionRegistry({ configPath: registryPath })
  if (opts.withConnection !== false) {
    await registry.setOverride('tada', { instance_url: server.url, discovered_via: 'manual' })
  }

  const credentials = new MemoryCredentialAdapter()
  if (opts.enrolled) await credentials.setSecret('memogarden:api-key', 'test-key')

  const enrollment = new EnrollmentClient()
  const coreClient = new CoreClient({ instanceUrl: server.url, getApiKey: async () => 'test-key' })
  const enrolledFlag = { value: opts.enrolled === true }

  const tadaStore = new TadaAppkitStore({
    localStore,
    zone: ZONE,
    getCoreClient: () => (enrolledFlag.value ? coreClient : null),
  })
  const cachedStore = CachedStore.over(tadaStore)

  const notifications = new ElectronNotificationEngine({
    store: cachedStore,
    localStore,
    zone: ZONE,
    clock: () => new Date('2026-03-10T06:30:00+08:00'),
  })
  const ticktick = new TickTickSyncEngine({
    store: tadaStore,
    localStore,
    zone: ZONE,
    runner: async (args) => {
      if (args.join(' ') === 'project list --json') return '[]'
      if (args.join(' ') === 'task filter --status 0 --json') return '[]'
      if (args[0] === 'task' && args[1] === 'completed') return '[]'
      return '[]'
    },
    getCoreClient: () => (enrolledFlag.value ? coreClient : null),
  })
  const drainClient = new DrainClient({
    store: localStore,
    appId: 'tada',
    getConnection: async () => (await registry.resolveInstance('tada'))?.instance_url ?? '',
    getApiKey: async () => (await credentials.getSecret('memogarden:api-key')) ?? '',
    registry,
    slug: 'tada',
    core: { query: async (o) => coreClient.query({ target_type: (o.target_type as 'entity' | undefined) ?? 'entity' }) },
    intervalMs: 0,
  })

  let closeCalls = 0
  const countClose = (): void => {
    closeCalls++
  }

  const makeController = async (): Promise<TadaElectronController> => {
    const controller = new TadaElectronController({
      localStore,
      tadaStore,
      cachedStore,
      zone: ZONE,
      registry,
      credentials,
      enrollment,
      getCoreClient: () => (enrolledFlag.value ? coreClient : null),
      drainClient,
      notifications,
      ticktick,
      drainIntervalMs: 0,
      closeWindow: opts.closeWindow ?? countClose,
    })
    await controller.prepare()
    return controller
  }
  const controller = await makeController()

  const sent: Array<{ channel: string; payload: unknown }> = []
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) },
  }
  // Capture the handlers so tests can drive the EXACT IPC lane (payload
  // parsing included), like ipcMain.handle + renderer invokes would.
  const handlers = new Map<string, IpcHandler>()
  const fakeIpcMain = { handle: (c: string, h: IpcHandler) => void handlers.set(c, h), on: () => undefined }
  controller.registerIpc(fakeIpcMain, () => fakeWindow)

  return {
    controller,
    localStore,
    tadaStore,
    cachedStore,
    credentials,
    registry,
    enrollment,
    drainClient,
    server,
    sent,
    handlers,
    notifications,
    ticktick,
    get closeCalls() {
      return closeCalls
    },
    root: tmp.root,
    cleanup: async () => {
      await server.close()
      await tmp.cleanup()
    },
    makeController,
  }
}

/** Drive an allowlisted invoke lane exactly like the sandboxed preload does. */
function invoke(h: Harness, channel: string, ...args: unknown[]): unknown {
  const handler = h.handlers.get(channel)
  assert.ok(handler, `channel ${channel} must be registered`)
  return handler(undefined, ...args)
}

test('app:tada.cmd: mutating ops write + emit store-changed {rev, source}; opId replays the cached result', async () => {
  const h = await makeHarness()
  try {
    const first = await h.controller.handleCmd({ op: 'add', args: { title: 'from ipc' }, opId: 'op-1' })
    assert.ok(first.ok)
    assert.ok(!('replayed' in first) || first.replayed === false)
    const changed = h.sent.filter((s) => s.channel === 'store-changed')
    assert.equal(changed.length, 1)
    const payload = changed[0].payload as { rev?: unknown; source?: unknown }
    assert.equal(typeof payload.rev, 'number')
    assert.equal(payload.source, 'cmd')

    const replay = await h.controller.handleCmd({ op: 'add', args: { title: 'from ipc' }, opId: 'op-1' })
    assert.ok(replay.ok)
    if (replay.ok && first.ok) {
      assert.equal(replay.replayed, true, 'opId replay returns the cached result')
      assert.deepEqual((replay.result as { item: { uid: string } }).item.uid, (first.result as { item: { uid: string } }).item.uid)
    }
    assert.equal(h.sent.filter((s) => s.channel === 'store-changed').length, 1, 'replay does not double-emit')

    // read-only op under withReadOnlyRollover: no crash, no write
    const list = await h.controller.handleCmd({ op: 'list', args: {} })
    assert.ok(list.ok && (list.result.type === 'items' || list.result.type === 'today'))

    // validation errors map to {ok:false, code}
    const bad = await h.controller.handleCmd({ op: 'add', args: { title: '' } })
    assert.ok(!bad.ok && bad.code === 'validation')
    const missing = await h.controller.handleCmd(undefined)
    assert.ok(!missing.ok && missing.code === 'validation')
  } finally {
    await h.cleanup()
  }
})

test('app:tada.cmd: offline edit of a drained record fails closed with the contract code', async () => {
  const h = await makeHarness() // not enrolled
  try {
    const item = makeItem()
    await h.tadaStore.putItem(item)
    await h.localStore.recordRemap({ [item.uid]: 'core_off1' })
    const res = await h.controller.handleCmd({ op: 'edit', args: { ref: item.uid, title: 'x' } })
    assert.ok(!res.ok)
    assert.equal(res.code, 'drained_record_readonly')
    assert.equal((res as { internalUuid?: string }).internalUuid, item.uid)
    assert.equal((res as { globalUuid?: string }).globalUuid, 'core_off1')
  } finally {
    await h.cleanup()
  }
})

test('appkit:drain: returns UI summary (rejected as count) + full status; emits full AppkitStatus on drain-status', async () => {
  const h = await makeHarness({ enrolled: true })
  try {
    const serverInstanceId = 'inst-1'
    const item = makeItem()
    await h.tadaStore.putItem(item)
    h.server.setHandler((req, res) => {
      if (req.url === '/mg/drain' && req.method === 'POST') {
        res.json(200, {
          batch_id: (req.body as { batch_id: string }).batch_id,
          results: (req.body as { records: Array<{ internal_uuid: string }> }).records.map((r) => ({
            internal_uuid: r.internal_uuid,
            status: 'mapped',
            global_uuid: `core_${r.internal_uuid.slice(0, 8)}`,
          })),
        })
        return
      }
      if (req.url === '/-/health') {
        res.json(200, { status: 'ok', instance_id: serverInstanceId, identity_mode: 'none', api_version: 'v0.1', instance_name: 't' })
        return
      }
      res.json(200, { ok: true, result: { results: [] } })
    })

    h.sent.length = 0
    const res = (await invoke(h, 'appkit:drain')) as
      | { ok: true; summary: Record<string, unknown>; status: AppkitStatus }
      | { ok: false; error: { code: string } }
    assert.ok(res.ok, JSON.stringify(res))
    if (!res.ok) return

    // UI summary: every counter is a NUMBER (DrainSummary.rejected was an array)
    assert.equal(res.summary.drained, 1)
    assert.equal(typeof res.summary.rejected, 'number')
    assert.equal(res.summary.rejected, 0)
    assert.equal(typeof res.summary.batchesSent, 'number')
    assert.equal(typeof res.summary.replayedBatches, 'number')

    // Full AppkitStatus rides the response
    const status = res.status
    assert.equal(status.slug, 'tada')
    assert.equal(status.drainedCount, 1)
    assert.equal(status.pendingCount, 0)
    assert.equal(typeof status.lastDrainAt, 'string')
    assert.deepEqual(status.lastDrainSummary, res.summary)
    assert.equal(status.lastDrainError, null)
    assert.equal(status.credentialBackend, 'memory')
    assert.equal(status.storeRoot, h.localStore.rootDir)
    assert.equal(status.instanceUrl, h.server.url)
    assert.equal(status.instanceId, null)

    // …and the same full object is pushed on 'drain-status'
    const push = h.sent.filter((s) => s.channel === 'drain-status').at(-1)?.payload as AppkitStatus | undefined
    assert.ok(push, 'drain-status push emitted')
    assert.equal(push.slug, 'tada')
    assert.equal(push.drainedCount, 1)
    assert.equal(push.pendingCount, 0)
    assert.equal(push.lastDrainSummary?.drained, 1)
    assert.equal(typeof push.lastDrainAt, 'string')

    const remap = await h.localStore.getRemap()
    assert.equal(remap[item.uid], `core_${item.uid.slice(0, 8)}`)
  } finally {
    await h.cleanup()
  }
})

test('appkit:drain: instance_id mismatch fails closed with the identity trio; confirm clears it', async () => {
  const h = await makeHarness({ enrolled: true })
  try {
    // Pin the currently-advertised identity first (explicit user gesture).
    const confirmed = (await invoke(h, 'appkit:connection:confirm', undefined, 'inst-A')) as {
      ok: boolean
      connection?: { instanceId?: string | null }
    }
    assert.ok(confirmed.ok)
    assert.equal(confirmed.connection?.instanceId, 'inst-A')

    // The instance now advertises a DIFFERENT id → drain fails closed.
    h.server.setHandler((req, res) => {
      if (req.url === '/-/health') {
        res.json(200, { status: 'ok', instance_id: 'inst-B', identity_mode: 'none', api_version: 'v0.1', instance_name: 't' })
        return
      }
      res.json(404, { ok: false, error: { type: 'not_found' } })
    })

    h.sent.length = 0
    const res = (await invoke(h, 'appkit:drain')) as { ok: false; error: Record<string, unknown> }
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'instance_id_mismatch')
    assert.equal(res.error.expectedInstanceId, 'inst-A')
    assert.equal(res.error.actualInstanceId, 'inst-B')
    assert.equal(res.error.url, h.server.url)

    // The recorded error lands in the pushed status (full AppkitStatus).
    const push = h.sent.filter((s) => s.channel === 'drain-status').at(-1)?.payload as AppkitStatus | undefined
    assert.ok(push)
    assert.equal(push.slug, 'tada')
    assert.deepEqual(push.lastDrainError, { code: 'instance_id_mismatch', message: res.error.message as string })

    // Confirming the observed id (explicit gesture) re-pins and clears the error.
    const reconfirm = (await invoke(h, 'appkit:connection:confirm', undefined, 'inst-B')) as {
      ok: boolean
      connection?: { instanceId?: string | null }
    }
    assert.ok(reconfirm.ok)
    assert.equal(reconfirm.connection?.instanceId, 'inst-B')
    assert.equal((await h.controller.getStatus()).lastDrainError, null)
  } finally {
    await h.cleanup()
  }
})

test('appkit:enroll start/poll/claim: flattened contract shapes, agentId persisted, key never echoed', async () => {
  const h = await makeHarness({ withConnection: false }) // not enrolled yet, no connection
  try {
    h.server.setHandler((req, res) => {
      if (req.url === '/auth/enrollments' && req.method === 'POST') {
        res.json(201, {
          id: 'enr-1', status: 'pending', provider_name: 'tada', display_name: 'tada',
          created_at: 't', expires_at: 'exp-1', claim_token: 'claim-secret',
        })
        return
      }
      if (req.url === '/auth/enrollments/enr-1' && req.method === 'GET') {
        res.json(200, { id: 'enr-1', status: 'approved', provider_name: 'tada', display_name: 'tada', created_at: 't', expires_at: 't', decided_at: 'decided-t' })
        return
      }
      if (req.url === '/auth/enrollments/enr-1/claim' && req.method === 'POST') {
        res.json(200, { ok: true, api_key: 'mg_live_secret', key_id: 'key-1', provider_name: 'tada', capabilities: ['mg_api', 'sse', 'app_drain'], scope_grants: [], agent_id: 'agent-1' })
        return
      }
      if (req.url === '/-/health') {
        res.json(200, { status: 'ok', instance_id: 'inst-enroll', identity_mode: 'none', api_version: 'v0.1', instance_name: 't' })
        return
      }
      res.json(404, { ok: false, error: { type: 'not_found' } })
    })

    // enroll-start with a typed instanceUrl saves the connection first
    const started = (await invoke(h, 'appkit:enroll-start', { instanceUrl: h.server.url })) as
      | { ok: true; id: string; status: string; displayName: string; expiresAt: string; claimToken: string; identityMode: string }
      | { ok: false; error: { code: string; message: string } }
    assert.ok(started.ok, JSON.stringify(started))
    if (!started.ok) return
    assert.equal(started.id, 'enr-1')
    assert.equal(started.status, 'pending')
    assert.equal(started.displayName, 'tada')
    assert.equal(started.expiresAt, 'exp-1')
    assert.equal(started.claimToken, 'claim-secret')
    assert.equal(started.identityMode, 'none')
    // the typed URL was saved via the connection lane
    const conn = (await invoke(h, 'appkit:connection:get')) as { instanceUrl: string | null; instanceId: string | null }
    assert.equal(conn.instanceUrl, h.server.url)

    const polled = (await invoke(h, 'appkit:enroll-poll', 'enr-1')) as
      | { ok: true; id: string; status: string; decidedAt: string | null }
      | { ok: false; error: { code: string } }
    assert.ok(polled.ok)
    if (!polled.ok) return
    assert.equal(polled.id, 'enr-1')
    assert.equal(polled.status, 'approved')
    assert.equal(polled.decidedAt, 'decided-t')

    h.sent.length = 0
    const claimed = (await invoke(h, 'appkit:enroll-claim', 'enr-1', 'claim-secret')) as
      | { ok: true; agentId?: string; keyId: string; capabilities: string[]; scopeGrants: string[]; status: AppkitStatus }
      | { ok: false; error: { code: string } }
    assert.ok(claimed.ok, JSON.stringify(claimed))
    if (!claimed.ok) return
    assert.equal(claimed.agentId, 'agent-1')
    assert.equal(claimed.keyId, 'key-1')
    assert.deepEqual(claimed.capabilities, ['mg_api', 'sse', 'app_drain'])
    assert.deepEqual(claimed.scopeGrants, [])
    // the returned status already knows the agent
    assert.equal(claimed.status.agentId, 'agent-1')
    // a full AppkitStatus was pushed on 'drain-status'
    const push = h.sent.filter((s) => s.channel === 'drain-status').at(-1)?.payload as AppkitStatus | undefined
    assert.ok(push)
    assert.equal(push.agentId, 'agent-1')
    // key stored in the credential adapter, NOT in the response
    assert.equal(await h.credentials.getSecret('memogarden:api-key'), 'mg_live_secret')
    assert.ok(!JSON.stringify(claimed).includes('mg_live_secret'))
    // persisted claim identity (no key material)
    const persisted = await h.localStore.readAppLocalJson<{ agentId?: string; keyId?: string }>('enrollment.json')
    assert.equal(persisted?.agentId, 'agent-1')
    assert.equal(persisted?.keyId, 'key-1')
    assert.ok(!JSON.stringify(persisted).includes('mg_live_secret'))

    // RESTART: a fresh controller over the same store reads agentId back
    const controller2 = await h.makeController()
    const status2 = await controller2.getStatus()
    assert.equal(status2.agentId, 'agent-1')
  } finally {
    await h.cleanup()
  }
})

test('appkit:connection get/set/confirm: direct view, {instanceUrl} set learns ids via health, offline still saves', async () => {
  const h = await makeHarness({ withConnection: false })
  try {
    h.server.setHandler((req, res) => {
      if (req.url === '/-/health') {
        res.json(200, { status: 'ok', instance_id: 'inst-learn', identity_mode: 'accounts.memogarden.net', api_version: 'v0.1', instance_name: 't' })
        return
      }
      res.json(404, { ok: false, error: { type: 'not_found' } })
    })

    // nothing configured yet → direct null view (no {ok} wrapper)
    const got = (await invoke(h, 'appkit:connection:get')) as { instanceUrl: string | null; instanceId: string | null; identityMode: string | null }
    assert.deepEqual(got, { instanceUrl: null, instanceId: null, identityMode: null })

    // set with the pinned { instanceUrl } payload learns instance_id + identity_mode
    const set = (await invoke(h, 'appkit:connection:set', { instanceUrl: h.server.url })) as
      | { ok: true; connection: { instanceUrl: string | null; instanceId: string | null; identityMode: string | null } }
      | { ok: false; error: { code: string; message: string } }
    assert.ok(set.ok, JSON.stringify(set))
    if (!set.ok) return
    assert.equal(set.connection.instanceUrl, h.server.url)
    assert.equal(set.connection.instanceId, 'inst-learn')
    assert.equal(set.connection.identityMode, 'accounts.memogarden.net')
    // the store header is synced with the learned identity
    assert.equal(h.localStore.getHeader().instance_id, 'inst-learn')

    // explicit confirm re-pins
    const confirmed = (await invoke(h, 'appkit:connection:confirm', h.server.url, 'inst-pin-me')) as {
      ok: true
      connection: { instanceId: string | null }
    }
    assert.ok(confirmed.ok)
    assert.equal(confirmed.connection.instanceId, 'inst-pin-me')

    // offline / unreachable URL: the probe fails best-effort, the URL is still saved
    const dead = await startMockServer()
    await dead.close()
    const offlineSet = (await invoke(h, 'appkit:connection:set', { instanceUrl: dead.url })) as
      | { ok: true; connection: { instanceUrl: string | null; instanceId: string | null } }
      | { ok: false; error: unknown }
    assert.ok(offlineSet.ok, 'offline configuration must still save')
    if (offlineSet.ok) {
      assert.equal(offlineSet.connection.instanceUrl, dead.url)
      assert.equal(offlineSet.connection.instanceId, null)
    }
  } finally {
    await h.cleanup()
  }
})

test('appkit:connection:set: a DIFFERENT instance_id on the SAME url fails closed with the identity trio', async () => {
  const h = await makeHarness({ withConnection: false })
  try {
    h.server.setHandler((req, res) => {
      if (req.url === '/-/health') {
        res.json(200, { status: 'ok', instance_id: 'inst-A', identity_mode: 'none', api_version: 'v0.1', instance_name: 't' })
        return
      }
      res.json(404, { ok: false, error: { type: 'not_found' } })
    })
    const first = (await invoke(h, 'appkit:connection:set', { instanceUrl: h.server.url })) as { ok: boolean }
    assert.ok(first.ok)

    // The same URL now advertises a different id → fail closed.
    h.server.setHandler((req, res) => {
      if (req.url === '/-/health') {
        res.json(200, { status: 'ok', instance_id: 'inst-SPOOFED', identity_mode: 'none', api_version: 'v0.1', instance_name: 't' })
        return
      }
      res.json(404, { ok: false, error: { type: 'not_found' } })
    })
    const spoofed = (await invoke(h, 'appkit:connection:set', { instanceUrl: h.server.url })) as
      | { ok: true }
      | { ok: false; error: { code: string; expectedInstanceId?: string; actualInstanceId?: string; url?: string } }
    assert.equal(spoofed.ok, false)
    if (!spoofed.ok) {
      assert.equal(spoofed.error.code, 'instance_id_mismatch')
      assert.equal(spoofed.error.expectedInstanceId, 'inst-A')
      assert.equal(spoofed.error.actualInstanceId, 'inst-SPOOFED')
      assert.equal(spoofed.error.url, h.server.url)
    }

    // registry-level guard agrees (§8.1)
    await assert.rejects(() => h.registry.verifyPinnedInstance('tada'), /identity changed|spoof/)
  } finally {
    await h.cleanup()
  }
})

test('app:tada.notifications channels via the IPC lane: status / setEnabled({enabled}|boolean) / sweepNow({nowIso})', async () => {
  const h = await makeHarness()
  try {
    const status = (await invoke(h, 'app:tada.notifications.status')) as { enabled: boolean; supported: boolean }
    assert.equal(status.enabled, true)
    assert.equal(status.supported, false, 'no createNotification wired in this harness')

    // pinned bridge payload: { enabled: false } object
    const off = (await invoke(h, 'app:tada.notifications.setEnabled', { enabled: false })) as { ok: true; enabled: boolean }
    assert.deepEqual(off, { ok: true, enabled: false })
    assert.equal(((await invoke(h, 'app:tada.notifications.status')) as { enabled: boolean }).enabled, false)

    // legacy bare-boolean payload still accepted
    const on = (await invoke(h, 'app:tada.notifications.setEnabled', true)) as { ok: true; enabled: boolean }
    assert.deepEqual(on, { ok: true, enabled: true })

    // sweepNow with { nowIso } and with no payload
    const swept = (await invoke(h, 'app:tada.notifications.sweepNow', { nowIso: '2026-03-10T06:30:00+08:00' })) as {
      ok: true
      fired: number
      retracted: number
      activeTags: string[]
    }
    assert.deepEqual(swept, { ok: true, fired: 0, retracted: 0, activeTags: [] })
    const sweptDefault = (await invoke(h, 'app:tada.notifications.sweepNow')) as {
      ok: true
      fired: number
      retracted: number
      activeTags: string[]
    }
    assert.deepEqual(sweptDefault, { ok: true, fired: 0, retracted: 0, activeTags: [] })
  } finally {
    await h.cleanup()
  }
})

test('app:tada.syncTickTick runs the store-direct engine, emits store-changed {rev, source:ticktick}; conflict surfaces as sync_conflict', async () => {
  const h = await makeHarness()
  try {
    await h.localStore.writeAppLocalJson('import/ticktick-map.json', { open: {}, completed: {}, sync: { lastSuccess: '2026-03-09T00:00:00Z' } })
    h.sent.length = 0
    const res = await h.controller.handleSyncTickTick()
    assert.ok(res.ok)
    if (res.ok) {
      assert.equal(res.counts.added, 0)
      assert.deepEqual(res.counts.warnings, [])
    }
    const changed = h.sent.filter((s) => s.channel === 'store-changed')
    assert.ok(changed.length >= 1)
    assert.equal((changed.at(-1)?.payload as { source?: string }).source, 'ticktick')
    assert.equal(typeof (changed.at(-1)?.payload as { rev?: number }).rev, 'number')

    // Swap in a gated engine and prove a concurrent invoke surfaces the conflict
    // (only the FIRST CLI call gates; later calls serve canned empties).
    const gate: Array<() => void> = []
    let gated = true
    const canned = (args: string[]): string => {
      const key = args.join(' ')
      if (key === 'project list --json') {
        return JSON.stringify([{ id: 'p1', name: 'Inbox', closed: false }])
      }
      return '[]'
    }
    const blocking = new TickTickSyncEngine({
      store: h.tadaStore,
      localStore: h.localStore,
      zone: ZONE,
      runner: async (args) => {
        if (gated) {
          gated = false
          await new Promise<void>((r) => gate.push(r))
        }
        return canned(args)
      },
    })
    ;(h.controller as unknown as { opts: { ticktick: TickTickSyncEngine } }).opts.ticktick = blocking
    const running = h.controller.handleSyncTickTick()
    const second = await h.controller.handleSyncTickTick()
    assert.ok(!second.ok)
    assert.equal(second.code, 'sync_conflict')
    // the in-flight run parks inside its first CLI call — wait for the gate
    while (gate.length === 0) await new Promise((r) => setTimeout(r, 10))
    for (const release of gate) release()
    const finished = await running
    assert.ok(finished.ok)
  } finally {
    await h.cleanup()
  }
})

test('notification gestures: onNavigate pushes navigate; Done dispatches done + store-changed', async () => {
  const h = await makeHarness()
  try {
    // controller gesture lanes (main.ts wires the engine to these)
    h.controller.navigateToRef('abc-1')
    assert.deepEqual(h.sent.filter((s) => s.channel === 'navigate').at(-1)?.payload, { ref: 'abc-1', path: '/i/abc-1' })

    const added = await h.controller.handleCmd({ op: 'add', args: { title: 'to finish' } })
    assert.ok(added.ok && added.result.type === 'item')
    const uid = (added.result as { item: { uid: string } }).item.uid
    h.sent.length = 0
    // plain-item Done (the <uid>@<start> materialize form is series-only)
    const done = await h.controller.completeRef(uid)
    assert.ok(done.ok)
    assert.ok(h.sent.some((s) => s.channel === 'store-changed'))
  } finally {
    await h.cleanup()
  }
})

test('appkit:status: full pinned AppkitStatus shape (pending/drained counts, agentId, keyring, store root)', async () => {
  const h = await makeHarness({ enrolled: true })
  try {
    await h.tadaStore.putItem(makeItem())
    const status = await h.controller.getStatus()
    // every pinned field present with the pinned type
    const keys = Object.keys(status).sort()
    assert.deepEqual(
      keys,
      [
        'agentId',
        'credentialBackend',
        'drainedCount',
        'enrolled',
        'identityMode',
        'instanceId',
        'instanceUrl',
        'lastDrainAt',
        'lastDrainError',
        'lastDrainSummary',
        'pendingCount',
        'slug',
        'storeRoot',
      ].sort(),
    )
    assert.equal(status.slug, 'tada')
    assert.equal(status.enrolled, true)
    assert.equal(status.agentId, null)
    assert.equal(status.instanceUrl, h.server.url)
    assert.equal(status.instanceId, null)
    assert.equal(status.identityMode, null)
    assert.equal(status.pendingCount, 1)
    assert.equal(status.drainedCount, 0)
    assert.equal(status.lastDrainAt, null)
    assert.equal(status.lastDrainSummary, null)
    assert.equal(status.lastDrainError, null)
    assert.equal(status.credentialBackend, 'memory')
    assert.ok(status.storeRoot.endsWith('store'))
    assert.equal(status.storeRoot, h.localStore.rootDir)
  } finally {
    await h.cleanup()
  }
})

test('app:tada.window.close invokes the wired closeWindow lane', async () => {
  const h = await makeHarness()
  try {
    assert.equal(h.closeCalls, 0)
    const res = (await invoke(h, 'app:tada.window.close')) as { ok: boolean }
    assert.deepEqual(res, { ok: true })
    assert.equal(h.closeCalls, 1)
  } finally {
    await h.cleanup()
  }
})

test('window pushes stop when the window is destroyed', async () => {
  const h = await makeHarness()
  try {
    let destroyed = false
    const fakeIpc = { handle: (c: string, f: IpcHandler) => void h.handlers.set(c, f), on: () => undefined }
    const win = { isDestroyed: () => destroyed, webContents: { send: (c: string, p: unknown) => h.sent.push({ channel: c, payload: p }) } }
    h.controller.registerIpc(fakeIpc, () => (destroyed ? null : win))
    h.controller.navigateToRef('x')
    assert.equal(h.sent.at(-1)?.channel, 'navigate')
    destroyed = true
    h.controller.navigateToRef('y')
    assert.ok(!h.sent.some((s) => s.channel === 'navigate' && (s.payload as { ref: string }).ref === 'y'), 'no push after destroy')
  } finally {
    await h.cleanup()
  }
})

test('applied-ops persists inside the store root app_local (§6.1)', async () => {
  const h = await makeHarness()
  try {
    await h.controller.handleCmd({ op: 'add', args: { title: 'persisted' }, opId: 'persist-1' })
    const fsp = await import('node:fs/promises')
    const file = await fsp.readFile(path.join(h.localStore.rootDir, 'app_local', 'applied-ops.json'), 'utf8')
    assert.ok(file.includes('persist-1'))
  } finally {
    await h.cleanup()
  }
})
