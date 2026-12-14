import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { Button, Chip, Input } from './ui/index.js'
import {
  electronAppkitStatus,
  electronConfirmInstanceId,
  electronDrainNow,
  electronEnrollClaim,
  electronEnrollPoll,
  electronEnrollStart,
  electronNotificationsSetEnabled,
  electronNotificationsStatus,
  electronSetConnection,
  getElectronBridge,
  type AppkitStatus,
} from '../lib/electron-bridge.js'
import { getSyncState, subscribeSyncState } from '../lib/sync-engine.js'
import { reportInfo } from '../lib/toast.js'

/**
 * Platform status (Slice C2, Electron runtime ONLY — rendered nowhere in the
 * web/PWA app): a compact topbar pill plus the popover it opens, covering the
 * MemoGarden side of the shell — connection (§8.1), RFC-018 enrollment
 * (§10.3), drain status with the manual "drain now" trigger (§7.2), the
 * instance-ID mismatch confirm gesture (§8.1), and desktop-notification
 * enablement. All data rides the preload IPC bridge; zero HTTP.
 */

interface MismatchInfo {
  url: string
  expectedInstanceId?: string
  actualInstanceId?: string
}

/** The compact topbar trigger — always visible in Electron mode, so the
 *  platform is reachable even when the sync chip is hidden (synced + idle). */
export function PlatformStatus({ onOpen }: { onOpen: () => void }) {
  const state = useSyncExternalStore(subscribeSyncState, getSyncState, getSyncState)
  const word =
    state.syncStatus === 'idle'
      ? 'synced'
      : state.syncStatus === 'offline'
        ? 'local-only'
        : state.syncStatus === 'pending'
          ? `${state.pendingCount} pending`
          : state.syncStatus === 'syncing'
            ? 'syncing'
            : state.syncStatus === 'error'
              ? 'sync error'
              : 'paused'
  return (
    <Button
      size="sm"
      data-testid="platform-status-trigger"
      aria-label="MemoGarden platform status"
      title={`MemoGarden: ${word} — connection, enrollment and drain status`}
      onClick={onOpen}
    >
      mg · {word}
    </Button>
  )
}

function fmtWhen(iso: string | null): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

