import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { CommandResult } from '@tada/core'

export const APPLIED_OPS_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

export interface AppliedOpEntry {
  at: number
  result: CommandResult
}

interface AppliedOpsFile {
  version: 1
  entries: Record<string, AppliedOpEntry>
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await fs.writeFile(tmp, data, 'utf8')
  await fs.rename(tmp, file)
}

/**
 * Persistent idempotency log for offline-first outbox replay (Layer 3).
 * Stored atomically in `<root>/applied-ops.json`; entries older than 30 days
 * are pruned on load and on write. Re-submitting an already-succeeded `opId`
 * returns the exact cached `CommandResult` without re-applying the mutation.
 */
export class AppliedOpsLog {
  private readonly filePath: string
  private readonly entries = new Map<string, AppliedOpEntry>()
  private readonly inFlight = new Map<string, Promise<CommandResult>>()
  private writeChain: Promise<void> = Promise.resolve()

  private constructor(filePath: string, initial: Record<string, AppliedOpEntry>, now: number) {
    this.filePath = filePath
    const cutoff = now - APPLIED_OPS_TTL_MS
    for (const [opId, entry] of Object.entries(initial)) {
      if (entry && typeof entry.at === 'number' && entry.at >= cutoff && entry.result) {
        this.entries.set(opId, entry)
      }
    }
  }

  static async open(root: string, now: number = Date.now()): Promise<AppliedOpsLog> {
    const filePath = path.join(root, 'applied-ops.json')
    let initial: Record<string, AppliedOpEntry> = {}
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<AppliedOpsFile>
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        initial = parsed.entries
      }
    } catch {
      // missing or unreadable file starts clean
    }
    return new AppliedOpsLog(filePath, initial, now)
  }

  get(opId: string, now: number = Date.now()): CommandResult | null {
    const entry = this.entries.get(opId)
    if (!entry) return null
    if (entry.at < now - APPLIED_OPS_TTL_MS) {
      this.entries.delete(opId)
      return null
    }
    return entry.result
  }

  get size(): number {
    return this.entries.size
  }

  /** Record a completion. `stamp` defaults to `now`; a stamp already older
   *  than the TTL is not persisted (it would sit dead in the file). */
  async record(opId: string, result: CommandResult, now: number = Date.now(), stamp: number = now): Promise<void> {
    this.prune(now)
    if (now - stamp <= APPLIED_OPS_TTL_MS) {
      this.entries.set(opId, { at: stamp, result })
    }
    await this.persist()
  }

  /**
   * Execute `fn` at most once for `opId`. Concurrent calls with the same `opId`
   * share one in-flight execution; subsequent calls return the cached result.
   * Failed executions are never cached so the caller can inspect/retry safely.
   */
  async run(
    opId: string,
    fn: () => Promise<CommandResult>,
    now: () => number = Date.now,
  ): Promise<{ result: CommandResult; replayed: boolean }> {
    const cached = this.get(opId, now())
    if (cached !== null) {
      return { result: cached, replayed: true }
    }
    const existing = this.inFlight.get(opId)
    if (existing) {
      return { result: await existing, replayed: true }
    }
    const work = (async () => {
      const result = await fn()
      await this.record(opId, result, now())
      return result
    })()
    this.inFlight.set(opId, work)
    try {
      const result = await work
      return { result, replayed: false }
    } finally {
      this.inFlight.delete(opId)
    }
  }

  private prune(now: number): void {
    const cutoff = now - APPLIED_OPS_TTL_MS
    for (const [opId, entry] of this.entries) {
      if (entry.at < cutoff) this.entries.delete(opId)
    }
  }

  private persist(): Promise<void> {
    const payload: AppliedOpsFile = {
      version: 1,
      entries: Object.fromEntries(this.entries.entries()),
    }
    const serialized = `${JSON.stringify(payload, null, 2)}\n`
    this.writeChain = this.writeChain
      .catch(() => {})
      .then(() => atomicWrite(this.filePath, serialized))
    return this.writeChain
  }
}
