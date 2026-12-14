/**
 * Web Push enablement (PRD §6.1): ask permission, subscribe the service worker
 * under the server's VAPID key, and register the subscription server-side.
 * The server decides when to push; the SW's `push` handler displays.
 *
 * Electron runtime: no service worker, no VAPID, no /push/* HTTP — the same
 * state machine maps onto the main process's native notifications instead
 * (`tada.notifications.status` / `tada.notifications.setEnabled`), so the
 * existing Reminder toggle UI works unchanged; heartbeat is a no-op (the
 * main-process sweep owns desktop reminders).
 */
import { electronNotificationsSetEnabled, electronNotificationsStatus, isElectronRuntime } from './electron-bridge.js'

export type PushState = 'unsupported' | 'denied' | 'off' | 'on'

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4)
  const b64 = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64)
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/** Current device state, used to decide whether the enable affordance shows. */
export async function pushState(): Promise<PushState> {
  if (isElectronRuntime()) {
    try {
      const st = await electronNotificationsStatus()
      if (!st.supported) return 'unsupported'
      return st.enabled ? 'on' : 'off'
    } catch {
      return 'unsupported'
    }
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'unsupported'
  }
  if (Notification.permission === 'denied') return 'denied'
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = reg ? await reg.pushManager.getSubscription() : null
  return sub ? 'on' : 'off'
}

/**
 * Full enable flow. Throws with a user-presentable message on denial or
 * registration failure; success means the server can push to this device.
 */
export async function enablePush(): Promise<void> {
  if (isElectronRuntime()) {
    const res = await electronNotificationsSetEnabled(true)
    if (!res.ok) throw new Error(res.error.message || 'could not enable desktop notifications')
    return
  }
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error('notification permission was denied')
  const reg = await navigator.serviceWorker.ready
  const res = await fetch('/push/vapid')
  if (!res.ok) throw new Error('server has no push key — is tada serve up to date?')
  const { publicKey } = (await res.json()) as { publicKey: string }
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  })
  const ack = await fetch('/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sub.toJSON()),
  })
  if (!ack.ok) throw new Error(`server rejected the subscription (${ack.status})`)
}

/**
 * Disable flow for this device (§6.1): drop the browser-side push subscription
 * and retire the server-side copy. The browser unsubscribe is the source of
 * truth — if the server ack fails (offline, dead session) the endpoint is dead
 * anyway and the sweep prunes the orphan on its next send, so the ack error is
 * swallowed. Permission stays granted, so re-enabling never re-prompts.
 */
export async function disablePush(): Promise<void> {
  if (isElectronRuntime()) {
    try {
      await electronNotificationsSetEnabled(false)
    } catch {
      // self-healing parity with the web lane: a failed ack is not fatal
    }
    return
  }
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = reg ? await reg.pushManager.getSubscription() : null
  if (!sub) return
  const { endpoint } = sub
  await sub.unsubscribe()
  try {
    await fetch('/push/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint }),
    })
  } catch {
    // self-healing: see doc comment
  }
}

/**
 * Liveness check-in (§6.5): tell the server this context still exists, so the
 * sweep's one-week TTL keeps the subscription. Best-effort — a failed check-in
 * just means this pass doesn't count as life. If the server no longer knows
 * the endpoint (evicted as stale, or pruned as dead), re-registers the full
 * subscription: the context is demonstrably alive, it's right here.
 */
export async function heartbeatPush(): Promise<void> {
  if (isElectronRuntime()) return // main-process sweep owns desktop reminders
  const reg = await navigator.serviceWorker.getRegistration()
  const sub = reg ? await reg.pushManager.getSubscription() : null
  if (!sub) return
  let res: Response
  try {
    res = await fetch('/push/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    })
  } catch {
    return
  }
  if (!res.ok) return
  let known = true
  try {
    known = Boolean(((await res.json()) as { known?: boolean }).known)
  } catch {
    return
  }
  if (!known) {
    await fetch('/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    })
  }
}
