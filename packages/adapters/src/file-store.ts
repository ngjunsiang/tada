import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Store } from '@tada/core'
import { ItemSchema, SnapshotSchema, type Item, type Snapshot, type SnapshotEntry } from '@tada/core'
import type { LocalDate } from '@tada/core'

export function defaultDataRoot(): string {
  return process.env.TADA_HOME ?? path.join(os.homedir(), '.local', 'share', 'tada')
}

/** Atomic write: temp file + rename within the same directory. */
async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await fs.writeFile(tmp, data, 'utf8')
  await fs.rename(tmp, file)
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/**
 * FileStore over the PRD §5.4 layout:
 *   <root>/items/<uid>.json · <root>/series/<uid>.json · <root>/snapshots/<date>.json
 * Plain, git-friendly JSON; never deletes.
 */
export class FileStore implements Store {
  private constructor(
    readonly root: string,
    private readonly itemsDir: string,
    private readonly seriesDir: string,
    private readonly snapshotsDir: string,
  ) {}

  static async open(root: string = defaultDataRoot()): Promise<FileStore> {
    const itemsDir = path.join(root, 'items')
    const seriesDir = path.join(root, 'series')
    const snapshotsDir = path.join(root, 'snapshots')
    await fs.mkdir(itemsDir, { recursive: true })
    await fs.mkdir(seriesDir, { recursive: true })
    await fs.mkdir(snapshotsDir, { recursive: true })
    return new FileStore(root, itemsDir, seriesDir, snapshotsDir)
  }

  // --- items ---

  async getItem(uid: string): Promise<Item | null> {
    return this.readValidated(path.join(this.itemsDir, `${uid}.json`), ItemSchema) as Promise<Item | null>
  }

  async putItem(item: Item): Promise<void> {
    await atomicWrite(path.join(this.itemsDir, `${item.uid}.json`), serialize(ItemSchema.parse(item)))
  }

  async listItems(): Promise<Item[]> {
    return this.readDirValidated(this.itemsDir, ItemSchema)
  }

  // --- series ---

  async getTemplate(uid: string): Promise<Item | null> {
    return this.readValidated(path.join(this.seriesDir, `${uid}.json`), ItemSchema) as Promise<Item | null>
  }

  async putTemplate(item: Item): Promise<void> {
    await atomicWrite(path.join(this.seriesDir, `${item.uid}.json`), serialize(ItemSchema.parse(item)))
  }

  async listTemplates(): Promise<Item[]> {
    return this.readDirValidated(this.seriesDir, ItemSchema)
  }

  // --- snapshots ---

  async getSnapshot(date: LocalDate): Promise<Snapshot | null> {
    return this.readValidated(path.join(this.snapshotsDir, `${date}.json`), SnapshotSchema) as Promise<Snapshot | null>
  }

  async appendSnapshotEntries(date: LocalDate, entries: SnapshotEntry[], timeZone: string): Promise<void> {
    const snap = (await this.getSnapshot(date)) ?? { date, timeZone, entries: [] }
    const have = new Set(snap.entries.map((e) => e.uid))
    snap.entries = [...snap.entries, ...entries.filter((e) => !have.has(e.uid))]
    await atomicWrite(path.join(this.snapshotsDir, `${date}.json`), serialize(SnapshotSchema.parse(snap)))
  }

  async listSnapshotDates(): Promise<LocalDate[]> {
    try {
      const names = await fs.readdir(this.snapshotsDir)
      return names
        .filter((n) => n.endsWith('.json'))
        .map((n) => n.slice(0, -'.json'.length))
        .sort()
    } catch {
      return []
    }
  }

  // --- helpers ---

  private async readValidated<T>(file: string, schema: { parse: (v: unknown) => T }): Promise<T | null> {
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch {
      return null
    }
    try {
      return schema.parse(JSON.parse(raw))
    } catch (e) {
      throw new Error(`invalid file ${file}: ${(e as Error).message}`)
    }
  }

  private async readDirValidated<T>(dir: string, schema: { parse: (v: unknown) => T }): Promise<T[]> {
    let names: string[]
    try {
      names = (await fs.readdir(dir)).filter((n) => n.endsWith('.json'))
    } catch {
      return []
    }
    names.sort()
    const out: T[] = []
    for (const n of names) {
      const v = await this.readValidated(path.join(dir, n), schema)
      if (v !== null) out.push(v)
    }
    return out
  }
}
