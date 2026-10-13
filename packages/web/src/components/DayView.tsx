import { useEffect, useState } from 'react'
import { useDroppable } from '@dnd-kit/core'
import type { Item, Occurrence, SnapshotEntry } from '@tada/core'
import { useDay, useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { openDetail } from '../lib/detail.js'
import { durationMinutes, hhmm, labelDate, labelDateShort, minutesOf, nowMinutes, todayLocal } from '../lib/time.js'

const HOUR_PX = 56
const HOURS = 24

interface Slotted {
  key: string
  title: string
  start: string
  top: number
  height: number
  tags: string[]
  /** task | event | occurrence — decides checkbox rendering */
  variant: 'task' | 'event' | 'occurrence'
  done: boolean
  cancelled: boolean
  /** done ref for tasks/occurrences */
  ref?: string
  /** for occurrences: the series template's uid (detail view target) */
  templateUid?: string
}

function layout(blocks: Slotted[]): (Slotted & { col: number; cols: number })[] {
  const sorted = [...blocks].sort((a, b) => a.start.localeCompare(b.start) || a.key.localeCompare(b.key))
  const out: (Slotted & { col: number; cols: number })[] = []
  let cluster: (Slotted & { col: number })[] = []
  let clusterEnd = -1

  const flush = () => {
    const cols = Math.max(1, ...cluster.map((b) => b.col + 1))
    for (const b of cluster) out.push({ ...b, cols })
    cluster = []
    clusterEnd = -1
  }

  for (const b of sorted) {
    if (cluster.length > 0 && b.top >= clusterEnd) flush()
    // greedy column: first column whose last block ends by this start
    let col = 0
    while (cluster.some((c) => c.col === col && c.top + c.height > b.top)) col++
    cluster.push({ ...b, col })
    clusterEnd = Math.max(clusterEnd, b.top + b.height)
  }
  if (cluster.length > 0) flush()
  return out
}

function Tag({ tag }: { tag: string }) {
  return <span className="tag">#{tag}</span>
}

function Block({ b }: { b: Slotted & { col: number; cols: number } }) {
  const complete = useTadaMutation((ref: string) => api.done(ref))
  const unschedule = useTadaMutation((ref: string) => api.unschedule(ref), 'unscheduled — back in the floating frame')
  const style: React.CSSProperties = {
    top: b.top,
    height: Math.max(b.height, 20),
    left: `${(b.col / b.cols) * 100}%`,
    width: `calc(${100 / b.cols}% - 4px)`,
  }
  const cls = [
    'block',
    b.variant === 'occurrence' ? 'occ' : b.variant === 'event' ? 'event' : 'task',
    b.done ? 'is-done' : '',
    b.cancelled ? 'is-cancelled' : '',
  ].join(' ')
  return (
    <div
      className={cls}
      style={style}
      title={`${hhmm(b.start)} · ${b.title} — click for detail`}
      onClick={() => openDetail(b.variant === 'occurrence' ? (b.templateUid ?? '') : (b.ref ?? ''))}
    >
      <div className="block-top">
        {b.variant === 'event' ? (
          <span className="block-dot" aria-label="event" />
        ) : (
          <button
            className={`chk ${b.done ? 'on' : ''}`}
            aria-label={b.done ? 'done' : 'mark done'}
            onClick={(e) => {
              e.stopPropagation()
              if (!b.done && b.ref) complete.mutate(b.ref)
            }}
          >
            {b.done ? '✓' : ''}
          </button>
        )}
        <span className="block-title">{b.title}</span>
        {b.variant === 'task' && !b.done && !b.cancelled && (
          <button
            className="unsched"
            aria-label="unschedule"
            title="unschedule — back to the floating frame"
            onClick={(e) => {
              e.stopPropagation()
              if (b.ref) unschedule.mutate(b.ref)
            }}
          >
            ↩
          </button>
        )}
      </div>
      <div className="block-sub">
        {b.variant === 'occurrence' && <span className="rr">↻</span>}
        {hhmm(b.start)}
        {b.tags.length > 0 && <span className="block-tags"> {b.tags.slice(0, 2).map((t) => <Tag key={t} tag={t} />)}</span>}
      </div>
    </div>
  )
}

function HourSlot({ hour, date }: { hour: number; date: string }) {
  const { setNodeRef, isOver } = useDroppable({ id: `slot-${date}-${hour}`, data: { date, hour } })
  return (
    <div ref={setNodeRef} className={`hour-slot ${isOver ? 'drop-target' : ''}`} style={{ top: hour * HOUR_PX, height: HOUR_PX }} />
  )
}

function DoneRow({ e }: { e: SnapshotEntry }) {
  return (
    <div className="done-row clickable" onClick={() => openDetail(e.uid)} title="click for detail">
      <span className="done-time">{hhmm(e.completedAt)}</span>
      <span className="done-title">{e.title}</span>
      <span className="done-tags">{e.tags.slice(0, 3).map((t) => <Tag key={t} tag={t} />)}</span>
    </div>
  )
}

/** Per-day done list; reuses the cached useDay result the column already fetched. */
function DayDone({ date }: { date: string }) {
  const day = useDay(date)
  const done = day.data?.day.done ?? []
  return (
    <div className="done-section">
      <h3>done this day <span className="count">{done.length}</span></h3>
      {done.length === 0 && <div className="empty">{day.isLoading ? 'loading…' : 'nothing recorded'}</div>}
      {done.map((e) => (
        <DoneRow key={e.uid} e={e} />
      ))}
    </div>
  )
}

/** One day's slice of the shared 24h canvas: slots, lines, blocks. */
function DayColumn({ date, now }: { date: string; now: number }) {
  const day = useDay(date)

  if (day.isLoading || day.isError || !day.data) {
    return (
      <div className="day-col">
        {day.isLoading ? (
          <div className="loading">loading {labelDate(date)}…</div>
        ) : (
          <div className="error-line">failed to load day: {String(day.error)}</div>
        )}
      </div>
    )
  }

  const { scheduled, occurrences } = day.data.day
  const blocks: Slotted[] = []
  for (const it of scheduled) blocks.push(fromItem(it))
  for (const occ of occurrences) blocks.push(fromOccurrence(occ))
  const placed = layout(blocks)

  return (
    <div className="day-col">
      {Array.from({ length: HOURS }, (_, h) => (
        <HourSlot key={h} hour={h} date={date} />
      ))}
      {Array.from({ length: HOURS + 1 }, (_, h) => (
        <div key={`line-${h}`} className="hour-line" style={{ top: h * HOUR_PX }} />
      ))}
      {date === todayLocal() && now / 60 < HOURS && (
        <div className="now-line" style={{ top: (now / 60) * HOUR_PX }}>
          <span className="now-dot" />
        </div>
      )}
      {placed.map((b) => (
        <Block key={b.key} b={b} />
      ))}
    </div>
  )
}

export function DayView({ dates }: { dates: string[] }) {
  const [now, setNow] = useState(nowMinutes())
  useEffect(() => {
    const t = setInterval(() => setNow(nowMinutes()), 30_000)
    return () => clearInterval(t)
  }, [])

  const multi = dates.length > 1
  const today = todayLocal()

  return (
    <div className={`day-view ${multi ? 'multi' : ''}`}>
      {multi && (
        <div className="day-headers">
          {dates.map((d) => (
            <div key={d} className={`hdr ${d === today ? 'is-today' : ''}`} title={d}>
              {labelDateShort(d)}
            </div>
          ))}
        </div>
      )}

      <div className="timeline-scroll">
        <div className="timeline" style={{ height: HOURS * HOUR_PX }}>
          <div className="hour-gutter">
            {Array.from({ length: HOURS }, (_, h) => (
              <div key={h} className="hour-label" style={{ top: h * HOUR_PX }}>
                {String(h).padStart(2, '0')}:00
              </div>
            ))}
          </div>
          <div className={`timeline-cols ${multi ? 'multi' : ''}`}>
            {dates.map((d) => (
              <DayColumn key={d} date={d} now={now} />
            ))}
          </div>
        </div>
      </div>

      {multi ? (
        <div className="done-grid">
          {dates.map((d) => (
            <div key={d} className="done-col">
              <DayDone date={d} />
            </div>
          ))}
        </div>
      ) : (
        <DayDone date={dates[0]} />
      )}
    </div>
  )
}

function fromItem(it: Item): Slotted {
  const mins = minutesOf(it.start as string)
  return {
    key: `item-${it.uid}`,
    title: it.title,
    start: it.start as string,
    top: (mins / 60) * HOUR_PX,
    height: Math.max((durationMinutes(it.duration) / 60) * HOUR_PX, 20),
    tags: it.tags,
    variant: it.kind === 'event' ? 'event' : 'task',
    done: Boolean(it.completedAt),
    cancelled: it.status === 'cancelled',
    ref: it.kind === 'task' ? it.uid : undefined,
  }
}

function fromOccurrence(occ: Occurrence): Slotted {
  const mins = minutesOf(occ.start)
  return {
    key: `occ-${occ.templateUid}-${occ.start}`,
    title: occ.title,
    start: occ.start,
    top: (mins / 60) * HOUR_PX,
    height: Math.max((durationMinutes(occ.duration) / 60) * HOUR_PX, 20),
    tags: [],
    variant: 'occurrence',
    done: false,
    cancelled: false,
    ref: `${occ.templateUid}@${occ.start}`,
    templateUid: occ.templateUid,
  }
}
