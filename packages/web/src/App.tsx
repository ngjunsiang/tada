import { useEffect, useState } from 'react'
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
import { useTadaMutation } from './hooks.js'
import { api } from './lib/api.js'
import { setDetailHandler } from './lib/detail.js'
import { addDays, labelDate, todayLocal } from './lib/time.js'
import { setToastHandler } from './lib/toast.js'

const queryClient = new QueryClient()

type Tab = 'day' | 'review'

function Shell() {
  const [date, setDate] = useState(todayLocal)
  const [tab, setTab] = useState<Tab>('day')
  const [toast, setToast] = useState<string | null>(null)
  const [dragging, setDragging] = useState<{ title: string } | null>(null)
  const [detailUid, setDetailUid] = useState<string | null>(null)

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
            <button className={`today-btn ${date === todayLocal() ? 'is-today' : ''}`} onClick={() => setDate(todayLocal())}>
              {labelDate(date)}
            </button>
            <button aria-label="next day" onClick={() => setDate(addDays(date, 1))}>
              ▶
            </button>
            <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="pick date" />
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
          {tab === 'day' && <DayView date={date} />}
          {tab === 'review' && <ReviewView date={date} />}
        </section>
        <Frame date={date} />
      </div>

      <DragOverlay dropAnimation={null}>
        {dragging && <span className="drag-ghost">{dragging.title}</span>}
      </DragOverlay>

      {toast && <div className="toast">{toast}</div>}
      {detailUid && <ItemDetail uid={detailUid} onClose={() => setDetailUid(null)} />}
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
