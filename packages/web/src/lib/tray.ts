/** Foreground tray reconciliation (§10.50): Web Push is best-effort — OEM
 *  battery management can hold a retract push past its TTL or drop it
 *  outright (2026-11-01: three server-verified sends, the tray never moved,
 *  manual swipe required) — so whenever this page runs, it closes the gap
 *  itself: enumerate the context's toasts, ask the server which tags no
 *  longer name a live reminder, close those. Stateless by design: the tray
 *  is the client-side queue, the server is the truth, and a context the
 *  pushes never reached reconciles on its first load like any other.
 *
 *  The ask is unconditional (§10.51 epilogue): the §10.50 build skipped it
 *  whenever enumeration came back empty, and the phone's 2026-11-02 17:26
 *  load went entirely unlogged — silent in both directions. Now every run
 *  reports what it saw (registration, enumeration size, enumeration error)
 *  into the journal, so the lane's next silent failure names itself.
 *
 *  Electron runtime: a clean no-op — desktop notifications live in the main
 *  process and the main process retracts its own notifications directly; the
 *  renderer never touches HTTP /notify/stale. */
import { isElectronRuntime } from './electron-bridge.js'
import { isWebappMode } from './base.js'

export async function reconcileTray(): Promise<void> {
  if (isElectronRuntime()) return
  if (isWebappMode()) return // the companion has no reminder push to reconcile
  const sw = navigator.serviceWorker
  if (!sw) return
  let reg: ServiceWorkerRegistration | null = null
  let notes: Notification[] = []
  let failure = ''
  try {
    reg = (await sw.getRegistration()) ?? null
    if (reg) notes = await reg.getNotifications()
  } catch (e) {
    failure = (e as Error).message
  }
  const tags = [...new Set(notes.map((n) => n.tag).filter(Boolean))]
  try {
    const res = await fetch('/notify/stale', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tags, diag: { reg: Boolean(reg), notes: notes.length, error: failure } }),
    })
    if (!res.ok) return
    const { stale } = (await res.json()) as { stale?: string[] }
    const gone = new Set(stale ?? [])
    for (const n of notes) {
      if (!gone.has(n.tag)) continue
      try {
        n.close()
      } catch {
        /* the tray keeps it; the sweep's retry ladder still owns the slot */
      }
    }
  } catch {
    /* offline or dead session — the next visible moment asks again */
  }
}

/** Triggers: page load and every return to visibility (App effect
 *  convention — returns the cleanup). */
export function watchTray(): () => void {
  if (isElectronRuntime()) return () => {}
  if (isWebappMode()) return () => {}
  void reconcileTray()
  const onVisible = () => {
    if (document.visibilityState === 'visible') void reconcileTray()
  }
  document.addEventListener('visibilitychange', onVisible)
  return () => document.removeEventListener('visibilitychange', onVisible)
}
