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
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { Button, Tab } from './components/ui/index.js'
import { AddFloating } from './components/AddFloating.js'
import { ItemDetail } from './components/ItemDetail.js'
import { MenuButton } from './components/MenuButton.js'
import { PushButton } from './components/PushButton.js'
import { ReviewView } from './components/ReviewView.js'
import { SearchBar } from './components/SearchBar.js'
import { SyncButton } from './components/SyncButton.js'
import { ThemeToggle } from './components/ThemeToggle.js'
import { TimelineView } from './components/TimelineView.js'
import { useMediaQuery, useTadaMutation, useToday } from './hooks.js'
import { api } from './lib/api.js'
import { openDetail, setDetailHandler } from './lib/detail.js'
import { setAddHandler, wireLaunches } from './lib/launch.js'
import { setPickHandler, type PickRequest } from './lib/pick.js'
import { ACCESS_LOGIN_URL, setSessionExpiredHandler } from './lib/session.js'
import { initTheme } from './lib/theme.js'
import { watchStoreEvents } from './lib/live.js'
import { watchTray } from './lib/tray.js'
import { reloadIntoUpdate, setUpdateHandler, watchForAppUpdates } from './lib/update.js'
import { reportError, reportInfo, setToastHandler } from './lib/toast.js'

const queryClient = new QueryClient()

/** The right side panel is a small stack: review can sit under a detail card. */
type Panel = { type: 'review' } | { type: 'detail'; uid: string } | { type: 'add'; seed?: string }

/** Below this width the side panel becomes a full-screen overlay instead. */
const PANEL_QUERY = '(min-width: 901px)'

