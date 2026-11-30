/** Deep links (§10.39 launcher add view, §10.41 item URLs, §10.43 share
 *  target): a URL can ask the app to open a view. The manifest shortcut lands
 *  on `/add` (a plain path — the original `/?add=floating` query form still
 *  works), the Android share target GETs the same `/add` with the shared
 *  payload in `?text=` (text only by decision — title/url are unreliable on
 *  Android), and every item is addressable at `/i/<uid>` (relative path;
 *  absolute = origin + path), each delivered either as a real navigation
 *  (cold start, or a browser without launchQueue) or through the launchQueue
 *  when the app is already running. */
import { openDetail } from './detail.js'

declare global {
  interface Window {
    launchQueue?: { setConsumer(consumer: (params: { targetURL?: string }) => void): void }
  }
}

type AddHandler = (text?: string) => void

let handler: AddHandler | null = null

export function setAddHandler(h: AddHandler | null): void {
  handler = h
}

/** Open the add-floating view — idempotent: already open ⇒ no-op, so a second
 *  launcher tap neither clears the draft nor stacks another card. A share
 *  landing while it's open (text given) swaps the draft to the shared text;
 *  the bare form (launcher tap) never touches it. */
export function openAddFloating(text?: string): void {
  handler?.(text)
}

/** What does this URL ask the app to do? Unknown URLs (start_url, plain
 *  reloads, foreign deep links) return null. Relative hrefs resolve against
 *  the current origin; garbage resolves to null via the catch. The item ref
 *  is whatever `show` resolves — full uuid, unambiguous prefix, or a
 *  `<uid>@<start>` occurrence form — resolution errors surface in the card. */
export type LaunchAction = { view: 'add-floating'; text?: string } | { view: 'item'; ref: string }

export function launchAction(href: string): LaunchAction | null {
  try {
    const url = new URL(href, window.location.origin)
    const text = url.searchParams.get('text') ?? undefined
    if (url.searchParams.get('add') === 'floating') return { view: 'add-floating', text }
    if (url.pathname === '/add') return { view: 'add-floating', text }
    if (url.pathname.startsWith('/i/')) {
      const ref = decodeURIComponent(url.pathname.slice(3))
      if (ref !== '') return { view: 'item', ref }
    }
  } catch {
    /* not a URL — nothing to do */
  }
  return null
}

/** The item's canonical URL path (§10.41). Uids need no escaping; the ref
 *  slot stays raw so the `<uid>@<start>` form survives round-trips. */
export function itemPath(ref: string): string {
  return `/i/${ref}`
}

/** Absolute form for sharing outside the app: origin + path. */
export function itemHref(ref: string): string {
  return `${window.location.origin}${itemPath(ref)}`
}

/** Wire every launch source. launchQueue queues params until a consumer is
 *  set, so cold-start launches are not missed by late registration; the
 *  location check covers plain navigations the queue never sees (item links
 *  always arrive this way — only manifest shortcuts use the queue). The URL
 *  is sent back to `/` after handling so back and reload never re-trigger
 *  the view. With `preConsumed` (§10.70) the app already applied the location
 *  action in its initial state (card at first paint), so only launchQueue
 *  registration and the URL rewrite happen here. */
export function wireLaunches(preConsumed = false): void {
  window.launchQueue?.setConsumer((params) => {
    const action = launchAction(params.targetURL ?? '')
    if (action?.view === 'add-floating') openAddFloating(action.text)
  })
  if (!preConsumed) {
    const action = launchAction(window.location.href)
    if (!action) return
    if (action.view === 'add-floating') openAddFloating(action.text)
    else openDetail(action.ref)
  }
  window.history.replaceState(null, '', '/')
}
