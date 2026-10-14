import { useEffect, useState } from 'react'
import { Button } from './ui/index.js'
import { enablePush, pushState, type PushState } from '../lib/push.js'

/**
 * Topbar affordance for reminders (PRD §6.1). Shows only while this device is
 * subscribable but not yet subscribed — unsupported browsers, denied
 * permission, and already-enabled devices see nothing.
 */
export function PushButton({ onToast }: { onToast: (msg: string) => void }) {
  const [state, setState] = useState<PushState | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    pushState()
      .then(setState)
      .catch(() => setState('unsupported'))
  }, [])

  if (state === null || state !== 'off') return null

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
