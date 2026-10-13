import { useEffect, useRef, useState } from 'react'
import type { SearchHit } from '@tada/core'
import { Button, Chip, Input } from './ui/index.js'
import { useSearch } from '../hooks.js'
import { openDetail } from '../lib/detail.js'
import { hhmm } from '../lib/time.js'

function Hit({ hit, onGoDay }: { hit: SearchHit; onGoDay: (date: string) => void }) {
  const sourceLabel = hit.source === 'series' ? '↻ series' : hit.source === 'snapshot' ? `✓ ${hit.date}` : '• item'
  const it = hit.item
  const when = it
    ? it.completedAt
      ? `done ${it.completedAt.slice(0, 10)} ${hhmm(it.completedAt)}`
      : it.start
        ? hit.source === 'series'
          ? `from ${it.start.slice(0, 10)}`
          : `${it.start.slice(0, 10)} ${hhmm(it.start)}`
        : it.status === 'cancelled' ? 'cancelled' : 'floating'
    : (hit.date ?? '')
  const day = (it ? (it.completedAt ?? it.start)?.slice(0, 10) : hit.date) ?? undefined
  return (
    <div className="search-hit">
      <span className={`src src-${hit.source}`}>{sourceLabel}</span>
      <span className={`hit-title clickable ${it?.status === 'cancelled' ? 'strike' : ''}`} onClick={() => openDetail(hit.uid)} title="click for detail">
        {hit.title}
      </span>
      {when && <span className="hit-when">{when}</span>}
      {day && (
        <Button size="sm" onClick={() => onGoDay(day)}>
          view day
        </Button>
      )}
    </div>
  )
}

/** Inline topbar search: live results in a dropdown under the field. */
export function SearchBar({ onGoDay }: { onGoDay: (date: string) => void }) {
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const t = setTimeout(() => setQuery(input.trim()), 250)
    return () => clearTimeout(t)
  }, [input])

  // close on click-outside while the dropdown is open
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const search = useSearch(query)
  const hits = search.data?.hits ?? []

  const goDay = (date: string) => {
    onGoDay(date)
    setOpen(false)
  }

  const groups: [string, SearchHit[]][] = [
    ['items', hits.filter((h) => h.source === 'item')],
    ['series', hits.filter((h) => h.source === 'series')],
    ['snapshots', hits.filter((h) => h.source === 'snapshot')],
  ]

  return (
    <div className="searchbar" ref={boxRef}>
      <Input
        ref={inputRef}
        size="md"
        type="search"
        placeholder="search titles, notes, tags…"
        aria-label="search"
        value={input}
        onChange={(e) => {
          setInput(e.target.value)
          setOpen(true)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setInput('')
            setOpen(false)
            inputRef.current?.blur()
          }
        }}
      />
      {open && query.trim().length >= 2 && (
        <div className="search-drop">
          {search.isLoading && <div className="loading">searching…</div>}
          {search.isError && <div className="error-line">{String(search.error)}</div>}
          {search.data && hits.length === 0 && <div className="empty">no hits for {query}</div>}
          {groups.map(([label, rows]) =>
            rows.length === 0 ? null : (
              <section key={label}>
                <h4>
                  {label} <Chip count>{rows.length}</Chip>
                </h4>
                {rows.map((h) => (
                  <Hit key={`${h.source}-${h.uid}-${h.date ?? ''}`} hit={h} onGoDay={goDay} />
                ))}
              </section>
            ),
          )}
          {search.data && hits.length === 100 && <div className="hint">capped at 100 hits — narrow the query</div>}
        </div>
      )}
    </div>
  )
}
