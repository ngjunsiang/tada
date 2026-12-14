import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import type { Item, Occurrence, SnapshotEntry } from '@tada/core'
import { Button, Card, Check, Chip, Input } from './ui/index.js'
import { useChains, useDay, useDoneMutation, useFloating, useFocusMutation, useTadaMutation, useToday } from '../hooks.js'
import { useViewerReadOnly } from '../hooks.js'
import { openDetail } from '../lib/detail.js'
import type { PickRequest } from '../lib/pick.js'
import { reportInfo } from '../lib/toast.js'
import { confirmBlockedDone } from '../lib/confirm.js'
import { addDays, diffDays, hhmm, todayLocal } from '../lib/time.js'
import { parseTagTokens } from '../lib/tags.js'
import { ruleFromPicked, weekdayCode } from '../lib/series.js'
import { SeriesRulePicker } from './SeriesRulePicker.js'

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

function dow(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

function weekday(date: string): string {
  return WDAYS[dow(date)]
}

/** Sat/Sun — weekend day headers carry their own hue (§10.46). */
export function isWeekend(date: string): boolean {
  const d = dow(date)
  return d === 0 || d === 6
}

/** Gutter label — date first; Today/Tomorrow/Yesterday bracketed on the near days.
 *  A near day in another month gains the month token (Nov 30 on Dec 1 reads
 *  "Mon 30 Nov (Yesterday)") — `today` injectable for boundary tests. */
export function dayLabel(date: string, today: string = todayLocal()): string {
  const dom = Number(date.slice(8, 10))
  const sameMonth = date.slice(0, 7) === today.slice(0, 7)
  const base = sameMonth
    ? `${weekday(date)} ${dom}`
    : `${weekday(date)} ${dom} ${MONTHS[Number(date.slice(5, 7)) - 1]}`
  if (date === today) return `${base} (Today)`
  if (date === addDays(today, 1)) return `${base} (Tomorrow)`
  if (date === addDays(today, -1)) return `${base} (Yesterday)`
  return base
}

/* --- cards --- */

/** provenance mark: this row's content is master-owned in TickTick (PRD §10.26) */
function TtMark() {
  return (
    <span className="tt-mark" title="synced from ticktick" aria-label="synced from ticktick">
      ⟳
    </span>
  )
}

/** follow-on chain marks (PRD §10.32): ↳ = this item followed on from
 *  another; ⤷n = it has n follow-ons. Muted and non-interactive — the card's
 *  detail view is where the links are followed. */
const followLabel = (n: number) => `${n} follow-on${n === 1 ? '' : 's'}`

function ChainMarks({ uid, followedFrom }: { uid: string; followedFrom?: string }) {
  const chains = useChains()
  const count = chains.data?.counts[uid] ?? 0
  if (!followedFrom && count === 0) return null
  return (
    <>
      {followedFrom && (
        <span className="chain-mark" title="followed on from another item" aria-label="followed on from another item">
          ↳
        </span>
      )}
      {count > 0 && (
        <span className="chain-mark" title={followLabel(count)} aria-label={followLabel(count)}>
          ⤷{count}
        </span>
      )}
    </>
  )
}

/** §10.74: the item's still-open predecessor's title, from the shared chains
 *  scan — undefined once the chain is clear (done/cancelled/dangling/no link). */
function useBlockedBy(item: Item): string | undefined {
  const chains = useChains()
  if (item.followedFrom === undefined) return undefined
  return chains.data?.blocked?.[item.uid]
}

/** names what a blocked row waits on, under its greyed title */
function BlockedHint({ predecessor }: { predecessor: string }) {
  return (
    <div className="ui-card-blocked">
      <span className="chain-mark" aria-hidden="true">
        ↳
      </span>
      <span className="ui-card-blocked-text">waiting on “{predecessor}”</span>
    </div>
  )
}

/** the done tap, routed through the §10.74 confirm when a predecessor is open */
function useGatedDone(blockedBy: string | undefined, ref: string, title: string, done: { mutate: (ref: string) => void }) {
  return () => {
    if (blockedBy === undefined) {
      done.mutate(ref)
      return
    }
    void confirmBlockedDone({ title, predecessor: blockedBy }).then((ok) => {
      if (ok) done.mutate(ref)
    })
  }
}

function FloatingCard({
  item,
  pick,
  onPick,
}: {
  item: Item
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  const done = useDoneMutation()
  const focus = useFocusMutation()
  const blockedBy = useBlockedBy(item)
  const requestDone = useGatedDone(blockedBy, item.uid, item.title, done)
  // pick mode is read-only: only title-clicks pick; every mutating affordance
  // on the card (check, star, drag) goes inert so a stray tap can't complete,
  // re-focus, or drag the item (§10.35)
  const viewer = useViewerReadOnly() // C4: live capture surfaces once the flip is advertised
  const picking = Boolean(pick && onPick)
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `fl-${item.uid}`,
    data: { uid: item.uid, title: item.title, floating: true } satisfies TlDragData,
    disabled: picking || viewer, // viewer: no drag-to-schedule (§5.3)
  })

  return (
    <Card className="tl-card" blocked={blockedBy !== undefined} dragging={isDragging}>
      <div className="ui-card-line">
        <Check aria-label="mark done" disabled={picking} onClick={requestDone} />
        <span
          ref={setNodeRef}
          className={`ui-card-title grab ${item.focus ? 'focused' : ''}`}
          {...listeners}
          {...attributes}
          title="click for detail · drag onto a day to schedule"
          onClick={() => (pick && onPick ? onPick(item.uid, item.title) : openDetail(item.uid))}
        >
          {item.title}
        </span>
        {item.source === 'ticktick' && <TtMark />}
        <ChainMarks uid={item.uid} followedFrom={item.followedFrom} />
        {item.notes && (
          <span className="notes-ico" title="has notes" aria-label="has notes">
            ≡
          </span>
        )}
        <Button
          variant="ghost"
          size="xs"
          className={`star ${item.focus ? 'on' : ''}`}
          aria-label="toggle focus"
          disabled={picking}
          onClick={(e) => {
            e.stopPropagation()
            focus.mutate({ ref: item.uid, next: !item.focus })
          }}
        >
          ★
        </Button>
      </div>
      {blockedBy !== undefined && <BlockedHint predecessor={blockedBy} />}
      {item.tags.length > 0 && (
        <div className="ui-card-tags">
          {item.tags.slice(0, 4).map((t) => (
            <Chip key={t} tag>
              #{t}
            </Chip>
          ))}
        </div>
      )}
    </Card>
  )
}

