import { useState } from 'react'
import { useDraggable } from '@dnd-kit/core'
import type { Item } from '@tada/core'
import { useFloating, useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'
import { openDetail } from '../lib/detail.js'
import { hhmm } from '../lib/time.js'

function FrameRow({ item }: { item: Item }) {
  const done = useTadaMutation((ref: string) => api.done(ref))
  const focus = useTadaMutation((ref: string) => api.focus(ref))

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: item.uid,
    data: { uid: item.uid, title: item.title },
  })

  const open = (e: React.MouseEvent) => {
    e.stopPropagation()
    openDetail(item.uid)
  }

  return (
    <div className={`frame-row ${isDragging ? 'dragging' : ''}`}>
      <div className="frame-line" onClick={open} title="click for detail">
        <button
          className="chk"
          aria-label="mark done"
          onClick={(e) => {
            e.stopPropagation()
            done.mutate(item.uid)
          }}
        />
        <span
          ref={setNodeRef}
          className={`frame-title ${item.focus ? 'focused' : ''}`}
          {...listeners}
          {...attributes}
          title="click for detail · drag onto the timeline to schedule"
          onClick={open}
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
    </div>
  )
}

export function Frame() {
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
          <FrameRow key={it.uid} item={it} />
        ))}
      </div>
      <div className="frame-hint">drag a title onto the timeline to schedule it</div>
    </aside>
  )
}
