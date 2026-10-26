import { useEffect, useState } from 'react'
import { Button } from './ui/index.js'
import { disablePush, enablePush, heartbeatPush, pushState, type PushState } from '../lib/push.js'

/**
 * Topbar affordance for reminders (PRD §6.1). While this device is
 * subscribable but not subscribed it offers the enable button; once subscribed
 * it becomes a quiet 🔕 that unsubscribes this device (permission stays
 * granted, so turning it back on never re-prompts). Unsupported browsers and
 * denied permission see nothing.
 */
export function PushButton({ onToast }: { onToast: (msg: string) => void }) {
  const [state, setState] = useState<PushState | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    pushState()
      .then(setState)
      .catch(() => setState('unsupported'))
    // Liveness (PRD §6.5): check in on load, then daily while this page lives,
    // so the sweep's one-week TTL keeps the subscription.
    const beat = () => heartbeatPush().catch(() => {})
    beat()
    const day = setInterval(beat, 24 * 3600_000)
    return () => clearInterval(day)
  }, [])

  if (state === null || state === 'unsupported' || state === 'denied') return null

  if (state === 'on') {
    return (
      <Button
        size="sm"
        disabled={busy}
        aria-label="turn off reminders on this device"
        title="reminders are on here — click to turn them off on this device"
        onClick={async () => {
          setBusy(true)
          try {
            await disablePush()
            setState('off')
            onToast('reminders off on this device')
          } catch (e) {
            onToast((e as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        🔕
      </Button>
    )
  }

  return (
    <Button
      size="sm"
      disabled={busy}
      title="get a notification on this device when a scheduled item starts"
      onClick={async () => {
        setBusy(true)
        try {
          await enablePush()
          setState('on')
          onToast("notifications on — you'll be pinged when scheduled items start")
        } catch (e) {
          onToast((e as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      🔔 reminders
    </Button>
  )
}
