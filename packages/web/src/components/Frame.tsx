import { useState } from 'react'
import { useDraggable } from '@dnd-kit/core'
import type { Item } from '@tada/core'
import { useFloating, useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { openDetail } from '../lib/detail.js'
import { addDays, hhmm } from '../lib/time.js'

function FrameRow({ item, date }: { item: Item; date: string }) {
  const [open, setOpen] = useState<'schedule' | 'defer' | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [when, setWhen] = useState('09:00')
  const [dur, setDur] = useState('1h')
  const [defDate, setDefDate] = useState(addDays(date, 1))

  const done = useTadaMutation((ref: string) => api.done(ref))
  const focus = useTadaMutation((ref: string) => api.focus(ref))
  const cancel = useTadaMutation((ref: string) => api.cancel(ref), 'removed from frame — kept in history as cancelled')
  const schedule = useTadaMutation((input: { ref: string; when: string; duration?: string }) => api.schedule(input.ref, input.when, input.duration))
  const defer = useTadaMutation((input: { ref: string; date: string }) => api.defer(input.ref, input.date))

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: item.uid,
    data: { uid: item.uid, title: item.title },
  })

  const toggleMenu = () => {
    setOpen(open ? null : 'schedule')
    setConfirmRemove(false)
  }

  return (
    <div className={`frame-row ${isDragging ? 'dragging' : ''}`}>
      <div className="frame-line">
        <button
          className="chk"
          aria-label="mark done"
          onClick={() => done.mutate(item.uid)}
        />
        <span
          ref={setNodeRef}
          className={`frame-title ${item.focus ? 'focused' : ''}`}
          {...listeners}
          {...attributes}
          title="click for detail · drag onto the timeline to schedule"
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
          onClick={() => focus.mutate(item.uid)}
        >
          ★
        </button>
        <button className="mini" aria-label="more" onClick={toggleMenu}>
          ⋯
        </button>
      </div>

      {item.tags.length > 0 && (
        <div className="frame-tags">
          {item.tags.slice(0, 4).map((t) => (
            <span key={t} className="tag">#{t}</span>
          ))}
        </div>
      )}

      {(item.recoveries.length > 0 || item.appearAfter) && (
        <div className="frame-when">
          {item.recoveries.length > 0 && (
            <span
              className="when-chip"
              title="was scheduled for this slot; floated back after midnight (PRD §6.2)"
            >
              ↩ was {item.recoveries[item.recoveries.length - 1].date}{' '}
              {hhmm(item.recoveries[item.recoveries.length - 1].scheduledStart)}
            </span>
          )}
          {item.appearAfter && <span className="when-chip">after {item.appearAfter}</span>}
        </div>
      )}

      {open === 'schedule' && (
        <div className="popover">
          <div className="pop-line">
            <input type="time" value={when} onChange={(e) => setWhen(e.target.value)} />
            <input type="text" className="dur" value={dur} onChange={(e) => setDur(e.target.value)} title="duration, e.g. 1h, 45m" />
            <span className="pop-date">{date}</span>
          </div>
          <div className="pop-actions">
            <button
              className="primary"
              onClick={() => {
                schedule.mutate({ ref: item.uid, when: `${date}T${when || '09:00'}`, duration: dur || undefined })
                setOpen(null)
              }}
            >
              schedule
            </button>
            <button onClick={() => { setOpen('defer'); setConfirmRemove(false) }}>defer…</button>
            {confirmRemove ? (
              <button
                onClick={() => {
                  cancel.mutate(item.uid)
                  setOpen(null)
                  setConfirmRemove(false)
                }}
              >
                really remove
              </button>
            ) : (
              <button onClick={() => setConfirmRemove(true)}>remove from frame</button>
            )}
          </div>
          <div className="pop-hint">removal marks it cancelled and takes it out of the frame for good — nothing is deleted, it stays in history &amp; search</div>
        </div>
      )}

      {open === 'defer' && (
        <div className="popover">
          <div className="pop-line">
            hidden until
            <input type="date" value={defDate} onChange={(e) => setDefDate(e.target.value)} />
          </div>
          <div className="pop-actions">
            <button
              className="primary"
              onClick={() => {
                defer.mutate({ ref: item.uid, date: defDate })
                setOpen(null)
              }}
            >
              defer
            </button>
            <button onClick={() => setOpen(null)}>back</button>
          </div>
        </div>
      )}
    </div>
  )
}

export function Frame({ date }: { date: string }) {
  const frame = useFloating()
  const add = useTadaMutation((title: string) => api.add({ title }))
  const [title, setTitle] = useState('')

  const items = frame.data?.items ?? []

  return (
    <aside className="frame">
      <div className="frame-head">
        <h2>floating frame</h2>
        <span className="count">{items.length}</span>
      </div>

      <form
        className="add-form"
        onSubmit={(e) => {
          e.preventDefault()
          const t = title.trim()
          if (!t) return
          add.mutate(t)
          setTitle('')
        }}
      >
        <input
          type="text"
          placeholder="add a floating task…"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <button className="primary" type="submit" disabled={!title.trim()}>
          add
        </button>
      </form>

      <div className="frame-list">
        {frame.isLoading && <div className="loading">loading…</div>}
        {frame.isError && <div className="error-line">{String(frame.error)}</div>}
        {items.length === 0 && !frame.isLoading && <div className="empty">frame is clear ✓</div>}
        {items.map((it) => (
          <FrameRow key={it.uid} item={it} date={date} />
        ))}
      </div>
      <div className="frame-hint">drag a title onto the timeline to schedule it</div>
    </aside>
  )
}
