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

  // UX-P8 progressive hydration + P4 delta pulls, ruled plain (operator copy
  // ruling 2026-12-17; the billy hydration chip is the reference rendering):
  // while the companion walk is running, its per-chunk progress outranks
  // every other state — the days beneath this chip are already rendering
  // (newest-first) — and the copy is the same plain `syncing … (a/b)` for
  // both walk modes. a/b pairs facts applied/total on a full walk, changes
  // applied/total changes on a delta; no known total renders bare
  // `syncing …`. The technical counts (days, phases) stay out of
  // user-facing copy.
  if (state.walkProgress) {
    const progress = state.walkProgress
    const applied = progress.mode === 'delta' ? (progress.changesApplied ?? 0) : progress.factsApplied
    const label = progress.factsTotal !== null ? `syncing … (${applied}/${progress.factsTotal})` : 'syncing …'
    return (
      <span className="sync-chip" role="status">
        <Chip tone="neutral">{label}</Chip>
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
