import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Source-level stand-ins for the reminder Done action (PRD §6.5): web tests
 *  can't run a real service worker handler, so — same approach as
 *  session.test.ts and topbar.test.tsx — these guard the invariants in the
 *  sw.js source. What they can't prove is the platform actually rendering the
 *  button (Firefox ≥152 does; Safari never will) or delivering the click —
 *  browser e2e owns that; verify there when the handler changes. */
const sw = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sw.js'),
  'utf8',
)

describe('reminder Done action (§6.5)', () => {
  it('reminders carry a Done action only when the payload has a ref', () => {
    expect(sw).toContain("const DONE_ACTION = [{ action: 'done', title: 'Done' }]")
    expect(sw).toContain('actions: data.ref ? DONE_ACTION : undefined')
    // the ref rides in notification data so the click handler can replay it
    expect(sw).toContain("data: { url: '/', ref: data.ref }")
  })

  it('notificationclick routes the done action to the worker-side done path', () => {
    expect(sw).toContain("if (event.action === 'done')")
    expect(sw).toContain('doneFromNotification(event.notification)')
  })

  it('done replays the app bridge: POST /cmd {"op":"done","args":{ref}}', () => {
    expect(sw).toContain("fetch('/cmd'")
    expect(sw).toContain("JSON.stringify({ op: 'done', args: { ref } })")
  })

  it('a failed tap never silently swallows an actionable reminder', () => {
    // closed only after a definite HTTP answer; network-level failure (offline
    // or the §10.36 dead-session 302) keeps the toast and opens the app
    const handler = sw.slice(sw.indexOf('async function doneFromNotification'))
    const closeAt = handler.indexOf('notification.close()')
    const fetchAt = handler.indexOf("await fetch('/cmd'")
    const catchAt = handler.indexOf('} catch {')
    expect(fetchAt).toBeGreaterThan(-1)
    expect(closeAt).toBeGreaterThan(fetchAt)
    expect(handler.slice(catchAt)).toContain('openOrFocusApp()')
  })
})
