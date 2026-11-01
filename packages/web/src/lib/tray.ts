/** Foreground tray reconciliation (§10.50): Web Push is best-effort — OEM
 *  battery management can hold a retract push past its TTL or drop it
 *  outright (2026-11-01: three server-verified sends, the tray never moved,
 *  manual swipe required) — so whenever this page runs, it closes the gap
 *  itself: enumerate the context's toasts, ask the server which tags no
 *  longer name a live reminder, close those. Stateless by design: the tray
 *  is the client-side queue, the server is the truth, and a context the
 *  pushes never reached reconciles on its first load like any other. */

export async function reconcileTray(): Promise<void> {
  const sw = navigator.serviceWorker
  if (!sw) return
  const reg = await sw.getRegistration()
  if (!reg) return
  const notes = await reg.getNotifications()
  const tags = [...new Set(notes.map((n) => n.tag).filter(Boolean))]
  if (tags.length === 0) return
  try {
    const res = await fetch('/notify/stale', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tags }),
    })
    if (!res.ok) return
    const { stale } = (await res.json()) as { stale?: string[] }
    const gone = new Set(stale ?? [])
    for (const n of notes) if (gone.has(n.tag)) n.close()
  } catch {
    /* offline or dead session — the next visible moment asks again */
  }
}

/** Triggers: page load and every return to visibility (App effect
 *  convention — returns the cleanup). */
export function watchTray(): () => void {
  void reconcileTray()
  const onVisible = () => {
    if (document.visibilityState === 'visible') void reconcileTray()
  }
  document.addEventListener('visibilitychange', onVisible)
  return () => document.removeEventListener('visibilitychange', onVisible)
}
