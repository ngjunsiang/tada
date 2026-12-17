import { useEffect, useSyncExternalStore } from 'react'
import { Button, Chip } from './ui/index.js'
import { getSyncState, subscribeSyncState, triggerFlush } from '../lib/sync-engine.js'
import { discardDeadLetters } from '../lib/session-lane.js'
import { signInToSync } from '../lib/session.js'
import { setSyncErrorDismissed } from '../lib/sync-store.js'

/**
 * The dead-letter auto-retire (operator UX ruling 2026-12-17): a rejected
 * effect is terminal (no remediation path — transient failures never enter
 * the journal as rejected), so after informing once the chip retires the
 * letters itself. The timer arms on mount of the dead-letter state, is
 * cleared on unmount (any state change out of dead-letter), and dismissal
 * via × also retires the letters.
 */
const DEAD_LETTER_RETIRE_MS = 15_000

/**
 * Offline/sync status chip (Layer 5). Renders ONLY when there is something to
 * say — offline, syncing with pending items, auth expired, or sync error —
 * and stays completely hidden during the normal online synced state. The
 * auth-expired state carries the "Sign in to sync" action; sync errors are
 * dismissible. Transport-class errors keep the retry button; dead-letter
 * errors (terminal rejected effects, ruling 2026-12-17) drop it and
 * auto-retire after 15 s.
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
    // Dead-letter kind (ruling 2026-12-17): inform once in plain language,
    // × dismiss retires the letters, 15 s auto-retire — NO retry button
    // (a rejected effect can never succeed on a retry).
    if (state.syncErrorKind === 'dead-letter') {
      return <DeadLetterChip message={state.syncError} />
    }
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

/** The dead-letter chip state: the plain copy, the × dismiss (which retires
 *  the letters too — "retire the change"), and the 15 s auto-retire timer
 *  (armed on mount of this state, cleared on unmount/dismiss; re-armed if a
 *  NEW batch of letters replaces the message). */
function DeadLetterChip({ message }: { message: string }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      void discardDeadLetters()
    }, DEAD_LETTER_RETIRE_MS)
    return () => clearTimeout(timer)
  }, [message])
  return (
    <span className="sync-chip sync-chip--error" role="status">
      <Chip tone="bad" onRemove={() => void discardDeadLetters()}>
        {message}
      </Chip>
    </span>
  )
}
