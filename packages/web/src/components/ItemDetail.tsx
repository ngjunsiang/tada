import { useEffect, useState } from 'react'
import type { Item } from '@tada/core'
import { useShow, useTadaMutation } from '../hooks.js'
import { api } from '../lib/api.js'

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="meta-row">
      <span className="meta-label">{label}</span>
      <span className="meta-value">{children}</span>
    </div>
  )
}

function detailMeta(item: Item) {
  const rows: [string, React.ReactNode][] = []
  if (item.recurrenceRule) rows.push(['repeats', <code key="rr">{item.recurrenceRule}</code>])
  if (item.start) rows.push(['scheduled', `${item.start} · ${item.duration ?? 'PT1H'}`])
  if (item.completedAt) rows.push(['completed', item.completedAt])
  if (item.appearAfter) rows.push(['hidden until', item.appearAfter])
  if (item.recurrenceOf) rows.push(['occurrence of', <code key="ro">{item.recurrenceOf}</code>])
  rows.push(['created', item.createdAt])
  rows.push(['updated', item.updatedAt])
  rows.push(['zone', item.timeZone])
  return rows
}

export function ItemDetail({ uid, onClose }: { uid: string; onClose: () => void }) {
  const q = useShow(uid)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const cancel = useTadaMutation((ref: string) => api.cancel(ref), 'removed from frame — kept in history as cancelled')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const item = q.data?.item
  const isTemplate = q.data?.isTemplate

  return (
    <div className="overlay" onClick={onClose} role="presentation">
      <div className="dialog" role="dialog" aria-label="item detail" onClick={(e) => e.stopPropagation()}>
        {q.isLoading && <div className="loading">loading…</div>}
        {q.isError && <div className="error-line">{String(q.error)}</div>}
        {item && (
          <>
            <header className="dialog-head">
              <span className="chip">{item.kind}</span>
              {isTemplate && <span className="chip series-chip">↻ series template</span>}
              {item.status === 'cancelled' && <span className="chip cancelled-chip">cancelled</span>}
              {item.completedAt && <span className="chip done-chip">done</span>}
              {item.focus && <span className="chip focus-chip">★ focus</span>}
              <button className="mini dialog-close" aria-label="close" onClick={onClose}>
                ×
              </button>
            </header>

            <h2 className="dialog-title">{item.title}</h2>

            {item.tags.length > 0 && (
              <div className="dialog-tags">
                {item.tags.map((t) => (
                  <span key={t} className="tag">#{t}</span>
                ))}
              </div>
            )}

            <div className="dialog-meta">
              {detailMeta(item).map(([label, value]) => (
                <Meta key={label} label={label}>{value}</Meta>
              ))}
            </div>

            {item.recoveries.length > 0 && (
              <div className="dialog-section">
                <h4>floated after midnight</h4>
                {item.recoveries.map((r, i) => (
                  <div key={i} className="meta-row">
                    <span className="meta-label">↩ was</span>
                    <span className="meta-value">{r.date} {r.scheduledStart.slice(11, 16)}</span>
                  </div>
                ))}
              </div>
            )}

            {item.reschedules.length > 0 && (
              <div className="dialog-section">
                <h4>moved</h4>
                {item.reschedules.map((r, i) => (
                  <div key={i} className="meta-row">
                    <span className="meta-label">→</span>
                    <span className="meta-value">{r.from.slice(11, 16)} → {r.to} (at {r.at})</span>
                  </div>
                ))}
              </div>
            )}

            {item.notes ? (
              <div className="dialog-section">
                <h4>notes</h4>
                <div className="notes">{item.notes}</div>
              </div>
            ) : (
              <div className="dialog-section">
                <div className="empty">no notes</div>
              </div>
            )}

            <div className="dialog-uid">
              <code>{item.uid}</code>
              {!q.data?.isTemplate && !item.completedAt && item.status !== 'cancelled' && (
                <span className="dialog-actions">
                  {confirmRemove ? (
                    <button
                      className="mini"
                      onClick={() => {
                        cancel.mutate(item.uid)
                        setConfirmRemove(false)
                      }}
                    >
                      really remove
                    </button>
                  ) : (
                    <button className="mini" onClick={() => setConfirmRemove(true)}>
                      remove from frame
                    </button>
                  )}
                </span>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
