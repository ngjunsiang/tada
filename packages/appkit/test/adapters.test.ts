/**
 * Adapter tests: ConnectionRegistry (§8.1 precedence, lockfile, pinned
 * instance verification + confirmation), credential adapters (§2.2/§5.2 —
 * ciphertext-only vault, basic_text fail-closed, memory round-trip,
 * secret-tool argv/stdin wiring via injectable exec), EnrollmentClient
 * + CoreClient + DiscoveryAdapter (§10.3, RFC-005, §9.2) against mock
 * node:http servers, and the electron_major launch gate (§4.1).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fsp } from 'node:fs'
import * as path from 'node:path'

import {
  AppkitError,
  CredentialBackendError,
  InstanceIdMismatchError,
  PlatformHttpError,
} from '../src/errors.js'
import { ConnectionRegistry, probeHealth } from '../src/connection.js'
import {
  ElectronSafeStorageCredentialAdapter,
  MemoryCredentialAdapter,
  SecretToolCredentialAdapter,
} from '../src/credential.js'
import { EnrollmentClient } from '../src/auth.js'
import { CoreClient } from '../src/core.js'
import { DiscoveryAdapter, normalizeInstanceUrl } from '../src/discovery.js'
import {
  parseElectronMajor,
  satisfiesMajorRange,
  validateElectronMajor,
} from '../src/electron-major.js'
import {
  fakeSafeStorage,
  makeTempRoot,
  routeHandlers,
  startMockServer,
  type MockServer,
} from './helpers.js'

// ============================================================================
// ConnectionRegistry (§8.1)
// ============================================================================

test('registry: override merged over default (override wins); env var path override', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const configPath = path.join(root, 'memogarden', 'instances.json')
    const registry = new ConnectionRegistry({ configPath })
    assert.equal(await registry.resolveInstance('tada'), null, 'empty registry resolves to null')
    await registry.setDefault({
      instance_url: 'https://memogarden.example.net',
      instance_id: 'inst-default',
      identity_mode: 'none',
    })
    await registry.setOverride('tada', { instance_url: 'http://127.0.0.1:7400' })
    const resolved = await registry.resolveInstance('tada')
    assert.equal(resolved!.instance_url, 'http://127.0.0.1:7400', 'override wins')
    assert.equal(resolved!.instance_id, 'inst-default', 'default fields carry through the merge')
    assert.equal((await registry.resolveInstance('readly'))!.instance_url, 'https://memogarden.example.net')
    await registry.removeOverride('tada')
    assert.equal((await registry.resolveInstance('tada'))!.instance_url, 'https://memogarden.example.net')
    // file mode 0600, lock file released
    const stat = await fsp.stat(configPath)
    assert.equal(stat.mode & 0o777, 0o600)
    await assert.rejects(fsp.access(`${configPath}.lock`), { code: 'ENOENT' })
    // env-var path override (scratch/E2E isolation)
    const envRegistry = new ConnectionRegistry()
    assert.notEqual(envRegistry.configPath, configPath)
  } finally {
    await cleanup()
  }
})

test('registry: lockfile serializes concurrent writers; stale locks are stolen', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const configPath = path.join(root, 'instances.json')
    const a = new ConnectionRegistry({ configPath, lockTimeoutMs: 4000 })
    const b = new ConnectionRegistry({ configPath, lockTimeoutMs: 4000 })
    await a.setDefault({ instance_url: 'http://a' })
    // concurrent writes both land (serialized by the lock)
    await Promise.all([
      a.setOverride('tada', { instance_url: 'http://tada-a' }),
      b.setOverride('readly', { instance_url: 'http://readly-b' }),
      b.setOverride('tada', { instance_url: 'http://tada-b' }),
    ])
    const final = await a.read()
    assert.ok(
      ['http://tada-a', 'http://tada-b'].includes(final.overrides['tada'].instance_url),
      'last writer wins, both writers serialized',
    )
    assert.equal(final.overrides['readly'].instance_url, 'http://readly-b')
    // stale lock (older than the steal threshold) is stolen instead of deadlocking
    const staleLock = `${configPath}.lock`
    await fsp.writeFile(staleLock, '{"pid": 1, "ts": 0}')
    const old = new Date(Date.now() - 60_000)
    await fsp.utimes(staleLock, old, old)
    const c = new ConnectionRegistry({ configPath, lockTimeoutMs: 300, staleLockMs: 1_000 })
    await c.setOverride('late', { instance_url: 'http://late' })
    assert.equal((await a.resolveInstance('late'))!.instance_url, 'http://late')
    // fresh foreign lock: acquisition times out (never steals a fresh lock)
    await fsp.writeFile(staleLock, '{"pid": 999999}')
    const d = new ConnectionRegistry({ configPath, lockTimeoutMs: 150, staleLockMs: 60_000 })
    await assert.rejects(
      d.setOverride('x', { instance_url: 'http://x' }),
      (err: AppkitError) => err.code === 'lock_timeout',
    )
    await fsp.rm(staleLock, { force: true })
  } finally {
    await cleanup()
  }
})

test('registry: verifyPinnedInstance pass, mismatch fail-closed, confirmInstanceId re-pins', async () => {
  const { root, cleanup } = await makeTempRoot()
  const server = await startMockServer(
    routeHandlers([
      {
        url: '/-/health',
        handler: (_req, res) =>
          res.json(200, {
            status: 'ok',
            instance_id: 'inst-live',
            identity_mode: 'none',
            api_version: '0.11',
            instance_name: 'scratch box',
          }),
      },
    ]),
  )
  try {
    const configPath = path.join(root, 'instances.json')
    const registry = new ConnectionRegistry({ configPath })
    await registry.setDefault({ instance_url: server.url })
    // unpinned → pass + health returned
    const health = await registry.verifyPinnedInstance('tada', globalThis.fetch)
    assert.equal(health.instance_id, 'inst-live')
    assert.equal(health.identity_mode, 'none')
    // pin + mismatch → fail closed with url/expected/actual
    await registry.setDefault({ instance_url: server.url, instance_id: 'inst-pinned' })
    await assert.rejects(
      registry.verifyPinnedInstance('tada', globalThis.fetch),
      (err: InstanceIdMismatchError) =>
        err.code === 'instance_id_mismatch' &&
        err.url === server.url &&
        err.expectedInstanceId === 'inst-pinned' &&
        err.actualInstanceId === 'inst-live',
    )
    // explicit user gesture re-pins; verification then passes
    await registry.confirmInstanceId('tada', 'inst-live')
    assert.equal((await registry.verifyPinnedInstance('tada', globalThis.fetch)).instance_id, 'inst-live')
    // override entries carry their own pin
    await registry.setOverride('tada', { instance_url: server.url, instance_id: 'inst-override' })
    await assert.rejects(registry.verifyPinnedInstance('tada', globalThis.fetch), InstanceIdMismatchError)
    await registry.confirmInstanceId('tada', 'inst-live')
    const resolved = await registry.resolveInstance('tada')
    assert.equal(resolved!.instance_id, 'inst-live', 'confirm patches the override when present')
    // any slug resolves to the default when no override exists (§8.1) — an
    // empty registry is what fails cleanly
    const empty = new ConnectionRegistry({ configPath: path.join(root, 'empty-instances.json') })
    await assert.rejects(
      empty.verifyPinnedInstance('ghost', globalThis.fetch),
      (err: AppkitError) => err.code === 'unknown_instance',
    )
    // probeHealth validates the §8.2 shape
    await assert.rejects(
      probeHealth(server.url, async () => new Response(JSON.stringify({ status: 'not-ok' }), { status: 200 })),
      PlatformHttpError,
    )
  } finally {
    await server.close()
    await cleanup()
  }
})

// ============================================================================
// Credential adapters (§2.2, §5.2)
// ============================================================================

test('ElectronSafeStorageCredentialAdapter: ciphertext-only vault, plaintext never at rest', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const vaultPath = path.join(root, 'vault.json')
    const adapter = new ElectronSafeStorageCredentialAdapter({
      safeStorage: fakeSafeStorage('kwallet'),
      vaultPath,
    })
    assert.equal(adapter.backendName(), 'electron-safe-storage:kwallet')
    const secret = 'mgk_super_secret_key_material'
    await adapter.setSecret('tada:api-key', secret)
    // round-trip
    assert.equal(await adapter.getSecret('tada:api-key'), secret)
    // the vault file contains ONLY base64 ciphertext — the plaintext secret
    // and even the encrypted string form must NOT appear
    const raw = await fsp.readFile(vaultPath, 'utf8')
    assert.ok(!raw.includes(secret), 'plaintext secret must not appear in the vault file')
    assert.ok(!raw.includes(`enc(kwallet):${secret}`))
    const vault = JSON.parse(raw)
    const blob = Buffer.from(vault.secrets['tada:api-key'], 'base64').toString('utf8')
    assert.equal(blob, `enc(kwallet):${secret}`, 'only base64 ciphertext at rest')
    // vault file mode 0600
    assert.equal((await fsp.stat(vaultPath)).mode & 0o777, 0o600)
    // delete
    await adapter.deleteSecret('tada:api-key')
    assert.equal(await adapter.getSecret('tada:api-key'), null)
    await adapter.deleteSecret('tada:api-key') // idempotent
  } finally {
    await cleanup()
  }
})

test('ElectronSafeStorageCredentialAdapter: basic_text backend fails CLOSED (set + get)', async () => {
  const { root, cleanup } = await makeTempRoot()
  try {
    const vaultPath = path.join(root, 'vault.json')
    const plaintextAdapter = new ElectronSafeStorageCredentialAdapter({
      safeStorage: fakeSafeStorage('basic_text'),
      vaultPath,
    })
    await assert.rejects(
      plaintextAdapter.setSecret('k', 'v'),
      (err: CredentialBackendError) =>
        err.code === 'credential_backend_unsafe' && err.backend === 'basic_text',
    )
    // nothing was written
    await assert.rejects(fsp.access(vaultPath), { code: 'ENOENT' })
    // encryption unavailable also fails closed
    const unavailable = new ElectronSafeStorageCredentialAdapter({
      safeStorage: fakeSafeStorage(null, false),
      vaultPath,
    })
    await assert.rejects(unavailable.setSecret('k', 'v'), CredentialBackendError)
    // the explicit TEST escape hatch works (never for production)
    const testing = new ElectronSafeStorageCredentialAdapter({
      safeStorage: fakeSafeStorage('basic_text'),
      vaultPath,
      allowBasicTextForTesting: true,
    })
    await testing.setSecret('k', 'test-value')
    assert.equal(await testing.getSecret('k'), 'test-value')
  } finally {
    await cleanup()
  }
})

test('MemoryCredentialAdapter: round-trip, delete, backend name (tests only, no disk)', () => {
  const adapter = new MemoryCredentialAdapter()
  assert.equal(adapter.backendName(), 'memory')
  return (async () => {
    assert.equal(await adapter.getSecret('x'), null)
    await adapter.setSecret('x', 'secret-1')
    assert.equal(await adapter.getSecret('x'), 'secret-1')
    await adapter.setSecret('x', 'secret-2')
    assert.equal(await adapter.getSecret('x'), 'secret-2')
    await adapter.deleteSecret('x')
    assert.equal(await adapter.getSecret('x'), null)
  })()
})

test('SecretToolCredentialAdapter: execFile-style argv wiring, secret rides stdin only', async () => {
  const calls: Array<{ args: string[]; input?: string }> = []
  const fakeExec = async (args: string[], input?: string) => {
    calls.push({ args, input })
    if (args[0] === 'lookup') return { stdout: 'stored-secret\n', exitCode: 0 }
    return { stdout: '', exitCode: 0 }
  }
  const adapter = new SecretToolCredentialAdapter({ exec: fakeExec })
  assert.equal(adapter.backendName(), 'secret-tool')
  await adapter.setSecret('tada:api-key', 'new-secret')
  await adapter.getSecret('tada:api-key')
  await adapter.deleteSecret('tada:api-key')
  assert.deepEqual(calls[0].args, ['store', '--label=memogarden', 'memogarden', 'client-app', 'tada:api-key'])
  assert.equal(calls[0].input, 'new-secret', 'secret value rides stdin, never argv')
  assert.deepEqual(calls[1].args, ['lookup', 'memogarden', 'client-app', 'tada:api-key'])
  assert.equal(calls[1].input, undefined)
  assert.deepEqual(calls[2].args, ['clear', 'memogarden', 'client-app', 'tada:api-key'])
  // lookup trims the trailing newline; empty output → null
  const missing = new SecretToolCredentialAdapter({
    exec: async () => ({ stdout: '', exitCode: 0 }),
  })
  assert.equal(await missing.getSecret('nothing'), null)
  // non-zero exit → credential_backend_error
  const failing = new SecretToolCredentialAdapter({
    exec: async () => ({ stdout: '', exitCode: 1 }),
  })
  await assert.rejects(failing.setSecret('k', 'v'), (err: AppkitError) => err.code === 'credential_backend_error')
})

// ============================================================================
// EnrollmentClient (§10.3, RFC-018 wire)
// ============================================================================

test('EnrollmentClient: identity discovery, intake, poll, single-show claim into keyring', async () => {
  const { root, cleanup } = await makeTempRoot()
  const state = { claimed: false }
  const server = await startMockServer(
    routeHandlers([
      {
        url: '/-/health',
        handler: (_req, res) =>
          res.json(200, {
            status: 'ok',
            instance_id: 'inst-1',
            identity_mode: 'none',
            api_version: '0.11',
            instance_name: 'box',
          }),
      },
      { url: '/auth/enrollments', handler: intakeHandler() },
      {
        url: '/auth/enrollments/enr-1',
        handler: (_req, res) => {
          res.json(200, {
            id: 'enr-1',
            status: 'pending',
            provider_name: 'tada',
            display_name: 'tada desktop',
            created_at: 't',
            expires_at: 'e',
          })
        },
      },
    ]),
  )
  function intakeHandler() {
    return (req: any, res: any) => {
      if (req.method === 'POST') {
        assert.equal(req.body.target_class, 'client_app')
        assert.equal(req.body.provider_name, 'tada')
        assert.equal(req.body.display_name, 'tada desktop')
        assert.equal(req.body.device_fingerprint, 'fp-123')
        assert.deepEqual(req.body.wants, {
          capabilities: ['mg_api', 'sse', 'app_drain'],
          scope_grants: [],
        })
        res.json(201, {
          id: 'enr-1',
          status: 'pending',
          provider_name: 'tada',
          display_name: 'tada desktop',
          created_at: '2026-12-14T00:00:00Z',
          expires_at: '2026-12-15T00:00:00Z',
          claim_token: 'ct-single-show',
        })
        return
      }
      res.json(404, { error: { type: 'ResourceNotFound' } })
    }
  }
  try {
    const client = new EnrollmentClient({ fetch: globalThis.fetch })
    assert.equal(await client.discoverIdentityMode(server.url), 'none')
    const intake = await client.startNativeEnrollment(server.url, {
      appSlug: 'tada',
      displayName: 'tada desktop',
      deviceFingerprint: 'fp-123',
      capabilities: ['mg_api', 'sse', 'app_drain'],
    })
    assert.equal(intake.id, 'enr-1')
    assert.equal(intake.status, 'pending')
    assert.equal(intake.claim_token, 'ct-single-show')
    const manifest = await client.pollEnrollment(server.url, 'enr-1')
    assert.equal(manifest.status, 'pending')
    // claim → api key straight into the credential adapter
    const store = new MemoryCredentialAdapter()
    server.setHandler(
      routeHandlers([
        { url: '/auth/enrollments', handler: intakeHandler() },
        {
          url: '/auth/enrollments/enr-1/claim',
          handler: (req, res) => {
            if (state.claimed) {
              res.json(409, { error: { type: 'LockConflict', message: 'already claimed' } })
              return
            }
            state.claimed = true
            assert.deepEqual(req.body, { claim_token: 'ct-single-show' })
            res.json(200, {
              api_key: 'mgk_claimed_live_key',
              key_id: 'key-9',
              provider_name: 'tada',
              capabilities: ['mg_api', 'sse', 'app_drain'],
              scope_grants: [],
              agent_id: 'core_agent1',
            })
          },
        },
      ]),
    )
    const outcome = await client.claimEnrollment(server.url, 'enr-1', 'ct-single-show', store)
    // outcome NEVER echoes api_key
    assert.equal(JSON.stringify(outcome).includes('mgk_claimed_live_key'), false)
    assert.equal((outcome as any).api_key, undefined)
    assert.equal(outcome.key_id, 'key-9')
    assert.equal(outcome.agent_id, 'core_agent1')
    assert.deepEqual(outcome.capabilities, ['mg_api', 'sse', 'app_drain'])
    // the key lives in the keyring adapter — never in plaintext config
    assert.equal(await store.getSecret('memogarden:api-key'), 'mgk_claimed_live_key')
    // double claim rejected by the server
    await assert.rejects(
      client.claimEnrollment(server.url, 'enr-1', 'ct-single-show', store),
      (err: PlatformHttpError) => err.status === 409,
    )
  } finally {
    await server.close()
    await cleanup()
  }
})

// ============================================================================
// CoreClient (POST /mg over X-API-Key)
// ============================================================================

test('CoreClient: get/query/edit unwrap the {ok,result} envelope; errors raise PlatformHttpError', async () => {
  const bodies: any[] = []
  const server = await startMockServer((req, res) => {
    bodies.push({ url: req.url, key: req.headers['x-api-key'], body: req.body })
    const op = req.body?.op
    if (req.url !== '/mg') {
      res.json(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
      return
    }
    if (op === 'get' && req.body.target === 'core_bad') {
      res.json(200, {
        ok: false,
        actor: 'agn',
        timestamp: 't',
        error: { type: 'ResourceNotFound', message: 'no such entity', details: { code: 'entity_missing' } },
      })
      return
    }
    if (op === 'get' && req.body.target === 'core_500') {
      res.json(500, { error: { type: 'InfrastructureError', message: 'db down' } })
      return
    }
    if (op === 'get') {
      res.json(200, { ok: true, actor: 'agn', timestamp: 't', result: { uuid: 'core_abc', type: 'Task', data: { title: 'live' } } })
      return
    }
    if (op === 'query') {
      res.json(200, { ok: true, actor: 'agn', timestamp: 't', result: { results: [], start_index: 20, count: 10 } })
      return
    }
    if (op === 'edit') {
      res.json(200, { ok: true, actor: 'agn', timestamp: 't', result: { uuid: 'core_abc' } })
      return
    }
    res.json(400, { error: { type: 'ValidationError', message: 'unsupported op' } })
  })
  try {
    const client = new CoreClient({
      instanceUrl: server.url,
      getApiKey: async () => 'mgk_core',
      fetch: globalThis.fetch,
    })
    const got = await client.get('core_abc')
    assert.equal((got as any).uuid, 'core_abc')
    const queried = await client.query({
      target_type: 'entity',
      type: 'Task',
      count: 10,
      start_index: 20,
      filters: { status: 'open' },
    })
    assert.deepEqual((queried as any).results, [])
    const edited = await client.edit('core_abc', { set: { title: 'edited via Core' } })
    assert.ok(edited)
    assert.deepEqual(
      bodies.slice(0, 3).map((b) => b.body.op),
      ['get', 'query', 'edit'],
    )
    assert.equal(bodies[0].key, 'mgk_core')
    assert.deepEqual(bodies[0].body, { op: 'get', target: 'core_abc' })
    assert.deepEqual(bodies[1].body, {
      op: 'query',
      target_type: 'entity',
      type: 'Task',
      filters: { status: 'open' },
      count: 10,
      start_index: 20,
    })
    assert.deepEqual(bodies[2].body, { op: 'edit', target: 'core_abc', set: { title: 'edited via Core' } })
    // ok:false envelope → PlatformHttpError with parsed envelope fields
    await assert.rejects(
      client.get('core_bad'),
      (err: PlatformHttpError) =>
        err.code === 'platform_http_error' &&
        err.status === 200 &&
        err.errorType === 'ResourceNotFound' &&
        JSON.stringify(err.details ?? null) === JSON.stringify({ code: 'entity_missing' }),
    )
    // non-2xx → PlatformHttpError with status
    await assert.rejects(
      client.get('core_500'),
      (err: PlatformHttpError) => err.status === 500 && err.errorType === 'InfrastructureError',
    )
  } finally {
    await server.close()
  }
})

// ============================================================================
// DiscoveryAdapter (§9.2)
// ============================================================================

test('DiscoveryAdapter: typed URL normalization + probing; mDNS hook; clean degradation', async () => {
  const healthHandler = (id: string, name: string) => (_req: any, res: any) =>
    res.json(200, {
      status: 'ok',
      instance_id: id,
      identity_mode: 'none',
      api_version: '0.11',
      instance_name: name,
    })
  const server = await startMockServer(
    routeHandlers([{ url: '/-/health', handler: healthHandler('inst-typed', 'typed box') }]),
  )
  const server2 = await startMockServer(
    routeHandlers([{ url: '/-/health', handler: healthHandler('inst-mdns', 'lan box') }]),
  )
  try {
    // typed URL/IP validation
    assert.equal(normalizeInstanceUrl('127.0.0.1:7400'), 'http://127.0.0.1:7400')
    assert.equal(normalizeInstanceUrl('http://box.local:7400/'), 'http://box.local:7400')
    assert.equal(normalizeInstanceUrl('  https://memogarden.example.net/apps/  '), 'https://memogarden.example.net/apps')
    assert.throws(() => normalizeInstanceUrl('ftp://box'), TypeError)
    assert.throws(() => normalizeInstanceUrl('http://user:pass@box'), TypeError)
    assert.throws(() => normalizeInstanceUrl(''), TypeError)
    assert.throws(() => normalizeInstanceUrl('http://box/\u0000'), TypeError)

    const adapter = new DiscoveryAdapter({ fetch: globalThis.fetch })
    const typed = await adapter.probeCandidate(server.url + '/')
    assert.equal(typed.instance_id, 'inst-typed')
    assert.equal(typed.source, 'typed')
    assert.equal(typed.instance_name, 'typed box')

    // no mDNS hook → typed-only, zero daemons
    const typedOnly = await adapter.discover({ typedUrl: server.url })
    assert.equal(typedOnly.length, 1)
    assert.equal(typedOnly[0].source, 'typed')

    // mDNS hook: working hits probed; duplicate / malformed / unreachable hits skipped
    const mdnsAdapter = new DiscoveryAdapter({
      fetch: globalThis.fetch,
      mdnsBrowser: {
        async *browse() {
          yield { url: server2.url, identity: 'none', instance: 'inst-mdns' }
          yield { url: server.url, instance: 'inst-typed' } // duplicate of the typed hit
          yield { url: 'http://dead.box:9', instance: 'ghost' }
          yield { url: 'not a url' }
        },
      },
    })
    const found = await mdnsAdapter.discover({ typedUrl: server.url, mdnsTimeoutMs: 2000 })
    assert.deepEqual(
      found.map((f) => f.source).sort(),
      ['mdns', 'typed'],
    )
    const mdnsHit = found.find((f) => f.source === 'mdns')!
    assert.equal(mdnsHit.url, server2.url)
    assert.equal(mdnsHit.instance_id, 'inst-mdns')
    assert.equal(mdnsHit.instance_name, 'lan box')

    // failing typed probe propagates (the user typed something wrong)
    await assert.rejects(adapter.probeCandidate('http://127.0.0.1:1'), AppkitError)
  } finally {
    await server.close()
    await server2.close()
  }
})

// ============================================================================
// electron_major launch gate (§4.1)
// ============================================================================

test('electron major gate: parse, range satisfaction, validate pass/refuse both ways', () => {
  assert.equal(parseElectronMajor('41.10.7'), 41)
  assert.equal(parseElectronMajor('v42.1.0'), 42)
  assert.equal(parseElectronMajor('garbage'), null)
  assert.equal(parseElectronMajor(''), null)

  assert.equal(satisfiesMajorRange(41, '>=41 <43'), true)
  assert.equal(satisfiesMajorRange(42, '>=41 <43'), true)
  assert.equal(satisfiesMajorRange(43, '>=41 <43'), false)
  assert.equal(satisfiesMajorRange(40, '>=41 <43'), false)
  assert.equal(satisfiesMajorRange(42, '42'), true)
  assert.equal(satisfiesMajorRange(41, '=41'), true)
  assert.equal(satisfiesMajorRange(41, '>40 <=41'), true)
  assert.equal(satisfiesMajorRange(null, '>=41'), false)
  // invalid range expressions throw — a typo'd manifest fails closed
  assert.throws(() => satisfiesMajorRange(41, '~=41'), (err: AppkitError) => err.code === 'invalid_electron_major_range')
  assert.throws(() => satisfiesMajorRange(41, ''), AppkitError)

  // the live system Electron on this host is 41.x (recorded fact)
  validateElectronMajor('41.10.7', '>=41 <43')
  assert.throws(
    () => validateElectronMajor('43.0.0', '>=41 <43'),
    (err: AppkitError) =>
      err.code === 'electron_major_mismatch' && err.message.includes('package manager'),
  )
  assert.throws(() => validateElectronMajor('garbage', '>=41'), AppkitError)
})
