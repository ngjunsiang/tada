import { useEffect, useRef, useState } from 'react'
import type { SearchHit } from '@tada/core'
import { Button, Chip, Input } from './ui/index.js'
import { useSearch } from '../hooks.js'
import { openDetail } from '../lib/detail.js'
import { hhmm } from '../lib/time.js'

function Hit({
  hit,
  onGoDay,
  onClose,
}: {
  hit: SearchHit
  onGoDay: (date: string) => void
  onClose?: () => void
}) {
  // §10.57: snapshot hits speak for their entry — a cancelled decision gets
  // the ✗ and says so, never the finished-work ✓
  const cancelledEntry = hit.entry?.outcome === 'cancelled'
  const sourceLabel = hit.source === 'series' ? '↻ series' : hit.source === 'snapshot' ? `${cancelledEntry ? '✗' : '✓'} ${hit.date}` : '• item'
  const it = hit.item
  const when = it
    ? it.completedAt
      ? `done ${it.completedAt.slice(0, 10)} ${hhmm(it.completedAt)}`
      : it.start
        ? hit.source === 'series'
          ? `from ${it.start.slice(0, 10)}`
          : `${it.start.slice(0, 10)} ${hhmm(it.start)}`
        : it.status === 'cancelled' ? 'cancelled' : 'floating'
    : ((cancelledEntry ? `cancelled ${hit.date}` : hit.date) ?? '')
  const day = (it ? (it.completedAt ?? it.start)?.slice(0, 10) : hit.date) ?? undefined
  return (
    <div className="search-hit">
      <span className={`src src-${hit.source}`}>{sourceLabel}</span>
      <span
        className={`hit-title clickable ${it?.status === 'cancelled' ? 'strike' : ''}`}
        onClick={() => {
          openDetail(hit.uid)
          onClose?.()
        }}
        title="click for detail"
      >
        {hit.title}
      </span>
      {when && <span className="hit-when">{when}</span>}
      {day && (
        <Button
          size="sm"
          onClick={() => {
            onGoDay(day)
            onClose?.()
          }}
        >
          view day
        </Button>
      )}
    </div>
  )
}

/**
 * Live title/notes/tags search. Two skins:
 *  - `bar` (default): the topbar's middle column, results in a dropdown
 *    under the field (desktop/narrow).
 *  - `sheet` (§10.47): inside the phone hamburger menu — the field is
 *    focused on open, results flow in place under it, and `onClose` fires
 *    when the user commits to a hit or Escapes an empty field, so the
 *    menu can put itself away.
 */
export function SearchBar({
  onGoDay,
  variant = 'bar',
  onClose,
}: {
  onGoDay: (date: string) => void
  variant?: 'bar' | 'sheet'
  onClose?: () => void
}) {
  const sheet = variant === 'sheet'
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const t = setTimeout(() => setQuery(input.trim()), 250)
    return () => clearTimeout(t)
  }, [input])

  // close on click-outside while the dropdown is open (bar skin only — the
  // sheet skin is the MenuButton's click-outside territory)
  useEffect(() => {
    if (!open || sheet) return
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open, sheet])

  // the sheet opens from a ☰ tap: put the cursor straight in the field
  useEffect(() => {
    if (sheet) inputRef.current?.focus()
  }, [sheet])

  const search = useSearch(query)
  const hits = search.data?.hits ?? []

  const goDay = (date: string) => {
    onGoDay(date)
    setOpen(false)
    onClose?.()
  }

  const groups: [string, SearchHit[]][] = [
    ['items', hits.filter((h) => h.source === 'item')],
    ['series', hits.filter((h) => h.source === 'series')],
    ['snapshots', hits.filter((h) => h.source === 'snapshot')],
  ]

  const showResults = query.trim().length >= 2 && (sheet || open)

  return (
    <div className="searchbar" ref={boxRef}>
      <Input
        ref={inputRef}
        type="search"
        placeholder="search titles, notes, tags…"
        aria-label="search"
        value={input}
        onChange={(e) => {
          setInput(e.target.value)
          if (!sheet) setOpen(true)
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return
          if (sheet) {
            // two-step like the bar: first Escape empties, second puts the menu away
            if (input) setInput('')
            else onClose?.()
          } else {
            setInput('')
            setOpen(false)
            inputRef.current?.blur()
          }
        }}
      />
      {showResults && (
        <div className={`search-drop${sheet ? ' search-drop--sheet' : ''}`}>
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
                  <Hit key={`${h.source}-${h.uid}-${h.date ?? ''}`} hit={h} onGoDay={goDay} onClose={onClose} />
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
