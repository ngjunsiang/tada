/**
 * Test helpers: temp store roots, a minimal legacy-item factory, an
 * in-memory @tada/core Store, a mock platform HTTP server (/-/health,
 * /mg, /mg/drain, /auth/enrollments), and a fake notification factory.
 */

import { promises as fsp } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as http from 'node:http'

import type { Item, LocalDate, Snapshot, SnapshotEntry, Store } from '@tada/core'
import type { HealthInfo } from '@memogarden/appkit'

// ============================================================================
// Temp dirs
// ============================================================================

export async function makeTempRoot(prefix = 'tada-electron-test-'): Promise<{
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
// Legacy item factory (FileStore-written shape: defaults filled)
// ============================================================================

let uidCounter = 0

export function makeUid(): string {
  const n = ++uidCounter
  const hex = (n.toString(16) + '0'.repeat(12)).slice(0, 12)
  return `01a90000-0000-7000-8000-${hex}`
}

export function makeItem(overrides: Partial<Item> = {}): Item {
  const uid = overrides.uid ?? makeUid()
  return {
    uid,
    kind: 'task',
    title: `item ${uid.slice(-6)}`,
    timeZone: 'Asia/Singapore',
    status: 'confirmed',
    tags: [],
    refs: [],
    recoveries: [],
    reschedules: [],
    createdAt: '2026-03-01T08:00',
    updatedAt: '2026-03-01T08:00',
    ...overrides,
  }
}

/** Write a legacy store file exactly like FileStore does (2-space + newline). */
export async function writeLegacyJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

// ============================================================================
// In-memory Store (for notification / ticktick unit tests)
// ============================================================================

export function memoryStore(items: Item[] = [], templates: Item[] = [], snapshots: Snapshot[] = []): Store & {
  items: Item[]
  templates: Item[]
  snapshots: Map<LocalDate, Snapshot>
} {
  const snapMap = new Map<LocalDate, Snapshot>()
  for (const s of snapshots) snapMap.set(s.date, s)
  return {
    items,
    templates,
    snapshots: snapMap,
    async getItem(uid: string) {
      return items.find((i) => i.uid === uid) ?? null
    },
    async putItem(item: Item) {
      const i = items.findIndex((x) => x.uid === item.uid)
      if (i === -1) items.push(item)
      else items[i] = item
    },
    async listItems() {
      return [...items]
    },
    async getTemplate(uid: string) {
      return templates.find((i) => i.uid === uid) ?? null
    },
    async putTemplate(item: Item) {
      const i = templates.findIndex((x) => x.uid === item.uid)
      if (i === -1) templates.push(item)
      else templates[i] = item
    },
    async listTemplates() {
      return [...templates]
    },
    async getSnapshot(date: LocalDate) {
      return snapMap.get(date) ?? null
    },
    async appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string) {
      const snap = snapMap.get(date) ?? { date, timeZone, entries: [] }
      const have = new Set(snap.entries.map((e) => e.uid))
      snap.entries = [...snap.entries, ...entries.filter((e) => !have.has(e.uid))]
      snapMap.set(date, snap)
    },
    async listSnapshotDates() {
      return [...snapMap.keys()].sort()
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
  instanceId: string
  setHandler(handler: MockHandler): void
  close(): Promise<void>
}

export type MockHandler = (req: RecordedRequest, res: { json(status: number, body: unknown): void }) => void

const DEFAULT_HEALTH: HealthInfo = {
  status: 'ok',
  instance_id: 'inst-test-1',
  identity_mode: 'none',
  api_version: 'v0.1',
  instance_name: 'test',
}

export async function startMockServer(instanceId = 'inst-test-1'): Promise<MockServer> {
  const requests: RecordedRequest[] = []
  let current: MockHandler = (_req, res) => res.json(404, { error: 'no handler' })
  let closed = false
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
        json(status, payload) {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        },
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    instanceId,
    setHandler(handler: MockHandler) {
      current = handler
    },
    close: () => {
      // Idempotent (tests that simulate offline close the server themselves).
      if (closed) return Promise.resolve()
      closed = true
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

/** Standard §7.3 drain handler over a dict of internal uuid → global uuid. */
export function drainHandler(mappings: Record<string, string>): MockHandler {
  return (req, res) => {
    if (req.url === '/-/health') {
      res.json(200, { ...DEFAULT_HEALTH, instance_id: mappings[':instanceId'] ?? DEFAULT_HEALTH.instance_id })
      return
    }
    if (req.url === '/mg/drain' && req.method === 'POST') {
      const results = (req.body?.records ?? []).map((r: { internal_uuid: string }) => ({
        internal_uuid: r.internal_uuid,
        status: mappings[r.internal_uuid] ? 'mapped' : 'deferred',
        ...(mappings[r.internal_uuid] ? { global_uuid: mappings[r.internal_uuid] } : {}),
      }))
      res.json(200, { batch_id: req.body?.batch_id ?? 'b', results })
      return
    }
    if (req.url === '/mg' && req.method === 'POST') {
      const op = req.body?.op
      if (op === 'edit') {
        res.json(200, { ok: true, actor: 'test', timestamp: 't', result: { edited: req.body?.target } })
        return
      }
      if (op === 'get') {
        res.json(200, { ok: true, actor: 'test', timestamp: 't', result: { uuid: req.body?.target, data: {} } })
        return
      }
      if (op === 'query') {
        res.json(200, { ok: true, actor: 'test', timestamp: 't', result: { results: [] } })
        return
      }
    }
    res.json(404, { ok: false, error: { type: 'not_found', message: req.url } })
  }
}

// ============================================================================
// Fake Electron notification
// ============================================================================

export interface FakeNotification {
  opts: { title: string; body: string; tag: string; actions?: Array<{ type: string; text: string }> }
  listeners: Record<string, Array<(...args: unknown[]) => void>>
  closed: boolean
  on(event: string, listener: (...args: unknown[]) => void): void
  close(): void
  emit(event: string, ...args: unknown[]): void
}

export interface FakeNotificationFactory {
  created: FakeNotification[]
  create: (opts: { title: string; body: string; tag: string; actions?: Array<{ type: string; text: string }> }) => FakeNotification
}

export function fakeNotificationFactory(): FakeNotificationFactory {
  const created: FakeNotification[] = []
  return {
    created,
    create(opts) {
      const n: FakeNotification = {
        opts,
        listeners: {},
        closed: false,
        on(event, listener) {
          ;(n.listeners[event] ??= []).push(listener)
        },
        close() {
          n.closed = true
        },
        emit(event, ...args) {
          for (const l of n.listeners[event] ?? []) l(...args)
        },
      }
      created.push(n)
      return n
    },
  }
}
