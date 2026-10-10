import { InMemoryStore } from '../src/testing.js'
import { dispatch } from '../src/commands/index.js'
import type { Command } from '../src/commands/index.js'
import type { Ctx } from '../src/ctx.js'
import type { Item } from '../src/types.js'

export const ZONE = 'Asia/Singapore'

export function makeCtx(now = '2026-10-10T21:30'): Ctx {
  return { zone: ZONE, now }
}

export async function run(store: InMemoryStore, cmd: Command, c: Ctx = makeCtx()) {
  return dispatch(store, cmd, c)
}

export async function addItem(store: InMemoryStore, title: string, args: Partial<Command & { op: 'add' }['args']> = {}): Promise<Item> {
  const r = await run(store, { op: 'add', args: { title, ...args } })
  if (r.type !== 'item') throw new Error(`expected item, got ${r.type}`)
  return r.item
}

export function expectThrows(fn: () => Promise<unknown>, needle?: string): Promise<void> {
  return fn().then(
    () => {
      throw new Error('expected command to throw')
    },
    (e: unknown) => {
      if (needle && !(e as Error).message.includes(needle)) {
        throw new Error(`error message "${(e as Error).message}" does not contain "${needle}"`)
      }
    },
  )
}
