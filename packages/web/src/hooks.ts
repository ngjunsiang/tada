import { useEffect, useState, useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { FloatingResult, DayResult, ReviewResult, SearchResult, ChainsResult, TagsResult, ItemResult, DoneResult } from './lib/api.js'
import { applyOptimisticDone, applyOptimisticFocus, restoreRollback, type Rollback } from './lib/optimistic.js'
import { isWebappMode } from './lib/base.js'
import { localStore } from './lib/sync-store.js'
import { invalidateReadQueries, queryLocal, queueMutation } from './lib/sync-engine.js'
import {
  getThemeState,
  setThemeChoice,
  subscribeTheme,
  type ThemeChoice,
  type ThemeState,
} from './lib/theme.js'
import { nowLocal, todayLocal } from './lib/time.js'
import { reportError, reportInfo } from './lib/toast.js'
import { getWriteLaneState, hasLaneSeenActiveMarker, subscribeWriteLane } from './lib/write-lane.js'

/** Offline-first reads: every query runs @tada/core's own handler against the
 *  local replica (MemoryStore hydrated from IndexedDB). `networkMode: 'always'`
 *  so offline state never pauses them; no retries needed on local data. */
const LOCAL_READ = { networkMode: 'always' as const, retry: false, staleTime: 15_000 }

/** All queries invalidate when the replica changes (sync pulls, local
 *  mutations, outbox flushes) via invalidateReadQueries(). */
export const useFloating = () =>
  useQuery({
    queryKey: ['floating'],
    queryFn: async (): Promise<FloatingResult> => (await queryLocal('list', { floating: true })) as FloatingResult,
    ...LOCAL_READ,
    enabled: localStore.ready,
  })

export const useShow = (uid: string) =>
  useQuery({
    queryKey: ['show', uid],
    queryFn: async (): Promise<ItemResult> => (await queryLocal('show', { ref: uid })) as ItemResult,
    ...LOCAL_READ,
    enabled: Boolean(uid) && localStore.ready,
  })

export const useDay = (date: string) =>
  useQuery({
    queryKey: ['day', date],
    queryFn: async (): Promise<DayResult> => (await queryLocal('list', { day: date })) as DayResult,
    ...LOCAL_READ,
    enabled: localStore.ready,
  })

export const useReview = (date: string) =>
  useQuery({
    queryKey: ['review', date],
    queryFn: async (): Promise<ReviewResult> => (await queryLocal('review', { date })) as ReviewResult,
    ...LOCAL_READ,
    enabled: localStore.ready,
  })

export const useSearch = (query: string) =>
  useQuery({
    queryKey: ['search', query],
    queryFn: async (): Promise<SearchResult> => (await queryLocal('search', { query })) as SearchResult,
    ...LOCAL_READ,
    enabled: query.trim().length >= 2 && localStore.ready,
    placeholderData: undefined,
  })

/** uid → number of follow-ons (§10.32) — one shared cache entry for every glyph. */
export const useChains = () =>
  useQuery({
    queryKey: ['chains'],
    queryFn: async (): Promise<ChainsResult> => (await queryLocal('chains', {})) as ChainsResult,
    ...LOCAL_READ,
    enabled: localStore.ready,
  })

/** tag → number of items carrying it (§10.34) — backs the detail card's tag picker. */
export const useTags = (enabled = true) =>
  useQuery({
    queryKey: ['tags'],
    queryFn: async (): Promise<TagsResult> => (await queryLocal('tags', {})) as TagsResult,
    ...LOCAL_READ,
    enabled: enabled && localStore.ready,
  })

/** Reactive matchMedia — drives the narrow-screen fallback to a single day. */
export function useMediaQuery(query: string): boolean {
  const subscribe = (onChange: () => void) => {
    const mq = window.matchMedia(query)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  )
}

/** The theme store (§7.6): re-renders on a user pick and on a system palette
 *  flip while the choice is auto. `set` persists and applies app-wide. */
const IDLE_THEME: ThemeState = { choice: 'auto', resolved: 'day' }

export function useTheme(): ThemeState & { set: (choice: ThemeChoice) => void } {
  const state = useSyncExternalStore(subscribeTheme, getThemeState, () => IDLE_THEME)
  return { ...state, set: setThemeChoice }
}

/** Today's local date, re-rendering when the clock rolls over midnight —
 *  otherwise day windows and "Today" labels go stale on long-lived tabs. */
export function useToday(): string {
  const [today, setToday] = useState(todayLocal)
  useEffect(() => {
    const check = () =>
      setToday((t) => {
        const now = todayLocal()
        return now === t ? t : now
      })
    const iv = setInterval(check, 30_000)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      clearInterval(iv)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])
  return today
}

/** The companion webapp's read-only affordance posture (slice 5.1b): every
 *  mutating affordance on a card stays visible but INERT — the established
 *  §10.35 pick-mode pattern, applied for the viewer's whole lifetime. The
 *  override happens BEFORE useMutation's onMutate, so the optimistic
 *  replays can never touch the replica; queueMutation's ReadOnlyViewerError
 *  is the data-layer backstop behind it.
 *
 *  Slice 5.1c C4: the posture applies ONLY while the write lane is inactive
 *  (webapp without an advertised flip). When the instance advertises the
 *  flipped lane the hooks go live — capture surfaces render enabled and
 *  queue through the C4 outbox. The hook subscription re-renders every
 *  consumer when the flag probe settles (boot) or flips. */
const READ_ONLY_MSG = 'read-only viewer — capture and edits happen in the desktop app'

function inertMutation<M extends { mutate: (v: never) => void; mutateAsync: (v: never) => Promise<unknown> }>(m: M): M {
  return {
    ...m,
    mutate: () => reportInfo(READ_ONLY_MSG),
    mutateAsync: async () => {
      reportInfo(READ_ONLY_MSG)
      throw new Error(READ_ONLY_MSG)
    },
  } as M
}

/** Reactive write-lane flag (webapp mode only): true when the instance
 *  advertises the flipped write lane OR this device has seen it active
 *  before (the OF-29 marker — exactly the data-layer gate's semantics,
 *  writeLaneActive(), so the capture surfaces can never render inert while
 *  the mutation lane would queue; OF-41 closed the gap where a settled
 *  non-ok probe (a CF 530 error page) or an offline boot flipped the UI
 *  read-only while the data layer stayed open). PWA/Electron builds:
 *  always false (no platform origin, no lane). */
export function useWriteLaneActive(): boolean {
  const state = useSyncExternalStore(subscribeWriteLane, getWriteLaneState, getWriteLaneState)
  return isWebappMode() && (state.active || hasLaneSeenActiveMarker())
}

/** The viewer posture (5.1b): webapp AND the lane never seen live (no
 *  advertisement AND no OF-29 marker). Pre-probe boot on a fresh profile is
 *  the safe default (viewer); a used device keeps its capture surfaces up
 *  from the first paint (OF-41). */
export function useViewerReadOnly(): boolean {
  const active = useWriteLaneActive()
  return isWebappMode() && !active
}

/**
 * Offline-first mutation: applies through @tada/core's own command handlers
 * on the local replica (instant UI), enqueues the op in the persistent outbox
 * (replayed with opId by the sync engine), then invalidates local reads.
 * Server errors surface later through the sync status — never blanking views.
 * Companion webapp: inert while the write lane is inactive (read-only
 * viewer — see inertMutation).
 */
export function useTadaMutation<A>(fn: (input: A) => { op: string; args: Record<string, unknown> }, successMsg?: string) {
  const viewer = useViewerReadOnly()
  const mutation = useMutation({
    mutationFn: async (input: A) => {
      const { op, args } = fn(input)
      return queueMutation({ op, args })
    },
    onSuccess: () => {
      invalidateReadQueries()
      if (successMsg) reportInfo(successMsg)
    },
    onError: reportError,
  })
  return viewer ? inertMutation(mutation) : mutation
}

/** done with instant feedback: the local replica applies the op via core's
 *  handler on click; the outbox replays it to the server when reachable.
 *  Companion webapp: inert while the write lane is inactive. */
export function useDoneMutation() {
  const qc = useQueryClient()
  const viewer = useViewerReadOnly()
  const mutation = useMutation({
    mutationFn: (ref: string) => queueMutation({ op: 'done', args: { ref } }),
    onMutate: (ref: string) => applyOptimisticDone(qc, ref, nowLocal()),
    onError: (error: unknown, _ref: string, rollback: Rollback[] | undefined) => {
      restoreRollback(qc, rollback)
      reportError(error)
    },
    onSuccess: () => invalidateReadQueries(),
  })
  return viewer ? inertMutation(mutation) : mutation
}

/** ★ focus, same instant-feedback pattern as done: the star fills on click,
 *  the local replica confirms, the outbox replays. `next` is explicit so what
 *  the user sees is exactly what gets queued. Companion webapp: inert while
 *  the write lane is inactive. */
export function useFocusMutation() {
  const qc = useQueryClient()
  const viewer = useViewerReadOnly()
  const mutation = useMutation({
    mutationFn: (input: { ref: string; next: boolean }) => queueMutation({ op: 'focus', args: { ref: input.ref, on: input.next } }),
    onMutate: (input: { ref: string; next: boolean }) => applyOptimisticFocus(qc, input.ref, input.next),
    onError: (error: unknown, _input: { ref: string; next: boolean }, rollback: Rollback[] | undefined) => {
      restoreRollback(qc, rollback)
      reportError(error)
    },
    onSuccess: () => invalidateReadQueries(),
  })
  return viewer ? inertMutation(mutation) : mutation
}

/** Local replica readiness + revision subscription — components re-render on
 *  every sync-pull / local mutation emit. */
export function useLocalStoreVersion(): number {
  const [version, setVersion] = useState(0)
  useEffect(() => localStore.subscribe(() => setVersion((v) => v + 1)), [])
  useEffect(() => {
    void localStore.ensureReady().then(() => setVersion((v) => v + 1))
  }, [])
  return version
}

export type { DoneResult, ItemResult }
