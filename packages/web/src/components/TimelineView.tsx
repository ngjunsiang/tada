import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useDraggable, useDroppable } from '@dnd-kit/core'
import type { Item, Occurrence, SnapshotEntry } from '@tada/core'
import { useDay, useFloating, useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { openDetail } from '../lib/detail.js'
import { reportInfo } from '../lib/toast.js'
import { addDays, diffDays, hhmm, todayLocal } from '../lib/time.js'

/** Prototype caps — the timeline window won't extend past ±this many days. */
export const PAST_MAX = 35
export const FUTURE_MAX = 35

const INITIAL_PAST = 7
const INITIAL_FUTURE = 10

/** What a dragged card carries — App's onDragEnd turns this into schedule/unschedule. */
export interface TlDragData {
  uid: string
  title: string
  floating: boolean
  /** current hh:mm for scheduled items, so a day-drop reschedules at the same time */
  time?: string
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const WDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function weekday(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return WDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
}

/** Gutter label — relative near today, weekday + day beyond, month once we leave this month. */
export function dayLabel(date: string): string {
  const today = todayLocal()
  if (date === today) return 'Today'
  if (date === addDays(today, 1)) return 'Tomorrow'
  if (date === addDays(today, -1)) return 'Yesterday'
  const dom = Number(date.slice(8, 10))
  const sameMonth = date.slice(0, 7) === today.slice(0, 7)
  return sameMonth ? `${weekday(date)} ${dom}` : `${weekday(date)} ${dom} ${MONTHS[Number(date.slice(5, 7)) - 1]}`
}

/* --- cards --- */

function FloatingCard({ item }: { item: Item }) {
  const done = useTadaMutation((ref: string) => api.done(ref))
  const focus = useTadaMutation((ref: string) => api.focus(ref))
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `fl-${item.uid}`,
    data: { uid: item.uid, title: item.title, floating: true } satisfies TlDragData,
  })

  return (
    <div className={`tl-card floating ${isDragging ? 'dragging' : ''}`}>
      <div className="tl-card-line">
        <button className="chk" aria-label="mark done" onClick={() => done.mutate(item.uid)} />
        <span
          ref={setNodeRef}
          className={`tl-card-title grab ${item.focus ? 'focused' : ''}`}
          {...listeners}
          {...attributes}
          title="click for detail · drag onto a day to schedule"
          onClick={() => openDetail(item.uid)}
        >
          {item.title}
        </span>
        {item.notes && (
          <span className="notes-ico" title="has notes" aria-label="has notes">
            ≡
          </span>
        )}
        <button
          className={`star ${item.focus ? 'on' : ''}`}
          aria-label="toggle focus"
          onClick={(e) => {
            e.stopPropagation()
            focus.mutate(item.uid)
          }}
        >
          ★
        </button>
      </div>
      {item.tags.length > 0 && (
        <div className="tl-card-tags">
          {item.tags.slice(0, 4).map((t) => (
            <span key={t} className="tag">
              #{t}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function ScheduledCard({ item }: { item: Item }) {
  const complete = useTadaMutation((ref: string) => api.done(ref))
  const unschedule = useTadaMutation((ref: string) => api.unschedule(ref), 'unscheduled — back in the floating frame')
  const done = Boolean(item.completedAt)
  const cancelled = item.status === 'cancelled'
  const draggable = !done && !cancelled
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `sc-${item.uid}`,
    data: { uid: item.uid, title: item.title, floating: false, time: item.start ? hhmm(item.start) : undefined } satisfies TlDragData,
    disabled: !draggable,
  })

  const cls = [
    'tl-card',
    'sched',
    item.kind === 'event' ? 'event' : 'task',
    done ? 'is-done' : '',
    cancelled ? 'is-cancelled' : '',
    isDragging ? 'dragging' : '',
  ].join(' ')

  return (
    <div className={cls}>
      {item.kind === 'event' ? (
        <span className="tl-dot" aria-label="event" />
      ) : (
        <button
          className={`chk ${done ? 'on' : ''}`}
          aria-label={done ? 'done' : 'mark done'}
          onClick={(e) => {
            e.stopPropagation()
            if (!done) complete.mutate(item.uid)
          }}
        >
          {done ? '✓' : ''}
        </button>
      )}
      <span
        ref={setNodeRef}
        className={`tl-card-title ${draggable ? 'grab' : 'clickable'}`}
        {...listeners}
        {...attributes}
        title={draggable ? 'click for detail · drag to another day to reschedule' : 'click for detail'}
        onClick={() => openDetail(item.uid)}
      >
        {item.title}
      </span>
      {item.notes && (
        <span className="notes-ico" title="has notes" aria-label="has notes">
          ≡
        </span>
      )}
      {draggable && item.kind === 'task' && (
        <button
          className="unsched"
          aria-label="unschedule"
          title="unschedule — back to the floating frame"
          onClick={(e) => {
            e.stopPropagation()
            unschedule.mutate(item.uid)
          }}
        >
          ↩
        </button>
      )}
      {item.tags.slice(0, 2).map((t) => (
        <span key={t} className="tag">
          #{t}
        </span>
      ))}
    </div>
  )
}

function OccurrenceCard({ occ }: { occ: Occurrence }) {
  return (
    <div className="tl-card occ">
      {occ.kind === 'event' ? <span className="tl-dot" aria-label="event" /> : <span className="rr">↻</span>}
      <span className="tl-card-title clickable" title="click for detail" onClick={() => openDetail(occ.templateUid)}>
        {occ.title}
      </span>
    </div>
  )
}

function DoneRow({ e }: { e: SnapshotEntry }) {
  return (
    <div className="tl-card done clickable" onClick={() => openDetail(e.uid)} title="click for detail">
      <span className="chk on" aria-hidden="true">
        ✓
      </span>
      <span className="tl-card-title">{e.title}</span>
      {e.tags.slice(0, 3).map((t) => (
        <span key={t} className="tag">
          #{t}
        </span>
      ))}
    </div>
  )
}

/* --- day groups --- */

interface DayRow {
  key: string
  /** hh:mm for the gutter, undefined → "·" */
  time?: string
  node: React.ReactNode
}

function DayGroup({ date, variant }: { date: string; variant: 'past' | 'future' }) {
  const day = useDay(date)
  const [open, setOpen] = useState(true)
  const [adding, setAdding] = useState(false)
  const [addTitle, setAddTitle] = useState('')
  const [addTime, setAddTime] = useState('09:00')
  const drop = useDroppable(variant === 'future' ? { id: `day-${date}`, data: { date } } : { id: `past-${date}` })
  const add = useTadaMutation(
    (input: { title: string; start: string }) => api.add({ title: input.title, start: input.start }),
    `added to ${dayLabel(date)}`,
  )

  const submitAdd = () => {
    const t = addTitle.trim()
    if (!t) return
    add.mutate({ title: t, start: `${date}T${addTime || '09:00'}` })
    setAddTitle('')
    setAdding(false)
  }

  const data = day.data?.day
  const rows: DayRow[] = []
  if (data) {
    if (variant === 'past') {
      for (const e of data.done) rows.push({ key: e.uid, time: hhmm(e.completedAt), node: <DoneRow e={e} /> })
    } else {
      // below the frame is undone-only: done items live in the snapshot group above,
      // cancelled ones are resolved and belong to neither half
      for (const it of data.scheduled) {
        if (it.completedAt || it.status === 'cancelled') continue
        rows.push({
          key: `i-${it.uid}`,
          time: it.start ? hhmm(it.start) : undefined,
          node: <ScheduledCard item={it} />,
        })
      }
      for (const occ of data.occurrences) {
        rows.push({
          key: `o-${occ.templateUid}-${occ.start}`,
          time: hhmm(occ.start),
          node: <OccurrenceCard occ={occ} />,
        })
      }
      rows.sort((a, b) => (a.time ?? '99:99').localeCompare(b.time ?? '99:99'))
    }
  }

  return (
    <section
      className={`tl-day ${variant} ${date === todayLocal() ? 'is-today' : ''} ${drop.isOver ? 'drop-target' : ''}`}
      data-day={date}
      ref={variant === 'future' ? drop.setNodeRef : undefined}
    >
      <div className="tl-dayhead">
        <button
          className="tl-daylabel"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          title={open ? 'collapse' : 'expand'}
        >
          <span className="tl-dayname">{dayLabel(date)}</span>
          <span className="tl-daymeta">
            {open || adding ? '▾' : '▸'} {rows.length > 0 && <span className="tl-daycount">{rows.length}</span>}
          </span>
        </button>
        {variant === 'future' && !day.isLoading && !adding && (
          <button
            className="tl-dayadd"
            onClick={() => setAdding(true)}
            aria-label={`add to ${dayLabel(date)}`}
            title={`add a scheduled item on ${dayLabel(date)}`}
          >
            ＋
          </button>
        )}
      </div>
      {(open || adding) && (
        <div className="tl-items">
          {day.isLoading && (
            <div className="tl-row">
              <span className="tl-time" />
              <div className="tl-empty">…</div>
            </div>
          )}
          {day.isError && (
            <div className="tl-row">
              <span className="tl-time" />
              <div className="error-line">{String(day.error)}</div>
            </div>
          )}
          {adding && (
            <div className="tl-row">
              <span className="tl-time" />
              <form
                className="tl-addform"
                onSubmit={(e) => {
                  e.preventDefault()
                  submitAdd()
                }}
              >
                <input
                  type="time"
                  value={addTime}
                  onChange={(e) => setAddTime(e.target.value)}
                  aria-label="time"
                />
                <input
                  type="text"
                  autoFocus
                  placeholder="what and when…"
                  value={addTitle}
                  onChange={(e) => setAddTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setAdding(false)
                  }}
                  aria-label="item title"
                />
                <button className="primary" type="submit" disabled={!addTitle.trim()}>
                  add
                </button>
                <button className="mini" type="button" aria-label="cancel add" onClick={() => setAdding(false)}>
                  ×
                </button>
              </form>
            </div>
          )}
          {rows.map((r) => (
            <div className="tl-row" key={r.key}>
              <span className="tl-time">{r.time ?? '·'}</span>
              {r.node}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/* --- the view --- */

export function TimelineView({
  centerSignal,
  goDay,
}: {
  /** increment to scroll the afloat frame back to center */
  centerSignal: number
  /** request to scroll to a specific day (search "view day") */
  goDay: { date: string; nonce: number } | null
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const nowRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLElement | null>(null)
  const interactedRef = useRef(false)
  const [centered, setCentered] = useState(false)
  const [pendingScroll, setPendingScroll] = useState<string | null>(null)
  const [pastDays, setPastDays] = useState(INITIAL_PAST)
  const [futureDays, setFutureDays] = useState(INITIAL_FUTURE)
  /** where to pin the "back to now" pill: top while browsing the future, bottom in the past */
  const [nowPill, setNowPill] = useState<'top' | 'bottom' | null>(null)

  const floating = useFloating()
  const add = useTadaMutation((title: string) => api.add({ title }))
  const [newTitle, setNewTitle] = useState('')
  const frameDrop = useDroppable({ id: 'frame-zone' })

  const today = todayLocal()
  // past = days before today (done only); today renders on BOTH sides of the
  // frame — its done entries above, its remaining schedule below
  const pastDates = useMemo(
    () => Array.from({ length: pastDays }, (_, i) => addDays(today, i - pastDays)),
    [today, pastDays],
  )
  const futureDates = useMemo(
    () => Array.from({ length: futureDays }, (_, i) => addDays(today, i)),
    [today, futureDays],
  )

  const centerNow = () => nowRef.current?.scrollIntoView({ block: 'center' })

  /** pill state follows the now-line: above the viewport → 'top' (browsing future), below → 'bottom'.
   *  a proportional margin keeps it from nagging the moment the line slips off the edge */
  const updateNowPill = () => {
    const sc = scrollerRef.current
    const nowEl = nowRef.current
    if (!sc || !nowEl) {
      setNowPill(null)
      return
    }
    const sTop = sc.getBoundingClientRect().top
    const nTop = nowEl.getBoundingClientRect().top
    const margin = sc.clientHeight * 0.3
    if (nTop < sTop - margin) setNowPill('top')
    else if (nTop > sTop + sc.clientHeight + margin) setNowPill('bottom')
    else setNowPill(null)
  }

  // opening position: the now-line centered — done above, afloat at hand, future below.
  // a delayed re-anchor absorbs content that loaded after the first scroll; any user
  // wheel/touch/key cancels it.
  useLayoutEffect(() => {
    if (centered || !floating.isSuccess) return
    centerNow()
    setCentered(true)
    updateNowPill()
    const t = setTimeout(() => {
      if (!interactedRef.current) centerNow()
      updateNowPill()
    }, 450)
    return () => clearTimeout(t)
  }, [centered, floating.isSuccess])

  useEffect(() => {
    const mark = () => {
      interactedRef.current = true
    }
    const sc = scrollerRef.current
    sc?.addEventListener('wheel', mark, { passive: true })
    sc?.addEventListener('touchstart', mark, { passive: true })
    window.addEventListener('keydown', mark)
    return () => {
      sc?.removeEventListener('wheel', mark)
      sc?.removeEventListener('touchstart', mark)
      window.removeEventListener('keydown', mark)
    }
  }, [])

  useEffect(() => {
    if (centerSignal > 0) centerNow()
  }, [centerSignal])

  // layout shifts from window changes move the now-line without a scroll event
  useEffect(() => {
    updateNowPill()
  }, [pastDays, futureDays])

  // search "view day": widen the window if needed, then scroll to the group once rendered
  useEffect(() => {
    if (!goDay) return
    const back = diffDays(today, goDay.date)
    if (back > 0) {
      if (back > PAST_MAX) {
        reportInfo(`this prototype shows ${PAST_MAX} days back`)
        return
      }
      setPastDays((p) => Math.max(p, back + 1))
    } else {
      if (-back > FUTURE_MAX) {
        reportInfo(`this prototype shows ${FUTURE_MAX} days ahead`)
        return
      }
      setFutureDays((f) => Math.max(f, -back + 1))
    }
    setPendingScroll(goDay.date)
  }, [goDay, today])

  useEffect(() => {
    if (!pendingScroll) return
    const el = scrollerRef.current?.querySelector(`[data-day="${pendingScroll}"]`)
    if (el) {
      el.scrollIntoView({ block: 'start' })
      setPendingScroll(null)
    }
  })

  const items = floating.data?.items ?? []

  return (
    <>
      <div className="tl-scroll" ref={scrollerRef} onScroll={updateNowPill}>
        <div className="tl-col">
        {pastDays < PAST_MAX && (
          <button className="tl-more" onClick={() => setPastDays((p) => Math.min(p + 7, PAST_MAX))}>
            ↑ older
          </button>
        )}

        {pastDates.map((d) => (
          <DayGroup key={`past-${d}`} date={d} variant="past" />
        ))}
        <DayGroup key="past-today" date={today} variant="past" />

        <div className="tl-now" aria-hidden="true" ref={nowRef}>
          <span className="tl-now-label">now</span>
        </div>

        <section
          className={`tl-frame ${frameDrop.isOver ? 'drop-in' : ''}`}
          ref={(n) => {
            frameRef.current = n
            frameDrop.setNodeRef(n)
          }}
        >
          <div className="tl-frame-head">
            <span className="tl-frame-name">afloat</span>
            <span className="count">{items.length}</span>
            {frameDrop.isOver && <span className="tl-frame-hint">drop to pull back afloat ↩</span>}
          </div>
          <form
            className="add-form"
            onSubmit={(e) => {
              e.preventDefault()
              const t = newTitle.trim()
              if (!t) return
              add.mutate(t)
              setNewTitle('')
            }}
          >
            <input
              type="text"
              placeholder="add a floating task…"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
            <button className="primary" type="submit" disabled={!newTitle.trim()}>
              add
            </button>
          </form>
          <div className="tl-frame-list">
            {floating.isLoading && <div className="loading">loading…</div>}
            {floating.isError && <div className="error-line">{String(floating.error)}</div>}
            {items.length === 0 && !floating.isLoading && <div className="empty">frame is clear ✓</div>}
            {items.map((it) => (
              <FloatingCard key={it.uid} item={it} />
            ))}
          </div>
          <div className="tl-frame-hintbar">drag a title onto a day to schedule · drag a scheduled item back here to unschedule</div>
        </section>

        {futureDates.map((d) => (
          <DayGroup key={`future-${d}`} date={d} variant="future" />
        ))}

        {futureDays < FUTURE_MAX && (
          <button className="tl-more" onClick={() => setFutureDays((f) => Math.min(f + 10, FUTURE_MAX))}>
            ↓ later
          </button>
        )}
        </div>
      </div>

      {nowPill && (
        <button
          className={`tl-nowpill ${nowPill}`}
          onClick={centerNow}
          aria-label="jump back to now"
          title={nowPill === 'top' ? 'the afloat frame is up here' : 'the afloat frame is down here'}
        >
          {nowPill === 'top' ? '▲ now' : '▼ now'}
        </button>
      )}
    </>
  )
}
