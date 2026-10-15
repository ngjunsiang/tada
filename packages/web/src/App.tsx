import { useEffect, useRef, useState } from 'react'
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
import { Button, Tab } from './components/ui/index.js'
import { ItemDetail } from './components/ItemDetail.js'
import { PushButton } from './components/PushButton.js'
import { ReviewView } from './components/ReviewView.js'
import { SearchBar } from './components/SearchBar.js'
import { SyncButton } from './components/SyncButton.js'
import { TimelineView } from './components/TimelineView.js'
import { useMediaQuery, useTadaMutation, useToday } from './hooks.js'
import { api } from './lib/api.js'
import { setDetailHandler } from './lib/detail.js'
import { setToastHandler } from './lib/toast.js'

const queryClient = new QueryClient()

/** The right side panel is a small stack: review can sit under a detail card. */
type Panel = { type: 'review' } | { type: 'detail'; uid: string }

/** Below this width the side panel becomes a full-screen overlay instead. */
const PANEL_QUERY = '(min-width: 901px)'

function Shell() {
  const [stack, setStack] = useState<Panel[]>([])
  const [toast, setToast] = useState<string | null>(null)
  const [dragging, setDragging] = useState<{ title: string } | null>(null)
  const [centerSignal, setCenterSignal] = useState(0)
  const [goDay, setGoDay] = useState<{ date: string; nonce: number } | null>(null)
  const topbarRef = useRef<HTMLElement>(null)

  const wide = useMediaQuery(PANEL_QUERY)
  const today = useToday()

  // The phone topbar is pinned, so sticky day heads and scroll targets must
  // clear its height — published as --topbar-h wherever the bar resizes
  // (wrapping, safe-area insets, font zoom).
  useEffect(() => {
    const el = topbarRef.current
    if (!el) return
    const set = () => document.documentElement.style.setProperty('--topbar-h', `${el.offsetHeight}px`)
    set()
    const ro = new ResizeObserver(set)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const showToast = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(null), 4000)
  }

  useEffect(() => {
    setToastHandler(showToast)
    setDetailHandler((uid) => setStack((s) => [...s, { type: 'detail', uid }]))
  }, [])

  const schedule = useTadaMutation((input: { ref: string; when: string }) => api.schedule(input.ref, input.when))
  const unschedule = useTadaMutation((ref: string) => api.unschedule(ref), 'unscheduled — back in the floating frame')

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

  // Escape unwinds the panel stack one card at a time — but never while typing in a field
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      setStack((s) => s.slice(0, -1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const closePanel = () => setStack((s) => s.slice(0, -1))
  const toggleReview = () =>
    setStack((s) => (s.some((p) => p.type === 'review') ? [] : [...s, { type: 'review' }]))

  const panel = stack[stack.length - 1] ?? null
  const reviewOpen = stack.some((p) => p.type === 'review')

  const sideBody = (
    <>
      {reviewOpen && (
        <div className="tl-side-review">
          <div className="tl-side-head">
            <span className="tl-side-title">review — {today}</span>
            <Button size="sm" square aria-label="close review" onClick={toggleReview}>
              ×
            </Button>
          </div>
          <ReviewView date={today} embedded />
        </div>
      )}
      {panel?.type === 'detail' && (
        <ItemDetail uid={panel.uid} variant="panel" dates={[today]} onClose={closePanel} />
      )}
    </>
  )

  return (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <header className="topbar" ref={topbarRef}>
        <div className="topbar-left">
          <span className="brand">tada</span>
          <Button size="sm" onClick={() => setCenterSignal((n) => n + 1)} title="scroll back to now">
            ⊙ now
          </Button>
          <PushButton onToast={showToast} />
          <SyncButton onToast={showToast} />
        </div>
        <SearchBar onGoDay={(d) => setGoDay({ date: d, nonce: Date.now() })} />
        <nav className="tabs">
          <Tab active={reviewOpen} onClick={toggleReview}>
            review
          </Tab>
        </nav>
      </header>

      <div className="tl-layout">
        <div className="tl-main">
          <TimelineView centerSignal={centerSignal} goDay={goDay} />
        </div>
        {stack.length > 0 && wide && (
          <aside className="tl-side" aria-label="detail panel">
            {sideBody}
          </aside>
        )}
      </div>

      {stack.length > 0 && !wide && panel?.type === 'detail' && (
        <ItemDetail uid={panel.uid} dates={[today]} onClose={closePanel} />
      )}

      {stack.length > 0 && !wide && panel?.type === 'review' && (
        <div className="tl-side narrow" role="dialog" aria-label="review">
          <div className="tl-side-head">
            <span className="tl-side-title">review — {today}</span>
            <Button size="sm" aria-label="close review" onClick={closePanel}>
              × close
            </Button>
          </div>
          <ReviewView date={today} embedded />
        </div>
      )}

      <DragOverlay dropAnimation={null}>
        {dragging && <span className="drag-ghost">{dragging.title}</span>}
      </DragOverlay>

      {toast && <div className="toast">{toast}</div>}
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
