import { Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { Button, Tab } from './components/ui/index.js'
import { AddFloating } from './components/AddFloating.js'
import { ErrorBoundary } from './components/ErrorBoundary.js'
import { LoginPanel } from './components/LoginPanel.js'
import { MenuButton } from './components/MenuButton.js'
import { PlatformPanel, PlatformStatus } from './components/PlatformPanel.js'
import { PushButton } from './components/PushButton.js'
import { ReviewView } from './components/ReviewView.js'
import { SearchBar } from './components/SearchBar.js'
import { SyncButton } from './components/SyncButton.js'
import { SyncStatusChip } from './components/SyncStatusChip.js'
import { ThemeToggle } from './components/ThemeToggle.js'
import { useMediaQuery, useLocalStoreVersion, useToday } from './hooks.js'
import { isWebappMode } from './lib/base.js'
import { pullCompanion } from './lib/companion.js'
import { setConfirmBlockedHandler, type BlockedDoneRequest } from './lib/confirm.js'
import { isElectronRuntime } from './lib/electron-bridge.js'
import { openDetail, setDetailHandler } from './lib/detail.js'
import { setAddHandler, wireLaunches, type LaunchAction } from './lib/launch.js'
import { setPickHandler, type PickRequest } from './lib/pick.js'
import { setSessionExpiredHandler, ACCESS_LOGIN_URL } from './lib/session.js'
import { initTheme } from './lib/theme.js'
import { watchStoreEvents } from './lib/live.js'
import { bindQueryClient, getSyncState, queueMutation, subscribeSyncState, triggerFlush, wireSyncTriggers } from './lib/sync-engine.js'
import { localStore } from './lib/sync-store.js'
import { watchTray } from './lib/tray.js'
import { reloadIntoUpdate, setUpdateHandler, watchForAppUpdates } from './lib/update.js'
import { reportError, reportInfo, setToastHandler } from './lib/toast.js'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Offline-first: reads resolve from the local replica; the network is
      // only the sync channel, never a read dependency.
      networkMode: 'always',
      retry: false,
    },
    mutations: {
      // The persistent outbox owns durability — mutations apply locally and
      // queue; React Query must never pause them waiting for the network.
      networkMode: 'always',
      retry: false,
    },
  },
})
bindQueryClient(queryClient)

/** §10.70 code-split: the timeline (+ its dnd-kit drag machinery) is the only
 *  heavy, non-capture surface — an /add or /i/<ref> landing parses just the
 *  shell around its card and streams the timeline in behind it. */
const TimelineView = lazy(() => import('./components/TimelineView.js').then((m) => ({ default: m.TimelineView })))
const ItemDetail = lazy(() => import('./components/ItemDetail.js').then((m) => ({ default: m.ItemDetail })))

/** The right side panel is a small stack: review can sit under a detail card. */
type Panel = { type: 'review' } | { type: 'detail'; uid: string } | { type: 'add'; seed?: string }

/** Below this width the side panel becomes a full-screen overlay instead. */
const PANEL_QUERY = '(min-width: 901px)'

/** §10.70: the deep-link launch is consumed before the first render (main.tsx
 *  passes it in) so the card is in the initial commit — no second-commit pop-in after paint. */
function panelsFromLaunch(a: LaunchAction | null): Panel[] {
  if (!a) return []
  if (a.view === 'add-floating') return [{ type: 'add', seed: a.text }]
  return [{ type: 'detail', uid: a.ref }]
}

