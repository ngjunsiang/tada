import { Command, CommanderError } from 'commander'
import {
  dispatch,
  defaultZone,
  nowNaive,
  type Command as TadaCommand,
  type CommandResult,
  type Ctx,
} from '@tada/core'
import { FileStore } from './file-store.js'
import { renderResult } from './render.js'
import { DEFAULT_PORT, startServe } from './serve.js'
import { VERSION } from './version.js'

export { VERSION }

export const DEFAULT_SERVER_URL = `http://127.0.0.1:${process.env.TADA_SERVER_PORT ?? DEFAULT_PORT}`

/**
 * Single-writer rule (PRD §9.3): when a `tada serve` process is live **on the
 * same store** this CLI would touch, mutations and reads go through it.
 * Anything else — no server, different port, different TADA_HOME — falls back
 * to writing through FileStore directly. Returns null when not proxied.
 */
async function proxyIfServerRuns(cmd: TadaCommand): Promise<CommandResult | null> {
  const base = process.env.TADA_SERVER_URL ?? DEFAULT_SERVER_URL
  let root: string
  try {
    const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(300) })
    const info = (await health.json()) as { tada?: boolean; root?: string }
    if (info?.tada !== true || typeof info.root !== 'string') return null
    root = (await FileStore.open()).root
    if (info.root !== root) return null
    const res = await fetch(`${base}/cmd`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(30_000),
    })
    const body = (await res.json()) as { ok: boolean; result?: CommandResult; error?: string }
    if (body.ok !== true || body.result === undefined) throw new Error(body.error ?? `server error ${res.status}`)
    return body.result
  } catch (e) {
    // A command error surfaced by the server must propagate (exit code 1);
    // an unreachable/hung server falls back to writing locally.
    if ((e as Error).message?.startsWith('server error')) throw e
    return null
  }
}

/**
 * tada CLI (PRD §8) — a thin shell: parse argv → Command → dispatch → render.
 * Exit codes: 0 ok · 1 command error · 2 usage.
 */
