import { useSyncExternalStore } from 'react'
import { Button, Chip } from './ui/index.js'
import { getSyncState, subscribeSyncState, triggerFlush } from '../lib/sync-engine.js'
import { signInToSync } from '../lib/session.js'
import { setSyncErrorDismissed } from '../lib/sync-store.js'

/**
 * Offline/sync status chip (Layer 5). Renders ONLY when there is something to
 * say — offline, syncing with pending items, auth expired, or sync error —
 * and stays completely hidden during the normal online synced state. The
 * auth-expired state carries the "Sign in to sync" action; sync errors are
 * dismissible.
 */
export function SyncStatusChip() {
  const state = useSyncExternalStore(subscribeSyncState, getSyncState, getSyncState)

  // UX-P8 progressive hydration: while the companion walk is running, its
  // per-chunk progress outranks every other state — the days beneath this
  // chip are already rendering (newest-first), so "hydrating N days" is the
  // truthful headline even mid-sync. factsTotal is the probe's journal
  // total; when unknown, the days count alone is shown.
  //
  // P4 delta pulls are small and quick: the chip says "syncing N changes"
  // (rows applied + vanished dropped) — no a/b denominator, 'hydrating'
  // stays the full walk's word.
  if (state.walkProgress) {
    const progress = state.walkProgress
    if (progress.mode === 'delta') {
      return (
        <span className="sync-chip" role="status">
          <Chip tone="neutral">syncing {progress.changesApplied ?? 0} changes</Chip>
        </span>
      )
    }
    const counts = progress.factsTotal !== null ? ` · ${progress.factsApplied}/${progress.factsTotal}` : ''
    return (
      <span className="sync-chip" role="status">
        <Chip tone="neutral">
          hydrating {progress.daysHydrated} days{counts}
        </Chip>
      </span>
    )
  }

  if (state.syncStatus === 'auth-expired') {
    return (
      <span className="sync-chip sync-chip--auth" role="status">
        <Chip tone="bad">offline sync paused</Chip>
        <Button size="sm" variant="primary" onClick={signInToSync} aria-label="sign in to sync">
          Sign in to sync{state.pendingCount > 0 ? ` (${state.pendingCount} pending)` : ''}
        </Button>
      </span>
    )
  }

  if (state.syncStatus === 'offline') {
    return (
      <span className="sync-chip" role="status">
        <Chip tone="neutral">offline{state.pendingCount > 0 ? ` · ${state.pendingCount} pending` : ''}</Chip>
      </span>
    )
  }

  if (state.syncStatus === 'pending') {
    return (
      <span className="sync-chip" role="status">
        <Button size="sm" onClick={() => void triggerFlush()} aria-label="sync now">
          {state.pendingCount} pending — sync now
        </Button>
      </span>
    )
  }

  if (state.syncStatus === 'syncing' && state.pendingCount > 0) {
    return (
      <span className="sync-chip" role="status">
        <Chip tone="neutral">syncing {state.pendingCount}…</Chip>
      </span>
    )
  }

  if (state.syncStatus === 'error' && state.syncError) {
    return (
      <span className="sync-chip sync-chip--error" role="status">
        <Chip tone="bad" onRemove={() => setSyncErrorDismissed()}>
          {state.syncError}
        </Chip>
        <Button size="sm" onClick={() => void triggerFlush()} aria-label="retry sync">
          retry
        </Button>
      </span>
    )
  }

  return null
}