function Shell({ initialLaunch }: { initialLaunch: LaunchAction | null }) {
  const [stack, setStack] = useState<Panel[]>(() => panelsFromLaunch(initialLaunch))
  const [toast, setToast] = useState<string | null>(null)
  const [goDay, setGoDay] = useState<{ date: string; nonce: number } | null>(null)
  /** follow-on pick mode (§10.35): non-null = timeline title-clicks pick the
   *  link's other end; the panel stack is cleared so the timeline is the view */
  const [pick, setPick] = useState<PickRequest | null>(null)
  /** Cloudflare Access session died (§10.36 → Layer 5) / companion BFF
   *  session dead: the banner now pairs with the SyncStatusChip —
   *  non-blocking, cached data stays readable, sign-in re-arms the lane. */
  const [authDead, setAuthDead] = useState(false)
  /** a newer build is deployed than this page runs (§10.44): quiet banner */
  const [updateReady, setUpdateReady] = useState(false)
  /** Slice C2: the platform status panel (Electron runtime only) */
  const [platformOpen, setPlatformOpen] = useState(false)
  const electron = isElectronRuntime()
  /** Companion webapp (slice 5.1b): read-only viewer over the platform BFF —
   *  no capture, no push, no TickTick lane, no SSE. */
  const webapp = isWebappMode()
  /** the offline-cache banner is dismissible per page view (it re-arms when
   *  the connection drops again after a successful load) */
  const [offlineDismissed, setOfflineDismissed] = useState(false)
  /** §10.74: the out-of-order done confirm — one small dialog above every
   *  panel; the awaiting mutation resolves on the user's pick */
  const [blockedDone, setBlockedDone] = useState<(BlockedDoneRequest & { resolve: (ok: boolean) => void }) | null>(null)
  const blockedDoneRef = useRef(blockedDone)
  blockedDoneRef.current = blockedDone
  const closeBlockedDone = (ok: boolean) =>
    setBlockedDone((cur) => {
      cur?.resolve(ok)
      return null
    })
  const topbarRef = useRef<HTMLElement>(null)
  const qc = useQueryClient()
  // replica readiness/revision subscription: re-render when sync lands
  useLocalStoreVersion()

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
    // §10.74: the blocked-done confirm renders above the panel stack
    setConfirmBlockedHandler(
      (req) =>
        new Promise<boolean>((resolve) => {
          setBlockedDone((cur) => {
            cur?.resolve(false) // a newer request replaces any open one
            return { ...req, resolve }
          })
        }),
    )
    setPickHandler((req) => {
      setStack([]) // pick happens on the timeline, not over a card
      setPick(req)
    })
    // Layer 5: auth expiry no longer redirects — the banner stays non-blocking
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
    wireLaunches(initialLaunch !== null)
    const stopTray = watchTray()
    const stopUpdates = watchForAppUpdates()
    // live store events (§10.68) are a legacy-serve lane: the companion has
    // no SSE on the platform origin — its refresh triggers are the pull
    const stopLive = webapp ? () => {} : watchStoreEvents(qc)
    const stopSync = wireSyncTriggers()
    return () => {
      stopTray()
      stopUpdates()
      stopLive()
      stopSync()
    }
  }, [webapp])

  // offline-first boot: hydrate the replica from IndexedDB (the companion's
  // cached /mg load), flush any ops left in the outbox by a previous session,
  // then delta-sync from the server (full snapshot on cold boot / epoch
  // change) — the flush pulls right after it empties the outbox; S3 keeps
  // pulls deferred while ops remain pending. Companion webapp: the /mg
  // inventory pull IS the sync (no outbox exists to flush).
  useEffect(() => {
    void localStore.ensureReady().then(() => {
      qc.invalidateQueries()
      if (webapp) void pullCompanion()
      else void triggerFlush()
    })
  }, [qc, webapp])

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
      // The pick flow is an online-only interaction (it needs the timeline's
      // full list to pick from) but it still rides the offline-safe queue.
      await queueMutation({ op: 'followon', args: { ref: succ, after: pred } })
      qc.invalidateQueries()
      reportInfo(`linked — ${succTitle} follows ${predTitle}`)
      openDetail(succ)
    } catch (e) {
      reportError(e)
    }
  }

  // Escape unwinds the panel stack one card at a time — but never while typing
  // in a field, and pick mode is cancelled first (it sits above the stack,
  // which is empty while picking anyway). The §10.74 confirm sits above even
  // that: it consumes the press and dismisses as cancel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (blockedDoneRef.current) {
        closeBlockedDone(false)
        return
      }
      if (pick) {
        setPick(null)
        return
      }
      setStack((s) => s.slice(0, -1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pick])

  // Float suppression (the --z-* scale in tokens.css): the "jump to now" pill
  // is an affordance over the timeline; while a blocking surface is up it is
  // either the wrong tap (pick mode: title-clicks mean "pick", not "jump") or
  // unreachable behind a scrim (a phone stack modal, the §10.74 confirm) —
  // and its translucent-backed float bleeds through anyway. One attribute on
  // <html> retires it (styles.css keys the rule); attribute-driven, no timers,
  // so it returns the instant the state clears. Wide layouts keep the pill:
  // there the stack renders as the inline side column, not blocking surfaces.
  useEffect(() => {
    const blocked = pick !== null || blockedDone !== null || (!wide && stack.length > 0)
    if (blocked) document.documentElement.setAttribute('data-float-hidden', '1')
    else document.documentElement.removeAttribute('data-float-hidden')
    return () => document.documentElement.removeAttribute('data-float-hidden')
  }, [pick, blockedDone, stack, wide])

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
        <Suspense fallback={null}>
          <ErrorBoundary label="item" onClose={closePanel}>
            <ItemDetail uid={panel.uid} variant="panel" dates={[today]} onClose={closePanel} />
          </ErrorBoundary>
        </Suspense>
      )}
      {panel?.type === 'add' && <AddFloating variant="panel" seed={panel.seed} onClose={closePanel} />}
    </>
  )

  return (
    <>
      <header className="topbar" ref={topbarRef}>
        <div className="topbar-left">
          <span className="brand">tada</span>
          {electron && <PlatformStatus onOpen={() => setPlatformOpen(true)} />}
          <SyncStatusChip />
          {/* the companion viewer has no push subscription and no TickTick
              lane (§5.3): those affordances exist only in PWA/Electron */}
          {!webapp && <PushButton onToast={showToast} />}
          {!webapp && <SyncButton onToast={showToast} />}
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
          <Suspense fallback={<div className="loading">loading…</div>}>
            <ErrorBoundary>
              <TimelineView goDay={goDay} pick={pick} onPick={onPick} />
            </ErrorBoundary>
          </Suspense>
        </div>
        {stack.length > 0 && wide && (
          <aside className="tl-side" aria-label="detail panel">
            {sideBody}
          </aside>
        )}
      </div>

      {stack.length > 0 && !wide && panel?.type === 'detail' && (
        <Suspense fallback={null}>
          {/* overlay skin: a crashed phone detail card must render as a real
              dialog above the float layer, never in-flow page-bottom content */}
          <ErrorBoundary label="item" overlay onClose={closePanel}>
            <ItemDetail uid={panel.uid} dates={[today]} onClose={closePanel} />
          </ErrorBoundary>
        </Suspense>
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

      {authDead && !webapp && (
        <div className="pick-banner auth-banner" role="alert">
          <span className="pick-banner-text">session expired — offline work is safe; sign in to sync</span>
          <Button variant="primary" size="sm" onClick={() => window.location.assign(ACCESS_LOGIN_URL)}>
            sign in
          </Button>
          <Button size="sm" square aria-label="dismiss session notice" onClick={() => setAuthDead(false)}>
            ×
          </Button>
        </div>
      )}

      {/* companion BFF session dead (slice 5.1b): same non-blocking posture,
          but the login surface is the in-app panel (POST /auth/session —
          never a redirect); signing in re-arms the /mg pull */}
      {authDead && webapp && (
        <div className="pick-banner auth-banner" role="alert">
          <span className="pick-banner-text">signed out — cached data is safe; sign in to refresh</span>
          <Button size="sm" square aria-label="dismiss sign-in panel" onClick={() => setAuthDead(false)}>
            ×
          </Button>
          <LoginPanel
            onSignedIn={() => {
              setAuthDead(false)
              void pullCompanion()
            }}
          />
        </div>
      )}

      {/* companion offline (§5.3 posture): the cached /mg load renders and a
          quiet banner says so — reconnect re-probes via the pull triggers */}
      {webapp && !authDead && <CompanionOfflineBanner onDismiss={() => setOfflineDismissed(true)} dismissed={offlineDismissed} />}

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

      {/* §10.74: completing a follow-on whose predecessor is still open asks
          first — one dialog, above every panel and overlay */}
      {blockedDone && (
        <div className="overlay overlay--confirm" onClick={() => closeBlockedDone(false)} role="presentation">
          <div
            className="detail-card confirm-card"
            role="dialog"
            aria-modal="true"
            aria-label="confirm out-of-order done"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="confirm-text">
              “{blockedDone.title}” follows “{blockedDone.predecessor}”, which isn’t done yet.
            </p>
            <p className="confirm-question">Mark it done anyway?</p>
            <div className="confirm-actions">
              <Button variant="primary" autoFocus onClick={() => closeBlockedDone(true)}>
                mark done anyway
              </Button>
              <Button onClick={() => closeBlockedDone(false)}>cancel</Button>
            </div>
          </div>
        </div>
      )}

      {electron && platformOpen && <PlatformPanel onClose={() => setPlatformOpen(false)} />}

      {toast && <div className="toast">{toast}</div>}
    </>
  )
}

export default function App({ initialLaunch = null }: { initialLaunch?: LaunchAction | null }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary label="tada">
        <Shell initialLaunch={initialLaunch} />
      </ErrorBoundary>
    </QueryClientProvider>
  )
}

/** The companion's offline banner (§5.3 read-cache posture): shown only in
 *  the webapp build while the platform is unreachable — the cached /mg load
 *  keeps rendering underneath, and reconnect re-probes through the pull
 *  triggers. PWA/Electron renders the SyncStatusChip instead (unchanged). */
function CompanionOfflineBanner({ dismissed, onDismiss }: { dismissed: boolean; onDismiss: () => void }) {
  const state = useSyncExternalStore(subscribeSyncState, getSyncState, getSyncState)
  if (state.syncStatus !== 'offline' || dismissed) return null
  return (
    <div className="pick-banner offline-banner" role="status">
      <span className="pick-banner-text">offline — showing the last synced data</span>
      <Button size="sm" square aria-label="dismiss offline notice" onClick={onDismiss}>
        ×
      </Button>
    </div>
  )
}