export async function runCli(argv: string[]): Promise<void> {
  const program = new Command()
  program
    .name('tada')
    .description('tada — local-first todo app and journaling calendar')
    .version(VERSION)
    .option('--json', 'machine-readable output')

  const jsonOutput = (): boolean => program.opts<{ json?: boolean }>().json === true

  async function run(cmd: TadaCommand): Promise<void> {
    const viaServer = await proxyIfServerRuns(cmd)
    if (viaServer) {
      if (jsonOutput()) console.log(JSON.stringify(viaServer, null, 2))
      else {
        const text = renderResult(viaServer)
        if (text.trim() !== '') console.log(text)
      }
      return
    }
    const store = await FileStore.open()
    const zone = defaultZone()
    const ctx: Ctx = { zone, now: nowNaive(zone) }
    const result = await dispatch(store, cmd, ctx)
    if (jsonOutput()) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      const text = renderResult(result)
      if (text.trim() !== '') console.log(text)
    }
  }

  program
    .command('add')
    .description('add an item (floating unless --start)')
    .argument('<title>', 'quoted item title')
    .option('--kind <kind>', 'task or event', (v: string) => {
      if (v !== 'task' && v !== 'event') throw new CommanderError(2, 'commander.invalidKind', '--kind must be "task" or "event"')
      return v
    })
    .option('--start <when>', 'schedule: date, date+time, today/tomorrow, or HH:MM')
    .option('--duration <duration>', 'ISO-8601 ("PT1H") or shorthand ("1h30m", "90")')
    .option('--tag <tag...>', 'tags (repeatable)')
    .option('--defer <date>', 'hidden until YYYY-MM-DD')
    .option('--rrule <rule>', 'recurrence (RRULE), e.g. "FREQ=WEEKLY;BYDAY=MO" — creates a series')
    .option('--notes <notes>', 'free-text notes')
    .option('--notify', 'fire a notification when the scheduled start is reached')
    .option('--after <ref>', 'create as a follow-on of this item (uid prefix) — the chain-of-events link')
    .option('--adopt <ref>', 'with --rrule: this open item becomes the new series\' first occurrence (§10.55)')
    .action(async (title: string, opts) => {
      await run({
        op: 'add',
        args: {
          title,
          kind: opts.kind,
          start: opts.start,
          duration: opts.duration,
          tags: opts.tag,
          defer: opts.defer,
          rrule: opts.rrule,
          notes: opts.notes,
          notify: opts.notify || undefined,
          followsFrom: opts.after,
          adopt: opts.adopt,
        },
      })
    })

  program
    .command('list')
    .description('list items; default view = floating frame + today')
    .option('--floating', 'floating frame only (focus first, then newest on top)')
    .option('--day <date>', 'one day: scheduled + series occurrences + done')
    .option('--all', 'everything, newest first')
    .option('--tag <tag...>', 'filter: items must carry all given tags')
    .action(async (opts) => {
      await run({
        op: 'list',
        args: { floating: opts.floating, day: opts.day, all: opts.all, tags: opts.tag },
      })
    })

  program.command('show').description('show one item').argument('<ref>', 'uid or uid prefix').action(async (ref: string) => {
    await run({ op: 'show', args: { ref } })
  })

  program
    .command('edit')
    .description('edit an open item — or a tada-created series template: title, notes, rule, anchor, duration (§10.54)')
    .argument('<ref>', 'uid or uid prefix')
    .option('--title <title>', 'new title')
    .option('--notes <notes>', 'notes ("" clears)')
    .option('--rrule <rule>', 'recurrence rule, e.g. "FREQ=WEEKLY;BYDAY=FR" — series templates only')
    .option('--start <when>', 'series anchor / item slot: date, date+time, today/tomorrow, or HH:MM (series templates only)')
    .option('--duration <duration>', 'ISO-8601 or shorthand (series templates only)')
    .action(async (ref: string, opts) => {
      await run({
        op: 'edit',
        args: {
          ref,
          ...(opts.title !== undefined ? { title: opts.title } : {}),
          ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
          ...(opts.rrule !== undefined ? { recurrenceRule: opts.rrule } : {}),
          ...(opts.start !== undefined ? { start: opts.start } : {}),
          ...(opts.duration !== undefined ? { duration: opts.duration } : {}),
        },
      })
    })

  program
    .command('done')
    .description('complete a task (writes a snapshot entry); series: <uid>@<start>')
    .argument('<ref>', 'uid, or <uid>@<start> for a series occurrence')
    .action(async (ref: string) => {
      await run({ op: 'done', args: { ref } })
    })

  program.command('cancel').description('cancel an item — or end a series: future occurrences stop, history stays (§10.54)').argument('<ref>', 'uid or uid prefix').action(async (ref: string) => {
    await run({ op: 'cancel', args: { ref } })
  })

  program
    .command('schedule')
    .description('give an item a slot (moves it out of the frame)')
    .argument('<ref>', 'uid or uid prefix')
    .argument('<when...>', 'date, date+time ("2026-10-12 09:30"), today/tomorrow, or HH:MM')
    .option('--duration <duration>', 'ISO-8601 or shorthand')
    .action(async (ref: string, when: string[], opts) => {
      await run({ op: 'schedule', args: { ref, when: when.join(' '), duration: opts.duration } })
    })

  program.command('unschedule').description('pull a scheduled task back to the floating frame (clears its slot)').argument('<ref>', 'uid or uid prefix').action(async (ref: string) => {
    await run({ op: 'unschedule', args: { ref } })
  })

  program.command('defer').description('hide an item until a date (appear-after)').argument('<ref>', 'uid or uid prefix').argument('<date>', 'YYYY-MM-DD').action(async (ref: string, date: string) => {
    await run({ op: 'defer', args: { ref, date } })
  })

  program
    .command('focus')
    .description('toggle the focus flag on a floating item')
    .argument('<ref>', 'uid or uid prefix')
    .option('--on', 'set focus')
    .option('--off', 'clear focus')
    .action(async (ref: string, opts) => {
      await run({ op: 'focus', args: { ref, on: opts.on === true ? true : undefined, off: opts.off === true ? true : undefined } })
    })

  program
    .command('notify')
    .description('toggle the start-time notification on a scheduled item or series (§10.54)')
    .argument('<ref>', 'uid or uid prefix')
    .option('--on', 'enable the notification')
    .option('--off', 'disable the notification')
    .action(async (ref: string, opts) => {
      await run({ op: 'notify', args: { ref, on: opts.on === true ? true : undefined, off: opts.off === true ? true : undefined } })
    })

  program
    .command('tag')
    .description('add or remove a tag')
    .argument('<ref>', 'uid or uid prefix')
    .argument('<action>', 'add | remove')
    .argument('<tag>', 'tag name')
    .action(async (ref: string, action: string, tag: string) => {
      if (action !== 'add' && action !== 'remove') {
        throw new CommanderError(2, 'commander.invalidTagAction', "tag action must be 'add' or 'remove'")
      }
      await run({ op: 'tag', args: { ref, action, tag } })
    })

  program
    .command('link')
    .description('create bidirectional plain refs between items')
    .argument('<refs...>', 'two or more uid prefixes')
    .action(async (refs: string[]) => {
      await run({ op: 'link', args: { refs } })
    })

  program
    .command('followon')
    .description('attach, detach, or insert into a follow-on link (chain of events, §10.32/§10.35/§10.53)')
    .argument('<ref>', 'uid of the follow-on (successor) item')
    .option('--after <ref>', 'attach: the predecessor item this is a result of')
    .option('--detach', 'detach: remove the follow-on link')
    .option('--insert <title>', 'insert: create a floating item between this one and what it follows')
    .option('--tag <tag...>', 'insert: tags for the created item (repeatable)')
    .action(async (ref: string, opts: { after?: string; detach?: boolean; insert?: string; tag?: string[] }) => {
      if ([opts.after, opts.detach ? true : undefined, opts.insert].filter((v) => v !== undefined).length !== 1) {
        throw new CommanderError(2, 'commander.invalidFollowon', 'pass exactly one of --after <ref>, --detach, or --insert <title>')
      }
      await run({
        op: 'followon',
        args: { ref, after: opts.after, detach: opts.detach || undefined, insert: opts.insert, tags: opts.tag },
      })
    })

  program.command('review').description('reconciliation report for a day (default: today)').argument('[date]', 'YYYY-MM-DD').action(async (date?: string) => {
    await run({ op: 'review', args: { date } })
  })

  program.command('search').description('full-text over live items, series, and snapshots').argument('<query...>', 'terms (all must match)').action(async (query: string[]) => {
    await run({ op: 'search', args: { query: query.join(' ') } })
  })

  program
    .command('serve')
    .description('serve the web UI + POST /cmd bridge on 127.0.0.1 (single writer while running)')
    .option('--port <n>', 'port to listen on', String(DEFAULT_PORT))
    .action(async (opts) => {
      const port = Number(opts.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new CommanderError(2, 'commander.invalidPort', `--port must be an integer 1-65535, got "${opts.port}"`)
      }
      const srv = await startServe({ port })
      console.log(`tada ${VERSION} serving on http://127.0.0.1:${srv.port} (store: ${(await FileStore.open()).root})`)
      await new Promise<never>(() => {}) // run until SIGINT/SIGTERM
    })

  try {
    await program.parseAsync(argv, { from: 'user' })
  } catch (e) {
    if (e instanceof CommanderError) {
      const isHelp = e.code.startsWith('commander.help') || e.code === 'commander.version'
      if (!isHelp) process.stderr.write(`${e.message}\n`)
      process.exitCode = isHelp ? 0 : 2
      return
    }
    process.stderr.write(`error: ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