function Shell() {
  const [stack, setStack] = useState<Panel[]>([])
  const [toast, setToast] = useState<string | null>(null)
  const [dragging, setDragging] = useState<{ title: string } | null>(null)
  const [goDay, setGoDay] = useState<{ date: string; nonce: number } | null>(null)
  /** follow-on pick mode (§10.35): non-null = timeline title-clicks pick the
   *  link's other end; the panel stack is cleared so the timeline is the view */
  const [pick, setPick] = useState<PickRequest | null>(null)
  /** Cloudflare Access session died (§10.36): raise the re-auth banner */
  const [authDead, setAuthDead] = useState(false)
  /** a newer build is deployed than this page runs (§10.44): quiet banner */
  const [updateReady, setUpdateReady] = useState(false)
  const topbarRef = useRef<HTMLElement>(null)
  const qc = useQueryClient()

  const wide = useMediaQuery(PANEL_QUERY)
  /** below 720px (the phone breakpoint) search leaves the bar for the ☰ menu */
  const phone = useMediaQuery('(max-width: 720px)')
  const today = useToday()

  // theme (§7.6): apply the persisted choice + follow system flips while auto
  useEffect(initTheme, [])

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
    setPickHandler((req) => {
      setStack([]) // pick happens on the timeline, not over a card
      setPick(req)
    })
    setSessionExpiredHandler(() => setAuthDead(true))
    // launcher deep link (§10.39) + share target (§10.43): one add card at a
    // time — already open ⇒ keep it rather than stacking another. A bare
    // re-tap leaves the draft untouched; a share (text given) swaps it in.
    setAddHandler((text) =>
      setStack((s) => {
        if (s.some((p) => p.type === 'add')) {
          return text === undefined ? s : s.map((p) => (p.type === 'add' ? { ...p, seed: text } : p))
        }
        return [...s, { type: 'add', seed: text }]
      }),
    )
    setUpdateHandler(() => setUpdateReady(true))
    wireLaunches()
    const stopTray = watchTray()
    const stopUpdates = watchForAppUpdates()
    const stopLive = watchStoreEvents(qc)
    return () => {
      stopTray()
      stopUpdates()
      stopLive()
    }
  }, [])

  const schedule = useTadaMutation((input: { ref: string; when: string }) => api.schedule(input.ref, input.when))
  const unschedule = useTadaMutation((ref: string) => api.unschedule(ref), 'unscheduled — back in the floating frame')

  // a pick lands the link (core rejects self/cycle/replace with a conflict —
  // reported as a toast, pick mode stays off) and reopens the initiating card
  // so the new link is visible where the action started
  const onPick = async (uid: string, title: string) => {
    if (!pick) return
    if (uid === pick.fixedUid) {
      reportInfo('that is this item — pick another, or cancel')
      return
    }
    const [succ, succTitle, pred, predTitle] =
      pick.direction === 'predecessor'
        ? ([pick.fixedUid, pick.fixedTitle, uid, title] as const)
        : ([uid, title, pick.fixedUid, pick.fixedTitle] as const)
    setPick(null)
    try {
      await api.followon({ ref: succ, after: pred })
      qc.invalidateQueries()
      reportInfo(`linked — ${succTitle} follows ${predTitle}`)
      openDetail(succ)
    } catch (e) {
      reportError(e)
    }
  }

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

  // Escape unwinds the panel stack one card at a time — but never while typing
  // in a field, and pick mode is cancelled first (it sits above the stack,
  // which is empty while picking anyway)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (pick) {
        setPick(null)
        return
      }
      setStack((s) => s.slice(0, -1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pick])

  const closePanel = () => setStack((s) => s.slice(0, -1))
  const toggleReview = () =>
    setStack((s) => (s.some((p) => p.type === 'review') ? [] : [...s, { type: 'review' }]))

  const panel = stack[stack.length - 1] ?? null
  const reviewOpen = stack.some((p) => p.type === 'review')
  const jumpToDay = (date: string) => setGoDay({ date, nonce: Date.now() })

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
      {panel?.type === 'add' && <AddFloating variant="panel" seed={panel.seed} onClose={closePanel} />}
    </>
  )

  return (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragging(null)}>
      <header className="topbar" ref={topbarRef}>
        <div className="topbar-left">
          <span className="brand">tada</span>
          <PushButton onToast={showToast} />
          <SyncButton onToast={showToast} />
          <ThemeToggle />
        </div>
        {/* phone (§10.47): the middle search track sits empty — search lives
            in the ☰ menu; the timeline still consumes goDay through jumpToDay */}
        {phone ? null : <SearchBar onGoDay={jumpToDay} />}
        <nav className="tabs">
          <Tab active={reviewOpen} onClick={toggleReview}>
            review
          </Tab>
          {phone && <MenuButton onGoDay={jumpToDay} />}
        </nav>
      </header>

      <div className="tl-layout">
        <div className="tl-main">
          <TimelineView goDay={goDay} pick={pick} onPick={onPick} />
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

      {stack.length > 0 && !wide && panel?.type === 'add' && (
        <AddFloating seed={panel.seed} onClose={closePanel} />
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

      {pick && (
        <div className="pick-banner" role="status">
          <span className="pick-banner-text">
            {pick.direction === 'predecessor'
              ? `pick what "${pick.fixedTitle}" follows on from`
              : `pick an item to follow on from "${pick.fixedTitle}"`}
          </span>
          <Button size="sm" onClick={() => setPick(null)}>
            cancel
          </Button>
        </div>
      )}

      {authDead && (
        <div className="pick-banner auth-banner" role="alert">
          <span className="pick-banner-text">tada session expired — log in again to keep going</span>
          <Button variant="primary" size="sm" onClick={() => window.location.assign(ACCESS_LOGIN_URL)}>
            log in
          </Button>
        </div>
      )}

      {updateReady && (
        <div className="pick-banner update-banner" role="status">
          <span className="pick-banner-text">new version deployed</span>
          <Button variant="primary" size="sm" onClick={reloadIntoUpdate}>
            reload
          </Button>
          <Button size="sm" square aria-label="dismiss update notice" onClick={() => setUpdateReady(false)}>
            ×
          </Button>
        </div>
      )}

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