function ScheduledCard({
  item,
  pick,
  onPick,
}: {
  item: Item
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  const complete = useDoneMutation()
  const unschedule = useTadaMutation((ref: string) => ({ op: 'unschedule', args: { ref } }), 'unscheduled — back in the floating frame')
  const blockedBy = useBlockedBy(item)
  const requestDone = useGatedDone(blockedBy, item.uid, item.title, complete)
  const done = Boolean(item.completedAt)
  const cancelled = item.status === 'cancelled'
  const draggable = !done && !cancelled
  // read-only pick mode (§10.35): the check and ↩ go inert, drag switches off
  const viewer = useViewerReadOnly()
  const picking = Boolean(pick && onPick)
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: `sc-${item.uid}`,
    data: { uid: item.uid, title: item.title, floating: false, time: item.start ? hhmm(item.start) : undefined } satisfies TlDragData,
    disabled: !draggable || picking || viewer, // viewer: no reschedule drag
  })

  return (
    <Card
      kind={item.kind === 'event' ? 'event' : 'task'}
      done={done}
      cancelled={cancelled}
      blocked={blockedBy !== undefined}
      dragging={isDragging}
      className="tl-card"
    >
      {item.kind === 'event' ? (
        <span className="ui-dot" aria-label="event" />
      ) : (
        <Check
          on={done}
          aria-label={done ? 'done' : 'mark done'}
          disabled={picking}
          onClick={(e) => {
            e.stopPropagation()
            if (!done) requestDone()
          }}
        />
      )}
      <span
        ref={setNodeRef}
        className={`ui-card-title ${draggable ? 'grab' : 'clickable'}`}
        {...listeners}
        {...attributes}
        title={draggable ? 'click for detail · drag to another day to reschedule' : 'click for detail'}
        onClick={() => (pick && onPick ? onPick(item.uid, item.title) : openDetail(item.uid))}
      >
        {item.title}
      </span>
      {item.source === 'ticktick' && <TtMark />}
      <ChainMarks uid={item.uid} followedFrom={item.followedFrom} />
      {item.notes && (
        <span className="notes-ico" title="has notes" aria-label="has notes">
          ≡
        </span>
      )}
      {draggable && item.kind === 'task' && !viewer && (
        <Button
          variant="ghost"
          size="xs"
          aria-label="unschedule"
          title="unschedule — back to the floating frame"
          disabled={picking}
          onClick={(e) => {
            e.stopPropagation()
            unschedule.mutate(item.uid)
          }}
        >
          ↩
        </Button>
      )}
      {item.tags.slice(0, 2).map((t) => (
        <Chip key={t} tag>
          #{t}
        </Chip>
      ))}
      {blockedBy !== undefined && <BlockedHint predecessor={blockedBy} />}
    </Card>
  )
}