export function PlatformPanel({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<AppkitStatus | null>(null)
  const [notifyOn, setNotifyOn] = useState<boolean | null>(null)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [enrollment, setEnrollment] = useState<{ id: string; claimToken: string } | null>(null)
  const [mismatch, setMismatch] = useState<MismatchInfo | null>(null)
  const bridge = getElectronBridge()

  const refresh = useCallback(async () => {
    try {
      const s = await electronAppkitStatus()
      setStatus(s)
      setUrl((cur) => (cur === '' ? (s.instanceUrl ?? '') : cur))
      // a mismatch already recorded by the main process (its last drain
      // failed): offer the confirm gesture — the concrete ids arrive with the
      // next drain attempt's error payload
      if (s.lastDrainError?.code === 'instance_id_mismatch') {
        setMismatch((m) => m ?? { url: s.instanceUrl ?? '' })
      } else {
        setMismatch(null)
      }
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])

  useEffect(() => {
    void refresh()
    electronNotificationsStatus()
      .then((st) => setNotifyOn(st.enabled))
      .catch(() => setNotifyOn(null))
    const off = getElectronBridge()?.app.on('drain-status', (payload) => {
      if (payload && typeof payload === 'object') setStatus(payload as AppkitStatus)
    })
    return () => off?.()
  }, [refresh])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const saveUrl = () =>
    guard(async () => {
      const res = await electronSetConnection({ instanceUrl: url.trim() })
      await refresh()
      if (!res.ok) {
        // the setConnection contract carries no observed ids — the concrete
        // ones arrive with the next drain attempt's error payload
        if (res.error.code === 'instance_id_mismatch') {
          setMismatch({ url: url.trim() })
        } else {
          throw new Error(res.error.message)
        }
      } else {
        setMismatch(null)
        reportInfo('connection saved')
      }
    })

  const drainNow = () =>
    guard(async () => {
      const res = await electronDrainNow()
      await refresh()
      if (!res.ok) {
        if (res.error.code === 'instance_id_mismatch') {
          setMismatch({
            url: res.error.url ?? url.trim(),
            expectedInstanceId: res.error.expectedInstanceId,
            actualInstanceId: res.error.actualInstanceId,
          })
        } else {
          throw new Error(res.error.message)
        }
      } else {
        setMismatch(null)
        reportInfo(`drained ${res.summary.drained} · ${res.summary.duplicates} duplicates · ${res.summary.deferred} deferred`)
      }
    })

  const confirmInstance = () =>
    guard(async () => {
      // Confirm the observed instance ID (the drain error carries it); without
      // a fresh observation, confirming re-asserts the current pin (§8.1's
      // explicit user gesture — "yes, this really is my instance").
      const instanceId = mismatch?.actualInstanceId ?? mismatch?.expectedInstanceId ?? status?.instanceId ?? ''
      const res = await electronConfirmInstanceId(url.trim(), instanceId)
      await refresh()
      if (!res.ok) throw new Error(res.error.message)
      setMismatch(null)
      reportInfo('instance ID confirmed')
    })

  const startEnroll = () =>
    guard(async () => {
      const instanceUrl = url.trim() || undefined
      const res = await electronEnrollStart(instanceUrl ? { instanceUrl } : {})
      if (!res.ok) throw new Error(res.error.message)
      setEnrollment({ id: res.id, claimToken: res.claimToken })
    })

  const checkClaim = () =>
    guard(async () => {
      if (!enrollment) return
      const poll = await electronEnrollPoll(enrollment.id)
      if (!poll.ok) throw new Error(poll.error.message)
      if (poll.status === 'pending') {
        reportInfo('enrollment is still awaiting approval in MemoGarden')
        return
      }
      const claim = await electronEnrollClaim(enrollment.id, enrollment.claimToken)
      if (!claim.ok) throw new Error(claim.error.message)
      setEnrollment(null)
      await refresh()
      reportInfo('enrolled with MemoGarden')
    })

  const toggleNotify = () =>
    guard(async () => {
      const res = await electronNotificationsSetEnabled(!notifyOn)
      if (!res.ok) throw new Error(res.error.message)
      setNotifyOn(res.enabled)
    })

  const summary = status?.lastDrainSummary
  const summaryText = summary
    ? ` · ${summary.drained} drained · ${summary.duplicates} dup · ${summary.deferred} deferred · ${summary.rejected} rejected`
    : ''

  return (
    <>
      <div className="platform-backdrop" onClick={onClose} role="presentation" />
      <div className="platform-panel" data-testid="platform-panel" role="dialog" aria-label="MemoGarden platform status">
        <div className="platform-head">
          <span className="platform-title">MemoGarden</span>
          <Button size="sm" square aria-label="close platform panel" onClick={onClose}>
            ×
          </Button>
        </div>

        <div className="meta-row">
          <span className="meta-label">runtime</span>
          <span className="meta-value">Electron {bridge?.platform.electronVersion ?? ''}</span>
        </div>
        <div className="meta-row">
          <span className="meta-label">app</span>
          <span className="meta-value">{bridge?.platform.slug ?? '—'}</span>
        </div>
        <div className="meta-row">
          <span className="meta-label">origin</span>
          <span className="meta-value">{bridge?.platform.origin ?? '—'}</span>
        </div>
        {status && (
          <>
            <div className="meta-row">
              <span className="meta-label">keyring</span>
              <span className="meta-value">{status.credentialBackend}</span>
            </div>
            <div className="meta-row">
              <span className="meta-label">store</span>
              <span className="meta-value">
                <code>{status.storeRoot}</code>
              </span>
            </div>
          </>
        )}

        <div className="platform-section">
          <h4>connection</h4>
          <div className="platform-url">
            <Input
              data-testid="platform-url-input"
              aria-label="MemoGarden instance URL"
              placeholder="https://memogarden.example"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={busy}
            />
            <Button size="sm" variant="primary" data-testid="platform-url-save" disabled={busy || url.trim() === ''} onClick={saveUrl}>
              save
            </Button>
          </div>
          {status && (
            <div className="meta-row">
              <span className="meta-label">instance</span>
              <span className="meta-value">
                {status.instanceId ?? 'not pinned'} · identity {status.identityMode ?? '—'}
              </span>
            </div>
          )}
          {mismatch && (
            <div className="platform-mismatch">
              <span className="platform-error">
                instance ID mismatch — the store is pinned to a different MemoGarden instance
                {mismatch.actualInstanceId ? ` (observed ${mismatch.actualInstanceId})` : ''}. Confirming re-pins this store
                to the observed instance.
              </span>
              <Button size="sm" data-testid="platform-confirm-instance-id" disabled={busy} onClick={confirmInstance}>
                confirm new instance ID
              </Button>
            </div>
          )}
        </div>

        <div className="platform-section">
          <h4>enrollment</h4>
          {status?.enrolled ? (
            <div className="meta-row">
              <span className="meta-label">agent</span>
              <span className="meta-value">
                <Chip tone="good" data-testid="platform-agent-id">
                  {status.agentId}
                </Chip>
              </span>
            </div>
          ) : enrollment ? (
            <div className="platform-actions">
              <span className="meta-value">
                enrollment <code>{enrollment.id}</code> — approve it in MemoGarden, then claim
              </span>
              <Button size="sm" variant="primary" data-testid="platform-enroll-claim" disabled={busy} onClick={checkClaim}>
                check / claim
              </Button>
            </div>
          ) : (
            <div className="platform-actions">
              <Button size="sm" variant="primary" data-testid="platform-enroll-start" disabled={busy} onClick={startEnroll}>
                enroll with MemoGarden
              </Button>
            </div>
          )}
        </div>

        <div className="platform-section">
          <h4>drain</h4>
          <div className="meta-row">
            <span className="meta-label">pending</span>
            <span className="meta-value" data-testid="platform-pending-count">
              {status?.pendingCount ?? '—'}
            </span>
          </div>
          <div className="meta-row">
            <span className="meta-label">drained</span>
            <span className="meta-value" data-testid="platform-drained-count">
              {status?.drainedCount ?? '—'}
            </span>
          </div>
          <div className="meta-row">
            <span className="meta-label">last drain</span>
            <span className="meta-value">
              {fmtWhen(status?.lastDrainAt ?? null)}
              {summaryText}
            </span>
          </div>
          {status?.lastDrainError && status.lastDrainError.code !== 'instance_id_mismatch' && (
            <div className="platform-error">{status.lastDrainError.message}</div>
          )}
          <div className="platform-actions">
            <Button size="sm" variant="primary" data-testid="platform-drain-now" disabled={busy} onClick={drainNow}>
              drain now
            </Button>
          </div>
        </div>

        <div className="platform-section">
          <h4>notifications</h4>
          <label className="platform-notify">
            <input
              type="checkbox"
              data-testid="platform-notify-toggle"
              checked={notifyOn ?? false}
              disabled={busy || notifyOn === null}
              onChange={toggleNotify}
            />
            desktop reminders for scheduled items
          </label>
        </div>

        {error && (
          <div className="platform-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </>
  )
}
