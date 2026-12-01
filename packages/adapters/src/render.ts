import type { CommandResult, Item, Occurrence, ReviewReport, SearchHit, SnapshotEntry } from '@tada/core'
import { formatDurationHuman } from '@tada/core'

const useColor = process.stdout.isTTY === true && !process.env.NO_COLOR
const c = (code: string, s: string): string => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s)
const dim = (s: string) => c('2', s)
const bold = (s: string) => c('1', s)
const green = (s: string) => c('32', s)
const red = (s: string) => c('31', s)
const yellow = (s: string) => c('33', s)

const uid8 = (uid: string): string => uid.slice(0, 8)
const hhmm = (naive: string): string => naive.slice(11)

function glyphFor(item: Item): string {
  if (item.completedAt) return green('[x]')
  if (item.status === 'cancelled') return red('✗')
  return item.kind === 'task' ? '[ ]' : yellow('·')
}

function describeWhen(item: Item): string {
  if (item.start) {
    const dur = item.duration ? ` (${formatDurationHuman(item.duration)})` : ''
    return `  ${item.start.replace('T', ' ')}${dur}`
  }
  if (item.completedAt) return `  done ${item.completedAt.replace('T', ' ')}`
  if (item.status === 'cancelled') return ''
  return `  ${dim('floating')}`
}

function describeFlags(item: Item): string {
  const f: string[] = []
  if (item.focus) f.push(green('★'))
  if (item.recurrenceRule) f.push(`↻ ${item.recurrenceRule}`)
  if (item.recurrenceOf) f.push(`↻${uid8(item.recurrenceOf)}`)
  if (item.followedFrom) f.push(`↳${uid8(item.followedFrom)}`)
  if (item.appearAfter) f.push(`⏵from ${item.appearAfter}`)
  if (item.recoveries.length > 0) f.push(`↩×${item.recoveries.length}`)
  for (const t of item.tags) f.push(dim(`#${t}`))
  return f.length ? `  ${dim(f.join(' '))}` : ''
}

export function itemLine(item: Item): string {
  const title = item.completedAt || item.status === 'cancelled' ? dim(item.title) : item.title
  return `${dim(uid8(item.uid))}  ${glyphFor(item)} ${title}${describeWhen(item)}${describeFlags(item)}`
}

function occurrenceLine(o: Occurrence): string {
  const dur = o.duration ? ` (${formatDurationHuman(o.duration)})` : ''
  return `${dim(`↻ ${uid8(o.templateUid)}`)}  ${o.title}  ${dim(`${o.start.replace('T', ' ')}${dur}`)}`
}

function entryLine(e: SnapshotEntry): string {
  const tags = e.tags.length ? `  ${dim(e.tags.map((t) => `#${t}`).join(' '))}` : ''
  if (e.outcome === 'cancelled') {
    return `${dim(uid8(e.uid))}  ${red('✗')} ${dim(e.title)}  ${dim(`cancelled ${e.at.replace('T', ' ')}`)}${tags}`
  }
  return `${dim(uid8(e.uid))}  ${green('[x]')} ${dim(e.title)}  ${dim(`done ${e.at.replace('T', ' ')}`)}${tags}`
}

function section(title: string, lines: string[]): string[] {
  if (lines.length === 0) return []
  return [bold(title), ...lines.map((l) => `  ${l}`), '']
}

function renderDayParts(day: { scheduled: Item[]; deferred?: Item[]; occurrences: Occurrence[]; done: SnapshotEntry[] }, opts: { skipDeferred?: boolean } = {}): string[] {
  const out: string[] = []
  out.push(...section(`scheduled (${day.scheduled.length})`, day.scheduled.map(itemLine)))
  if (day.occurrences.length > 0) {
    out.push(
      ...section(
        `series occurrences (${day.occurrences.length})`,
        day.occurrences.map(occurrenceLine),
      ),
    )
    out.push(dim('  (complete one with: tada done <uid>@<start>)'), '')
  }
  // deferred items surface on their date (PRD §10.33) — skipped in the `today`
  // render, where the floating-frame section above already holds them
  if (!opts.skipDeferred && day.deferred && day.deferred.length > 0) {
    out.push(...section(`deferred — surfaces this day (${day.deferred.length})`, day.deferred.map(itemLine)))
  }
  out.push(...section(`done (${day.done.length})`, day.done.map(entryLine)))
  return out
}

function renderReview(report: ReviewReport): string[] {
  const out: string[] = [bold(`review — ${report.date} (${report.zone})`), '']
  const marks: Record<string, string> = {
    done: green('✓'),
    cancelled: red('✗'),
    rescheduled: yellow('↻'),
    unreviewed: yellow('?'),
    open: '[ ]',
  }
  const lines = report.events.map((row) => {
    const start = row.item.start ? row.item.start.replace('T', ' ') : ''
    let extra = ''
    if (row.outcome === 'rescheduled') extra = dim(` → ${row.rescheduledTo?.replace('T', ' ')}`)
    if (row.outcome === 'unreviewed') {
      extra = dim(`  — happened? leave it · didn't: tada cancel ${uid8(row.item.uid)} · move: tada schedule ${uid8(row.item.uid)} <when>`)
    }
    if (row.outcome === 'open') extra = dim('  — later today, or already floated after midnight')
    return `${marks[row.outcome]} ${start}  ${row.item.title}${extra}`
  })
  out.push(...section('on this day', lines))

  out.push(
    ...section(
      'floated from this day (rollover)',
      report.floated.map(
        (f) =>
          `${itemLine(f.item)}  ${dim(`(was ${f.was.replace('T', ' ')}) — move: tada schedule ${uid8(f.item.uid)} <when>`)}`,
      ),
    ),
  )
  out.push(...section(`done this day (${report.done.length})`, report.done.map(entryLine)))
  return out
}