function OccurrenceCard({ occ, pick }: { occ: Occurrence; pick?: PickRequest | null }) {
  // checking an occurrence materializes it locally (the outbox replays it —
  // the sync wave then renders it as a done item, not a virtual row)
  const complete = useTadaMutation((ref: string) => ({ op: 'done', args: { ref } }), 'done — the series keeps its future dates')
  return (
    <Card kind="occ" className="tl-card">
      {occ.kind !== 'event' && (
        <Check aria-label="mark occurrence done" disabled={Boolean(pick)} onClick={() => complete.mutate(`${occ.templateUid}@${occ.start}`)} />
      )}
      <span className="ui-card-title clickable" title="click for detail" onClick={() => openDetail(occ.templateUid)}>
        {occ.title}
      </span>
      {occ.kind === 'event' ? (
        <span className="ui-dot" aria-label="event" />
      ) : (
        <span className="rr" title="series occurrence" aria-label="series occurrence">
          ↻
        </span>
      )}
    </Card>
  )
}

/** Deferred row (PRD §10.33): a floating item parked on its appearAfter day —
 *  undated and dimmed, distinct from scheduled cards; nothing is invisible.
 *  The card stays the single action surface (schedule/undefers live there). */
function DeferredCard({
  item,
  pick,
  onPick,
}: {
  item: Item
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  const complete = useDoneMutation()
  const blockedBy = useBlockedBy(item)
  const requestDone = useGatedDone(blockedBy, item.uid, item.title, complete)
  // read-only pick mode (§10.35)
  const picking = Boolean(pick && onPick)
  return (
    <Card kind={item.kind === 'event' ? 'event' : 'task'} muted blocked={blockedBy !== undefined} className="tl-card">
      {item.kind === 'event' ? (
        <span className="ui-dot" aria-label="event" />
      ) : (
        <Check
          aria-label="mark done"
          disabled={picking}
          onClick={(e) => {
            e.stopPropagation()
            requestDone()
          }}
        />
      )}
      <span
        className="ui-card-title clickable"
        title="click for detail"
        onClick={() => (pick && onPick ? onPick(item.uid, item.title) : openDetail(item.uid))}
      >
        {item.title}
      </span>
      {item.source === 'ticktick' && <TtMark />}
      <ChainMarks uid={item.uid} followedFrom={item.followedFrom} />
      {item.notes && (
        <span className="notes-ico" title="has notes" aria-label="has notes">
          ≡
        </span>
      )}
      <Chip tone="neutral">deferred — surfaces today</Chip>
      {item.tags.slice(0, 2).map((t) => (
        <Chip key={t} tag>
          #{t}
        </Chip>
      ))}
      {blockedBy !== undefined && <BlockedHint predecessor={blockedBy} />}
    </Card>
  )
}

function DoneRow({
  e,
  pick,
  onPick,
}: {
  e: SnapshotEntry
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  // snapshot entries carry no link fields, so only the follow-on count shows
  const chains = useChains()
  const count = chains.data?.counts[e.uid] ?? 0
  // §10.57: a cancelled decision rides the same rail — struck title, dimmed
  // card, empty box, per the established cancelled-card pattern
  const cancelled = e.outcome === 'cancelled'
  return (
    <Card
      kind="done"
      cancelled={cancelled}
      className="tl-card clickable"
      onClick={() => (pick && onPick ? onPick(e.uid, e.title) : openDetail(e.uid))}
      title={cancelled ? 'cancelled — click for detail' : 'click for detail'}
    >
      <Check on={!cancelled} aria-hidden="true" tabIndex={-1} />
      <span className="ui-card-title">{e.title}</span>
      {cancelled && (
        <Chip tone="neutral">cancelled</Chip>
      )}
      {count > 0 && (
        <span className="chain-mark" title={followLabel(count)} aria-label={followLabel(count)}>
          ⤷{count}
        </span>
      )}
      {e.tags.slice(0, 3).map((t) => (
        <Chip key={t} tag>
          #{t}
        </Chip>
      ))}
    </Card>
  )
}

/* --- last browsing position (per day; stale after midnight) --- */
const POS_KEY = 'tada.tl.pos'

function loadSavedPos(today: string): number | null {
  try {
    const pos = JSON.parse(localStorage.getItem(POS_KEY) ?? '') as { d?: string; y?: number }
    if (pos.d !== today || typeof pos.y !== 'number' || !Number.isFinite(pos.y)) return null
    return pos.y
  } catch {
    return null
  }
}

function writeSavedPos(today: string, y: number) {
  try {
    localStorage.setItem(POS_KEY, JSON.stringify({ d: today, y: Math.round(y) }))
  } catch {
    /* storage unavailable — position memory is best-effort */
  }
}

/** phone: the page scrolls (the .tl-scroll box is overflow-visible); desktop: the scroller does */
const isPhoneScroll = () => window.matchMedia('(max-width: 720px)').matches

/**
 * Where the "back to now" pill belongs, from geometry: the now-line above the
 * window → 'top' (browsing the future), below → 'bottom' (in the past), inside
 * → hidden. A proportional margin keeps it from nagging the moment the line
 * slips off the edge.
 */
export function nowPillFor(lineTop: number, winTop: number, winHeight: number): 'top' | 'bottom' | null {
  const margin = winHeight * 0.3
  if (lineTop < winTop - margin) return 'top'
  if (lineTop > winTop + winHeight + margin) return 'bottom'
  return null
}

/* --- day groups --- */

interface DayRow {
  key: string
  /** hh:mm for the gutter, undefined → "·" */
  time?: string
  node: React.ReactNode
}

function DayGroup({
  date,
  variant,
  pick,
  onPick,
}: {
  date: string
  variant: 'past' | 'today' | 'future'
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  const day = useDay(date)
  const viewer = useViewerReadOnly()
  const [open, setOpen] = useState(true)
  const [adding, setAdding] = useState(false)
  const [addTitle, setAddTitle] = useState('')
  const [addTime, setAddTime] = useState('09:00')
  const [repeats, setRepeats] = useState(false)
  const [rule, setRule] = useState(() => ruleFromPicked({ freq: 'weekly', interval: 1, byday: [weekdayCode(date)] }))
  const drop = useDroppable(variant === 'past' ? { id: `past-${date}` } : { id: `day-${date}`, data: { date } })
  const add = useTadaMutation(
    (input: { title: string; tags: string[]; start: string }) => ({ op: 'add', args: input }),
    `added to ${dayLabel(date)}`,
  )
  const addSeries = useTadaMutation(
    (input: { title: string; tags: string[]; start: string; rrule: string }) => ({ op: 'add', args: input }),
    'series created — ↻ on the timeline',
  )

  const submitAdd = () => {
    const { title, tags } = parseTagTokens(addTitle)
    if (!title) return
    if (repeats) {
      addSeries.mutate({ title, tags, start: `${date}T${addTime || '09:00'}`, rrule: rule })
    } else {
      add.mutate({ title, tags, start: `${date}T${addTime || '09:00'}` })
    }
    setAddTitle('')
    setAdding(false)
    setRepeats(false)
  }

  const data = day.data?.day
  // past days render the snapshot (done/cancelled); future days the plan;
  // today renders whole — its done entries first, then what's left by time.
  // deferred rows stay frame-only on today (§10.33)
  const doneRows: DayRow[] = []
  const planRows: DayRow[] = []
  if (data) {
    if (variant !== 'future') {
      for (const e of data.done) doneRows.push({ key: e.uid, time: hhmm(e.at), node: <DoneRow e={e} pick={pick} onPick={onPick} /> })
    }
    if (variant !== 'past') {
      // the plan is undone-only: completedAt/cancelled items are snapshot
      // material and ride the done rows above
      for (const it of data.scheduled) {
        if (it.completedAt || it.status === 'cancelled') continue
        planRows.push({
          key: `i-${it.uid}`,
          time: it.start ? hhmm(it.start) : undefined,
          node: <ScheduledCard item={it} pick={pick} onPick={onPick} />,
        })
      }
      for (const occ of data.occurrences) {
        planRows.push({
          key: `o-${occ.templateUid}-${occ.start}`,
          time: hhmm(occ.start),
          node: <OccurrenceCard occ={occ} pick={pick} />,
        })
      }
      // Deferred items surface on their date (PRD §10.33) as distinct undated
      // rows after the timed ones — never inside the scheduled list. On today
      // itself the afloat frame holds them, so only future days render.
      if (variant === 'future' && date !== todayLocal()) {
        for (const it of data.deferred ?? []) {
          planRows.push({ key: `d-${it.uid}`, node: <DeferredCard item={it} pick={pick} onPick={onPick} /> })
        }
      }
      planRows.sort((a, b) => (a.time ?? '99:99').localeCompare(b.time ?? '99:99'))
    }
  }
  const rows = [...doneRows, ...planRows]

  return (
    <section
      className={`tl-day ${variant} ${date === todayLocal() ? 'is-today' : ''} ${isWeekend(date) ? 'is-weekend' : ''} ${drop.isOver ? 'drop-target' : ''}`}
      data-day={date}
      ref={variant !== 'past' ? drop.setNodeRef : undefined}
    >
      <div className="tl-dayhead">
        <button
          className="tl-daylabel"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          title={open ? 'collapse' : 'expand'}
        >
          <span className="tl-daycaret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span className="tl-dayname">{dayLabel(date)}</span>
          {!open && rows.length > 0 && <Chip count tone="accent">{rows.length}</Chip>}
        </button>
        {variant !== 'past' && !day.isLoading && !viewer &&
          (adding ? (
            <form
              className={`tl-addform${repeats ? ' is-series' : ''}`}
              onSubmit={(e) => {
                e.preventDefault()
                submitAdd()
              }}
            >
              <Input
                type="time"
                value={addTime}
                onChange={(e) => setAddTime(e.target.value)}
                aria-label="time"
              />
              <Input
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
              <Button
                size="sm"
                square
                variant="ghost"
                className="tl-addseries"
                active={repeats}
                aria-label="repeats"
                aria-pressed={repeats}
                title="make it a repeating series (§10.54)"
                onClick={() => {
                  if (!repeats) setRule(ruleFromPicked({ freq: 'weekly', interval: 1, byday: [weekdayCode(date)] }))
                  setRepeats((r) => !r)
                }}
              >
                ↻
              </Button>
              <Button variant="primary" size="sm" type="submit" disabled={!parseTagTokens(addTitle).title.trim()}>
                add
              </Button>
              <Button size="sm" square aria-label="cancel add" onClick={() => setAdding(false)}>
                ×
              </Button>
            </form>
          ) : (
            <Button
              size="sm"
              square
              className="tl-dayadd"
              onClick={() => setAdding(true)}
              aria-label={`add to ${dayLabel(date)}`}
              title={`add a scheduled item on ${dayLabel(date)}`}
            >
              ＋
            </Button>
          ))}
      </div>
      {/* the series picker opens as its own row under the sticky header —
          the header stays one control tall (§10.54) */}
      {adding && repeats && (
        <div className="tl-seriesrow">
          <SeriesRulePicker rule={rule} onChange={setRule} anchorDay={date} />
        </div>
      )}
      {open && (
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

/** The afloat frame: its droppable lives in this child (§10.70) because a
 *  component cannot consume the DndContext it renders itself — only
 *  descendants can. */
function FrameSection({
  items,
  loading,
  error,
  pick,
  onPick,
}: {
  items: Item[]
  loading: boolean
  error: unknown
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  const frameDrop = useDroppable({ id: 'frame-zone' })
  const frameRef = useRef<HTMLElement | null>(null)
  // "#tag" tokens ride along on the title — the add form parses them out
  const add = useTadaMutation((input: { title: string; tags: string[] }) => ({ op: 'add', args: input }))
  const [newTitle, setNewTitle] = useState('')
  const viewer = useViewerReadOnly()

  return (
    <section
      className={`tl-frame ${frameDrop.isOver ? 'drop-in' : ''}`}
      ref={(n) => {
        frameRef.current = n
        frameDrop.setNodeRef(n)
      }}
    >
      <div className="tl-frame-head">
        <span className="tl-frame-name">afloat</span>
        <Chip count>{items.length}</Chip>
        {frameDrop.isOver && <span className="tl-frame-hint">drop to pull back afloat ↩</span>}
      </div>
      {!viewer && (
        <form
          className="add-form"
          onSubmit={(e) => {
            e.preventDefault()
            const { title, tags } = parseTagTokens(newTitle)
            if (!title) return
            add.mutate({ title, tags })
            setNewTitle('')
          }}
        >
          <Input
            type="text"
            size="md"
            placeholder="add a floating item…"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
          />
          <Button variant="primary" type="submit" disabled={!parseTagTokens(newTitle).title.trim()}>
            add
          </Button>
        </form>
      )}
      <div className="tl-frame-list">
        {loading && <div className="loading">loading…</div>}
        {error ? <div className="error-line">{String(error)}</div> : null}
        {items.length === 0 && !loading && <div className="empty">frame is clear ✓</div>}
        {items.map((it) => (
          <FloatingCard key={it.uid} item={it} pick={pick} onPick={onPick} />
        ))}
      </div>
      {!viewer && (
        <div className="tl-frame-hintbar">drag a title onto a day to schedule · drag a scheduled item back here to unschedule</div>
      )}
    </section>
  )
}

export function TimelineView({
  goDay,
  pick,
  onPick,
}: {
  /** request to scroll to a specific day (search "view day") */
  goDay: { date: string; nonce: number } | null
  /** follow-on pick mode (§10.35): non-null = title-clicks pick the link's
   *  other end instead of opening the card */
  pick?: PickRequest | null
  onPick?: (uid: string, title: string) => void
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const nowRef = useRef<HTMLDivElement>(null)
  const interactedRef = useRef(false)
  const [centered, setCentered] = useState(false)
  const [pendingScroll, setPendingScroll] = useState<string | null>(null)
  const [pastDays, setPastDays] = useState(INITIAL_PAST)
  const [futureDays, setFutureDays] = useState(INITIAL_FUTURE)
  /** where to pin the "back to now" pill: top while browsing the future, bottom in the past */
  const [nowPill, setNowPill] = useState<'top' | 'bottom' | null>(null)

  const floating = useFloating()

  // drag-to-schedule (§10.70: lives with the timeline, its only origin — out
  // of the entry chunk so /add and /i/ landings don't parse dnd-kit)
  const schedule = useTadaMutation((input: { ref: string; when: string }) => ({ op: 'schedule', args: input }))
  const unschedule = useTadaMutation((ref: string) => ({ op: 'unschedule', args: { ref } }), 'unscheduled — back in the floating frame')
  const [dragging, setDragging] = useState<{ title: string } | null>(null)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  const onDragStart = (e: DragStartEvent) => {
    const data = e.active.data.current as { title?: string } | undefined
    if (data?.title) setDragging({ title: data.title })
  }
  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null)
    const a = e.active.data.current as { uid?: string; floating?: boolean; time?: string } | undefined
    if (!a?.uid) return
    if (e.over?.id === 'frame-zone') {
      if (!a.floating) unschedule.mutate(a.uid)
      return
    }
    const overId = e.over?.id
    if (typeof overId === 'string' && overId.startsWith('day-')) {
      const date = overId.slice(4)
      schedule.mutate({ ref: a.uid, when: `${date}T${a.time ?? '09:00'}` })
    }
  }

  const today = useToday()
  // past = days before today (done only); today renders ONCE, whole, above the
  // frame — done entries then the remaining schedule; the future rail starts
  // at tomorrow
  const pastDates = useMemo(
    () => Array.from({ length: pastDays }, (_, i) => addDays(today, i - pastDays)),
    [today, pastDays],
  )
  const futureDates = useMemo(
    () => Array.from({ length: futureDays }, (_, i) => addDays(today, i + 1)),
    [today, futureDays],
  )

  const centerNow = () => nowRef.current?.scrollIntoView({ block: 'center' })

  /** jump to an absolute timeline offset, wherever the scroll lives */
  const scrollToY = (y: number) => {
    if (isPhoneScroll()) window.scrollTo({ top: y })
    else if (scrollerRef.current) scrollerRef.current.scrollTop = y
  }
  const currentY = () => (isPhoneScroll() ? window.scrollY : (scrollerRef.current?.scrollTop ?? 0))

  /** pill state follows the now-line: above the viewport → 'top' (browsing future), below → 'bottom'.
   *  on phone the page scrolls, so the window is the viewport itself — the
   *  scroller's rect moves WITH the page, and comparing against it can never see
   *  the line cross an edge (the pill once froze on 'bottom' for exactly that) */
  const updateNowPill = () => {
    const sc = scrollerRef.current
    const nowEl = nowRef.current
    if (!sc || !nowEl) {
      setNowPill(null)
      return
    }
    const winTop = isPhoneScroll() ? 0 : sc.getBoundingClientRect().top
    const winHeight = isPhoneScroll() ? window.innerHeight : sc.clientHeight
    setNowPill(nowPillFor(nowEl.getBoundingClientRect().top, winTop, winHeight))
  }

  // opening position: the user's last spot today, else the now-line centered — done
  // above, afloat at hand, future below. a delayed re-anchor absorbs content that
  // loaded after the first scroll; any user wheel/touch/key cancels it.
  useLayoutEffect(() => {
    if (centered || !floating.isSuccess) return
    setCentered(true)
    const savedY = loadSavedPos(todayLocal())
    const anchor = () => (savedY === null ? centerNow() : scrollToY(savedY))
    anchor()
    updateNowPill()
    const t = setTimeout(() => {
      if (!interactedRef.current) anchor()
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

  // pill state + position memory follow the scroll, wherever it lives (the scroller
  // on desktop, the page on phone — so listen to both); saves debounce, and flush
  // when the tab is left
  useEffect(() => {
    const sc = scrollerRef.current
    let timer: number | undefined
    const save = () => writeSavedPos(todayLocal(), currentY())
    const onScroll = () => {
      updateNowPill()
      window.clearTimeout(timer)
      timer = window.setTimeout(save, 300)
    }
    const saveNow = () => {
      window.clearTimeout(timer)
      save()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') saveNow()
    }
    sc?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('pagehide', saveNow)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearTimeout(timer)
      sc?.removeEventListener('scroll', onScroll)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('pagehide', saveNow)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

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
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <div className="tl-scroll" ref={scrollerRef}>
        <div className="tl-col">
        {pastDays < PAST_MAX && (
          <Button size="sm" pill dashed className="tl-more" onClick={() => setPastDays((p) => Math.min(p + 7, PAST_MAX))}>
            ↑ older
          </Button>
        )}

        {pastDates.map((d) => (
          <DayGroup key={`past-${d}`} date={d} variant="past" pick={pick} onPick={onPick} />
        ))}
        <DayGroup key="today" date={today} variant="today" pick={pick} onPick={onPick} />

        <div className="tl-now" aria-hidden="true" ref={nowRef}>
          <span className="tl-now-label">now</span>
        </div>

        <FrameSection items={items} loading={floating.isLoading} error={floating.error} pick={pick} onPick={onPick} />

        {futureDates.map((d) => (
          <DayGroup key={`future-${d}`} date={d} variant="future" pick={pick} onPick={onPick} />
        ))}

        {futureDays < FUTURE_MAX && (
          <Button size="sm" pill dashed className="tl-more" onClick={() => setFutureDays((f) => Math.min(f + 10, FUTURE_MAX))}>
            ↓ later
          </Button>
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

      <DragOverlay dropAnimation={null}>
        {dragging && <span className="drag-ghost">{dragging.title}</span>}
      </DragOverlay>
    </DndContext>
  )
}
