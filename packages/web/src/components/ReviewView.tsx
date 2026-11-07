import { useState } from 'react'
import type { ReviewEventRow } from '@tada/core'
import { entryAt } from '@tada/core'
import { Button, Chip, Input } from './ui/index.js'
import { useReview, useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { openDetail } from '../lib/detail.js'
import { hhmm, labelDate } from '../lib/time.js'

const OUTCOME_LABEL: Record<ReviewEventRow['outcome'], string> = {
  done: 'done',
  cancelled: "didn't happen",
  rescheduled: 'moved',
  unreviewed: 'unreviewed',
  open: 'open',
}

function RescheduleBox({ ref_, date }: { ref_: string; date: string }) {
  const [when, setWhen] = useState('')
  const move = useTadaMutation((input: { ref: string; when: string }) => api.schedule(input.ref, input.when))
  return (
    <span className="resched-box">
      <Input
        type="time"
        value={when}
        onChange={(e) => setWhen(e.target.value)}
        aria-label="new time"
      />
      <Button
        variant="primary"
        size="sm"
        disabled={!when}
        onClick={() => {
          move.mutate({ ref: ref_, when: `${date}T${when}` })
        }}
      >
        move
      </Button>
    </span>
  )
}

function EventRow({ row, date }: { row: ReviewEventRow; date: string }) {
  const cancel = useTadaMutation((ref: string) => api.cancel(ref))
  const { item, outcome, rescheduledTo } = row
  return (
    <div className={`review-row outcome-${outcome}`}>
      <span className="review-time">{item.start ? hhmm(item.start) : '—'}</span>
      <span className={`review-title clickable ${outcome === 'cancelled' ? 'strike' : ''}`} onClick={() => openDetail(item.uid)} title="click for detail">
        {item.title}
      </span>
      <Chip>{item.kind}</Chip>
      <span className={`outcome out-${outcome}`}>{OUTCOME_LABEL[outcome]}</span>
      {outcome === 'unreviewed' && (
        <span className="review-actions">
          <Button variant="danger" size="sm" onClick={() => cancel.mutate(item.uid)}>
            didn't happen
          </Button>
          <RescheduleBox ref_={item.uid} date={date} />
        </span>
      )}
      {outcome === 'rescheduled' && rescheduledTo && <span className="to">→ {hhmm(rescheduledTo)}</span>}
      {outcome === 'open' && <span className="hint">check it off on the timeline, or leave it afloat</span>}
    </div>
  )
}

export function ReviewView({ date, embedded = false }: { date: string; embedded?: boolean }) {
  const review = useReview(date)
  if (review.isLoading) return <div className="loading">loading review…</div>
  if (review.isError || !review.data) return <div className="error-line">failed to load review: {String(review.error)}</div>

  const { events, done, floated, zone } = review.data.report

  return (
    <div className="review-view">
      {/* embedded: the hosting panel already carries the heading (side panel head) */}
      {!embedded && <h3>review — {labelDate(date)} <span className="zone">({zone})</span></h3>}

      <section>
        <h4>on this day <Chip count>{events.length}</Chip></h4>
        {events.length === 0 && <div className="empty">nothing was scheduled or moved here</div>}
        {events.map((row) => (
          <EventRow key={row.item.uid} row={row} date={date} />
        ))}
      </section>

      <section>
        <h4>floated after midnight <Chip count>{floated.length}</Chip></h4>
        {floated.length === 0 && <div className="empty">nothing floated</div>}
        {floated.map((f) => (
          <div key={f.item.uid} className="review-row">
            <span className="review-time">{hhmm(f.was)}</span>
            <span className="review-title">{f.item.title}</span>
            <span className="outcome out-floated">↩ floated</span>
            <span className="review-actions">
              <RescheduleBox ref_={f.item.uid} date={date} />
            </span>
          </div>
        ))}
      </section>

      <section>
        <h4>done this day <Chip count>{done.length}</Chip></h4>
        {done.length === 0 && <div className="empty">nothing recorded</div>}
        {done.map((e) => (
          <div key={e.uid} className="review-row">
            <span className="review-time">{hhmm(entryAt(e))}</span>
            {/* §10.57: cancelled decisions ride the snapshot too — ✗ + strike, not the done ✓ */}
            <span className={`review-title ${e.outcome === 'cancelled' ? 'strike' : ''}`}>
              {e.outcome === 'cancelled' ? '✗' : '✓'} {e.title}
            </span>
            <span className="done-tags">{e.tags.slice(0, 3).map((t) => (
              <Chip key={t} tag>#{t}</Chip>
            ))}</span>
          </div>
        ))}
      </section>
    </div>
  )
}