function renderSearchHits(hits: SearchHit[]): string[] {
  return hits.map((h) => {
    const where = h.source === 'snapshot' ? `${h.source} ${h.date}` : h.source
    // §10.57: cancelled snapshot hits carry the ✗ so a don't-do decision
    // doesn't pose as finished work in search results
    const mark = h.entry?.outcome === 'cancelled' ? `${red('✗')} ` : ''
    return `${dim(`[${where}]`)} ${dim(uid8(h.uid))}  ${mark}${h.title}`
  })
}

export function renderResult(result: CommandResult): string {
  switch (result.type) {
    case 'item': {
      const head = result.isTemplate ? bold('series template') : null
      const lines = result.item.notes ? [itemLine(result.item), '', ...result.item.notes.split('\n').map((l) => dim(`  ${l}`))] : [itemLine(result.item)]
      const chain: string[] = []
      if (result.snapshotDate !== undefined) chain.push(green(`→ snapshot ${result.snapshotDate}`))
      if (result.predecessor === null) {
        chain.push(`${dim('after:')} ${dim('(missing item)')}`)
      } else if (result.predecessor) {
        chain.push(`${dim('after:')} ${result.predecessor.title}  ${dim(uid8(result.predecessor.uid))}`)
      }
      if (result.series === null) {
        chain.push(`${dim('series:')} ${dim('(missing series)')}`)
      } else if (result.series) {
        const state = result.series.status === 'cancelled' ? dim(' (ended)') : ''
        chain.push(`${dim('series:')} ${result.series.title}${state}  ${dim(uid8(result.series.uid))}`)
      }
      for (const f of result.followons ?? []) {
        const state = f.completedAt ? dim(' (done)') : f.status === 'cancelled' ? dim(' (cancelled)') : ''
        chain.push(`${dim('↳')} ${f.title}${state}  ${dim(uid8(f.uid))}`)
      }
      for (const o of result.occurrences ?? []) {
        const day = o.start?.slice(0, 10) ?? ''
        const time = o.start?.slice(11, 16) ?? ''
        const slot = [day, time].filter(Boolean).join(' ')
        const state = o.completedAt ? dim(` ✓ ${o.completedAt.slice(11, 16)}`) : o.status === 'cancelled' ? dim(' (cancelled)') : ''
        chain.push(`${dim('↻')}${slot ? ` ${slot}` : ''}${state}  ${dim(uid8(o.uid))}`)
      }
      return (head ? [head, ''] : []).concat(lines, chain.length ? ['', ...chain] : []).join('\n')
    }
    case 'done': {
      const notes: string[] = []
      if (result.materialized) notes.push(dim('occurrence materialized from series'))
      if (result.alreadyDone) notes.push(yellow('already done'))
      notes.push(green(`→ snapshot ${result.snapshotDate}`))
      return [itemLine(result.item), ...notes.map((n) => `  ${n}`)].join('\n')
    }
    case 'items': {
      const out: string[] = []
      out.push(...section(`items (${result.items.length})`, result.items.map(itemLine)))
      if (result.templates) {
        out.push(...section(`series (${result.templates.length})`, result.templates.map(itemLine)))
      }
      return out.join('\n').trimEnd()
    }
    case 'floating':
      return [bold(`floating frame — ${result.date} (${result.items.length})`), '', ...(result.items.length ? result.items.map(itemLine) : [dim('  (empty)')])].join('\n')
    case 'day':
      return [bold(`day ${result.day.date}`), '', ...renderDayParts(result.day)].join('\n').trimEnd()
    case 'today':
      return [
        bold(`today ${result.date}`),
        '',
        ...section(`floating frame (${result.floating.length})`, result.floating.length ? result.floating.map(itemLine) : [dim('(empty)')]),
        ...renderDayParts(result.day, { skipDeferred: true }),
      ].join('\n').trimEnd()
    case 'review':
      return renderReview(result.report).join('\n').trimEnd()
    case 'search':
      return result.hits.length
        ? renderSearchHits(result.hits).join('\n')
        : dim('no matches')
    case 'chains': {
      const entries = Object.entries(result.counts)
      if (entries.length === 0) return dim('no follow-on chains')
      return [
        bold(`follow-on chains (${entries.length})`),
        ...entries.sort(([a], [b]) => a.localeCompare(b)).map(([uid, n]) => `  ${dim(uid8(uid))}  ↳×${n}`),
      ].join('\n')
    }
    case 'tags': {
      const entries = Object.entries(result.counts)
      if (entries.length === 0) return dim('no tags in use')
      return [bold(`tags (${entries.length})`), ...entries.sort(([a], [b]) => a.localeCompare(b)).map(([t, n]) => `  #${t}  ${dim(`×${n}`)}`)].join('\n')
    }
  }
}
