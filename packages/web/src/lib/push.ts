/**
 * Web Push enablement (PRD §6.1): ask permission, subscribe the service worker
 * under the server's VAPID key, and register the subscription server-side.
 * The server decides when to push; the SW's `push` handler displays.
 */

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
