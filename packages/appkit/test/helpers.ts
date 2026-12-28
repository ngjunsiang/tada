/**
 * Test helpers: temp store roots, a mock platform server implementing the
 * §7.3 drain semantics closely enough to exercise the client (mapped /
 * duplicate / deferred / rejected), `/-/health`, enrollment + /mg
 * envelopes, and a fake Electron safeStorage.
 */

import { promises as fsp } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'

import type { HealthInfo } from '../src/types.js'

// ============================================================================
// Temp dirs
// ============================================================================

/** Fresh temp root; `cleanup()` rm -rf's it (absolute literal path). */
export async function makeTempRoot(prefix = 'appkit-test-'): Promise<{
  root: string
  cleanup(): Promise<void>
}> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  return {
    root,
    cleanup: async () => {
      await fsp.rm(root, { recursive: true, force: true })
    },
  }
}

// ============================================================================
// Mock platform server
// ============================================================================

export interface RecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: any
}

export interface MockServer {
  url: string
  requests: RecordedRequest[]
  /** Swap the handler mid-test (crash simulation, fail-injection). */
  setHandler(handler: MockHandler): void
  close(): Promise<void>
}

export type MockHandler = (
  req: RecordedRequest,
  res: { json(status: number, body: unknown): void },
) => void

export async function startMockServer(
  handler: MockHandler,
): Promise<MockServer> {
  const requests: RecordedRequest[] = []
  let current = handler
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: any = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = raw
      }
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      }
      requests.push(recorded)
      current(recorded, {
        json(status, out) {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(out))
        },
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    setHandler(h) {
      current = h
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

// ============================================================================
// Drain semantics mock (mirrors api/handlers/drain.py closely enough)
// ============================================================================

export interface MockCoreState {
  /** internal uuid → global uuid minted so far */
  mappings: Map<string, string>
  counter: number
  drainPostCount: number
  /** internal uuids in server-processing order (topo-order assertions) */
  receivedOrder: string[]
  /** raw payloads as received (app_local / collision assertions) */
  receivedPayloads: Map<string, any>
  batchSizes: number[]
}

export function makeCoreState(): MockCoreState {
  return {
    mappings: new Map(),
    counter: 0,
    drainPostCount: 0,
    receivedOrder: [],
    receivedPayloads: new Map(),
    batchSizes: [],
  }
}

/**
 * Standard `POST /mg/drain` behavior: sequential in-order application,
 * in-batch overlay + persisted mapping lookups, relation resolution with
 * deferral, op create/amend/retire — a faithful-enough twin of the landed
 * handler for SDK contract tests.
 */
export function makeDrainHandler(state: MockCoreState, appId = 'tada'): MockHandler {
  return (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mg/drain') {
      res.json(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
      return
    }
    state.drainPostCount++
    const body = req.body ?? {}
    state.batchSizes.push((body.records ?? []).length)
    const results: any[] = []
    for (const rec of body.records ?? []) {
      const internal = rec.internal_uuid
      state.receivedOrder.push(internal)
      state.receivedPayloads.set(internal, rec.payload)
      const existing = state.mappings.get(internal)
      if (rec.op === 'create' && existing) {
        results.push({ internal_uuid: internal, status: 'duplicate', global_uuid: existing })
        continue
      }
      if (rec.op === 'amend' && !existing) {
        results.push({
          internal_uuid: internal,
          status: 'rejected',
          reason: 'amend for unknown internal uuid (no prior drained create)',
        })
        continue
      }
      if (rec.op === 'retire' && !existing) {
        // drain.py:1476-1484 — no live target and no superseded row to
        // converge on (the client holds back un-drained retires, so this
        // fires only for genuinely unknown ids).
        results.push({
          internal_uuid: internal,
          status: 'rejected',
          reason: 'retire for unknown internal uuid (no prior drained create)',
        })
        continue
      }
      // relation resolution: in-batch overlay == mappings map (we persist
      // immediately, like the landed handler's write txn)
      const relations: any[] = rec.payload?.relations ?? []
      let failure: { status: string; reason: string } | null = null
      for (const rel of relations) {
        const target = rel.target
        if (typeof target !== 'string') continue
        if (target.startsWith('core_')) {
          if (![...state.mappings.values()].includes(target)) {
            failure = { status: 'rejected', reason: `unknown global relation target: ${target}` }
            break
          }
        } else if (!state.mappings.has(target)) {
          failure = { status: 'deferred', reason: `relation target not yet drained: ${target}` }
          break
        }
      }
      if (failure) {
        results.push({ internal_uuid: internal, status: failure.status, reason: failure.reason })
        continue
      }
      if (rec.op === 'create') {
        state.counter++
        const global = `core_${state.counter.toString().padStart(8, '0')}`
        state.mappings.set(internal, global)
        results.push({ internal_uuid: internal, status: 'mapped', global_uuid: global })
      } else {
        results.push({ internal_uuid: internal, status: 'mapped', global_uuid: existing })
      }
    }
    res.json(200, { batch_id: body.batch_id, results })
  }
}

export function makeHealthHandler(health: Partial<HealthInfo> = {}): MockHandler {
  const full: HealthInfo = {
    status: 'ok',
    instance_id: health.instance_id ?? '00000000-0000-4000-8000-000000000001',
    identity_mode: health.identity_mode ?? 'none',
    api_version: health.api_version ?? '0.11',
    instance_name: health.instance_name ?? 'scratch',
  }
  return (req, res) => {
    if (req.url === '/-/health') {
      res.json(200, full)
      return
    }
    res.json(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
  }
}

/** Compose handlers: first match on (method, url) wins. */
export function routeHandlers(
  routes: Array<{
    method?: string
    url: string | RegExp | ((r: RecordedRequest) => boolean)
    handler: MockHandler
  }>,
  fallback?: MockHandler,
): MockHandler {
  return (req, res) => {
    for (const route of routes) {
      const urlMatch =
        typeof route.url === 'function'
          ? route.url(req)
          : route.url instanceof RegExp
            ? route.url.test(req.url)
            : req.url === route.url
      if (urlMatch && (route.method === undefined || route.method === req.method)) {
        route.handler(req, res)
        return
      }
    }
    if (fallback) {
      fallback(req, res)
      return
    }
    res.json(404, { error: { type: 'ResourceNotFound', message: 'no such route' } })
  }
}

// ============================================================================
// Fake Electron safeStorage
// ============================================================================

export function fakeSafeStorage(backend: string | null, available = true) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString(plain: string): Buffer {
      return Buffer.from(`enc(${backend}):${plain}`, 'utf8')
    },
    decryptString(encrypted: Uint8Array): string {
      const text = Buffer.from(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength).toString('utf8')
      const prefix = `enc(${backend}):`
      if (!text.startsWith(prefix)) {
        throw new Error(`cannot decrypt: not an enc(${prefix}) blob`)
      }
      return text.slice(prefix.length)
    },
  }
}
