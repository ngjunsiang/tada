/**
 * Shared instance registry (client-platform spec §8.1).
 *
 * One shared `~/.config/memogarden/instances.json` (override via
 * `configPath` or `MEMOGARDEN_INSTANCES_PATH` for scratch/E2E isolation):
 * a default entry plus per-app overrides; resolution = override merged
 * over default (override wins, §8.1). Writes take an `instances.json.lock`
 * file with a stale-lock timeout and go through tmp→fsync→rename at mode
 * 0600. `instance_id` pinning fails closed on mismatch until an explicit
 * user gesture confirms the new identity (possible re-point or spoof).
 */

import { promises as fsp } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

import { AppkitError, InstanceIdMismatchError } from './errors.js'
import {
  defaultFetch,
  fetchJson,
  joinUrl,
  parseHealth,
  type FetchLike,
} from './http.js'
import type {
  HealthInfo,
  InstanceEntry,
  InstanceRegistryFile,
} from './types.js'

const DEFAULT_LOCK_TIMEOUT_MS = 5000
const DEFAULT_STALE_LOCK_MS = 30_000

export interface ConnectionRegistryOptions {
  configPath?: string
  /** Acquisition timeout for the lockfile (default 5s). */
  lockTimeoutMs?: number
  /** Age at which a held lock is considered stale and stolen (default 30s — deliberately distinct from the acquisition timeout so a waiter never steals the very lock it is timing out on). */
  staleLockMs?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function atomicWriteFile(
  target: string,
  data: string,
  mode = 0o600,
): Promise<void> {
  const dir = path.dirname(target)
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`)
  const fh = await fsp.open(tmp, 'w', mode)
  try {
    await fh.write(data)
    await fh.sync()
  } finally {
    await fh.close()
  }
  await fsp.rename(tmp, target)
}

export class ConnectionRegistry {
  readonly configPath: string
  private readonly lockPath: string
  private readonly lockTimeoutMs: number
  private readonly staleLockMs: number

  constructor(opts: ConnectionRegistryOptions = {}) {
    this.configPath =
      opts.configPath ??
      process.env['MEMOGARDEN_INSTANCES_PATH'] ??
      path.join(os.homedir(), '.config', 'memogarden', 'instances.json')
    if (!path.isAbsolute(this.configPath)) {
      throw new AppkitError('configPath must be an absolute path', 'invalid_path_segment')
    }
    this.lockPath = `${this.configPath}.lock`
    this.lockTimeoutMs = opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
    this.staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS
  }

  // -- reads -----------------------------------------------------------------

  /** Read the registry file; a missing file reads as an empty registry. */
  async read(): Promise<InstanceRegistryFile> {
    let text: string
    try {
      text = await fsp.readFile(this.configPath, 'utf8')
    } catch {
      return { overrides: {} }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new AppkitError(
        `instances.json is not valid JSON: ${this.configPath}`,
        'registry_corrupt',
      )
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new AppkitError('instances.json is not a JSON object', 'registry_corrupt')
    }
    const obj = parsed as Partial<InstanceRegistryFile>
    return { default: obj.default, overrides: obj.overrides ?? {} }
  }

  /** Override merged over default (override wins, §8.1); null when neither exists. */
  async resolveInstance(slug: string): Promise<InstanceEntry | null> {
    if (!slug || typeof slug !== 'string') {
      throw new AppkitError('slug is required', 'invalid_slug')
    }
    const registry = await this.read()
    const override = registry.overrides[slug]
    if (override) {
      return { ...registry.default, ...override }
    }
    return registry.default ?? null
  }

  // -- writes ----------------------------------------------------------------

  /**
   * Lockfile-guarded atomic write: `instances.json.lock` (O_EXCL) with a
   * stale-lock timeout, then tmp→fsync→rename at mode 0600 (§8.1
   * "last-writer-wins with a lock file is acceptable at this scale").
   */
  private async write(update: (registry: InstanceRegistryFile) => InstanceRegistryFile): Promise<void> {
    await fsp.mkdir(path.dirname(this.configPath), { recursive: true })
    const deadline = Date.now() + this.lockTimeoutMs
    for (;;) {
      let locked = false
      try {
        const fh = await fsp.open(this.lockPath, 'wx', 0o600)
        try {
          await fh.write(JSON.stringify({ pid: process.pid, ts: Date.now() }))
          await fh.sync()
        } finally {
          await fh.close()
        }
        locked = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      if (locked) break
      // Contended: steal a stale lock (crashed holder), else retry.
      try {
        const stat = await fsp.stat(this.lockPath)
        if (Date.now() - stat.mtimeMs > this.staleLockMs) {
          await fsp.rm(this.lockPath, { force: true })
          continue
        }
      } catch {
        continue // lock vanished — retry immediately
      }
      if (Date.now() > deadline) {
        throw new AppkitError(
          `timed out acquiring the instances.json lock (${this.lockPath})`,
          'lock_timeout',
        )
      }
      await sleep(25)
    }
    try {
      const current = await this.read()
      await atomicWriteFile(this.configPath, JSON.stringify(update(current), null, 2))
    } finally {
      await fsp.rm(this.lockPath, { force: true })
    }
  }

  async setDefault(entry: InstanceEntry): Promise<void> {
    await this.write((registry) => ({ ...registry, default: entry }))
  }

  async setOverride(
    slug: string,
    partial: Partial<InstanceEntry> & { instance_url: string },
  ): Promise<void> {
    await this.write((registry) => ({
      ...registry,
      overrides: { ...registry.overrides, [slug]: partial },
    }))
  }

  async removeOverride(slug: string): Promise<void> {
    await this.write((registry) => {
      const overrides = { ...registry.overrides }
      delete overrides[slug]
      return { ...registry, overrides }
    })
  }

  /**
   * Explicit user gesture: pin (or re-pin) the instance identity for the
   * effective entry of `slug` — written to the override when one exists,
   * else to the default (§8.1: fail closed for drain until confirmed).
   */
  async confirmInstanceId(slug: string, newInstanceId: string): Promise<void> {
    if (!newInstanceId || typeof newInstanceId !== 'string') {
      throw new AppkitError('newInstanceId is required', 'invalid_instance_id')
    }
    await this.write((registry) => {
      const override = registry.overrides[slug]
      if (override) {
        return {
          ...registry,
          overrides: {
            ...registry.overrides,
            [slug]: {
              ...override,
              instance_id: newInstanceId,
              last_seen: new Date().toISOString(),
            },
          },
        }
      }
      if (registry.default) {
        return {
          ...registry,
          default: {
            ...registry.default,
            instance_id: newInstanceId,
            last_seen: new Date().toISOString(),
          },
        }
      }
      throw new AppkitError(
        `no registry entry exists for ${JSON.stringify(slug)} — set a default or override first`,
        'unknown_instance',
      )
    })
  }

  // -- health / pinning ------------------------------------------------------

  /**
   * Probe `GET <instanceUrl>/-/health` (§8.2) and fail closed when the
   * registry pins an `instance_id` that differs from the advertisement
   * (possible re-point or spoof, §8.1). Returns the health info on pass.
   */
  async verifyPinnedInstance(
    slug: string,
    fetchImpl: FetchLike = defaultFetch,
  ): Promise<HealthInfo> {
    const entry = await this.resolveInstance(slug)
    if (!entry) {
      throw new AppkitError(
        `no instance entry for ${JSON.stringify(slug)} in ${this.configPath}`,
        'unknown_instance',
      )
    }
    const health = await probeHealth(entry.instance_url, fetchImpl)
    const pinned = entry.instance_id
    if (pinned && health.instance_id !== pinned) {
      throw new InstanceIdMismatchError(entry.instance_url, pinned, health.instance_id)
    }
    return health
  }
}

/** `GET <url>/-/health` — validates the §8.2 advertisement shape. */
export async function probeHealth(
  instanceUrl: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<HealthInfo> {
  const body = await fetchJson(fetchImpl, joinUrl(instanceUrl, '/-/health'), {
    method: 'GET',
    headers: { accept: 'application/json' },
  })
  return parseHealth(body, joinUrl(instanceUrl, '/-/health'))
}
