import { useEffect, useMemo, useState } from 'react'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DayView } from './components/DayView.js'
import { Frame } from './components/Frame.js'
import { ItemDetail } from './components/ItemDetail.js'
import { ReviewView } from './components/ReviewView.js'
import { SearchBar } from './components/SearchBar.js'
import { useMediaQuery, useTadaMutation } from './hooks.js'
import { api } from './lib/api.js'
import { setDetailHandler } from './lib/detail.js'
import { addDays, dayWindow, labelDate, labelDateShort, todayLocal } from './lib/time.js'
import { setToastHandler } from './lib/toast.js'

const queryClient = new QueryClient()

type Tab = 'day' | 'review'

const DAYS_KEY = 'tada.days'
function loadDaysPref(): number {
  const v = Number(localStorage.getItem(DAYS_KEY))
  return v === 2 || v === 3 ? v : 1
}

/** Below the phone breakpoint the multi-day toggle disappears and the view is single-day. */
const NARROW_QUERY = '(max-width: 720px)'

function Shell() {
  const [date, setDate] = useState(todayLocal)
  const [daysPref, setDaysPrefState] = useState(loadDaysPref)
  const [tab, setTab] = useState<Tab>('day')
  const [toast, setToast] = useState<string | null>(null)
  const [dragging, setDragging] = useState<{ title: string } | null>(null)
  const [detailUid, setDetailUid] = useState<string | null>(null)

  const narrow = useMediaQuery(NARROW_QUERY)
  const dayCount = narrow ? 1 : daysPref
  const setDaysPref = (n: number) => {
    localStorage.setItem(DAYS_KEY, String(n))
    setDaysPrefState(n)
  }
  const dates = useMemo(() => dayWindow(date, dayCount), [date, dayCount])

  useEffect(() => {
    setToastHandler((msg) => {
      setToast(msg)
      setTimeout(() => setToast(null), 4000)
    })
    setDetailHandler(setDetailUid)
  }, [])

  const schedule = useTadaMutation((input: { ref: string; when: string }) => api.schedule(input.ref, input.when))

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  const onDragStart = (e: DragStartEvent) => {
    const data = e.active.data.current as { title?: string } | undefined
    if (data?.title) setDragging({ title: data.title })
  }
  const onDragEnd = (e: DragEndEvent) => {
    setDragging(null)
    const uid = (e.active.data.current as { uid?: string } | undefined)?.uid
    const slot = e.over?.data.current as { date?: string; hour?: number } | undefined
    if (uid && slot?.date && typeof slot.hour === 'number') {
      const hh = String(slot.hour).padStart(2, '0')
      schedule.mutate({ ref: uid, when: `${slot.date}T${hh}:00` })
    }
  }

  const showDateNav = true

  return (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <header className="topbar">
        <span className="brand">tada</span>
        {showDateNav && (
          <span className="datenav">
            <button aria-label="previous day" onClick={() => setDate(addDays(date, -1))}>
              ◀
            </button>
            <button
              className={`today-btn ${date === todayLocal() ? 'is-today' : ''}`}
              onClick={() => setDate(todayLocal())}
              title={dayCount > 1 ? `${dates[0]} … ${dates[dates.length - 1]}` : date}
            >
              {dayCount > 1 ? `${labelDate(date)} – ${labelDateShort(dates[dates.length - 1])}` : labelDate(date)}
            </button>
            <button aria-label="next day" onClick={() => setDate(addDays(date, 1))}>
              ▶
            </button>
            <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="pick date" />
            {tab === 'day' && !narrow && (
              <span className="daycount" role="group" aria-label="days shown at once">
                {[1, 2, 3].map((n) => (
                  <button key={n} className={dayCount === n ? 'active' : ''} aria-pressed={dayCount === n} onClick={() => setDaysPref(n)}>
                    {n}d
                  </button>
                ))}
              </span>
            )}
          </span>
        )}
        <SearchBar onGoDay={(d) => { setDate(d); setTab('day') }} />
        <nav className="tabs">
          {(['day', 'review'] as Tab[]).map((t) => (
            <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </nav>
      </header>

      <div className="main">
        <section className="content">
          {tab === 'day' && <DayView dates={dates} />}
          {tab === 'review' && <ReviewView date={date} />}
        </section>
        <Frame />
      </div>

      <DragOverlay dropAnimation={null}>
        {dragging && <span className="drag-ghost">{dragging.title}</span>}
      </DragOverlay>

      {toast && <div className="toast">{toast}</div>}
      {detailUid && <ItemDetail uid={detailUid} dates={dates} onClose={() => setDetailUid(null)} />}
    </DndContext>
  )
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Shell />
    </QueryClientProvider>
  )
}
