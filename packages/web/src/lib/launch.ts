/** Launcher deep links (§10.39): the manifest shortcut lands on
 *  `/?add=floating`, delivered either as a real navigation (cold start, or a
 *  browser without launchQueue) or through the launchQueue when the app is
 *  already running — the manifest's launch_handler client_mode "focus-existing"
 *  hands the URL to the live app without reloading it, so a half-typed draft
 *  survives. */
declare global {
  interface Window {
    launchQueue?: { setConsumer(consumer: (params: { targetURL?: string }) => void): void }
  }
}

type AddHandler = () => void

let handler: AddHandler | null = null

export function setAddHandler(h: AddHandler | null): void {
  handler = h
}

/** Open the add-floating view — idempotent: already open ⇒ no-op, so a second
 *  launcher tap neither clears the draft nor stacks another card. */
export function openAddFloating(): void {
  handler?.()
}

/** What does this launch URL ask the app to do? Unknown URLs (start_url, plain
 *  reloads, foreign deep links) return null. Relative hrefs resolve against
 *  the current origin; garbage resolves to null via the catch. */
export function launchAction(href: string): 'add-floating' | null {
  try {
    const url = new URL(href, window.location.origin)
    if (url.searchParams.get('add') === 'floating') return 'add-floating'
  } catch {
    /* not a URL — nothing to do */
  }
  return null
}

/** Wire every launch source. launchQueue queues params until a consumer is
 *  set, so cold-start launches are not missed by late registration; the
 *  location check covers plain navigations the queue never sees. The query is
 *  stripped afterwards so back and reload never re-trigger the view. */
export function wireLaunches(): void {
  window.launchQueue?.setConsumer((params) => {
    if (launchAction(params.targetURL ?? '') === 'add-floating') openAddFloating()
  })
  if (launchAction(window.location.href) === 'add-floating') {
    openAddFloating()
    window.history.replaceState(null, '', window.location.pathname)
  }
}
