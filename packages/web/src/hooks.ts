import { useEffect, useState, useSyncExternalStore } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from './lib/api.js'
import { applyOptimisticDone, applyOptimisticFocus, restoreRollback, type Rollback } from './lib/optimistic.js'
import {
  getThemeState,
  setThemeChoice,
  subscribeTheme,
  type ThemeChoice,
  type ThemeState,
} from './lib/theme.js'
import { nowLocal, todayLocal } from './lib/time.js'
import { reportError, reportInfo } from './lib/toast.js'

export const useFloating = () => useQuery({ queryKey: ['floating'], queryFn: api.listFloating })
export const useShow = (uid: string) =>
  useQuery({ queryKey: ['show', uid], queryFn: () => api.show(uid), enabled: Boolean(uid) })
export const useDay = (date: string) => useQuery({ queryKey: ['day', date], queryFn: () => api.listDay(date) })
export const useReview = (date: string) => useQuery({ queryKey: ['review', date], queryFn: () => api.review(date) })
export const useSearch = (query: string) =>
  useQuery({
    queryKey: ['search', query],
    queryFn: () => api.search(query),
    enabled: query.trim().length >= 2,
    placeholderData: keepPreviousData,
  })
/** uid → number of follow-ons (§10.32) — one shared cache entry for every glyph. */
export const useChains = () => useQuery({ queryKey: ['chains'], queryFn: api.chains })
/** tag → number of items carrying it (§10.34) — backs the detail card's tag picker.
 *  Fetched only while a picker is open; every mutation's refetch wave keeps it fresh. */
export const useTags = (enabled = true) => useQuery({ queryKey: ['tags'], queryFn: api.tags, enabled })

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

/** Any mutation invalidates everything — the store is small and local. */
export function useTadaMutation<T, R = unknown>(fn: (input: T) => Promise<R>, successMsg?: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      qc.invalidateQueries()
      if (successMsg) reportInfo(successMsg)
    },
    onError: reportError,
  })
}

/** done with instant feedback: the caches are patched on click and the server
 *  roundtrip (one tunnel RTT + the refetch wave) merely confirms. On failure
 *  the patch is rolled back so nothing silently half-happens. */
export function useDoneMutation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (ref: string) => api.done(ref),
    onMutate: (ref: string) => applyOptimisticDone(qc, ref, nowLocal()),
    onError: (error: unknown, _ref: string, rollback: Rollback[] | undefined) => {
      restoreRollback(qc, rollback)
      reportError(error)
    },
    onSuccess: () => qc.invalidateQueries(),
  })
}

/** ★ focus, same instant-feedback pattern as done: the star fills on click,
 *  the server roundtrip (and the focused-first re-sort it triggers) confirms.
 *  `next` is explicit so what the user sees is exactly what gets sent — a
 *  stale cache can never make the server's own toggle disagree. */
export function useFocusMutation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { ref: string; next: boolean }) => api.focus(input.ref, input.next),
    onMutate: (input: { ref: string; next: boolean }) => applyOptimisticFocus(qc, input.ref, input.next),
    onError: (error: unknown, _input: { ref: string; next: boolean }, rollback: Rollback[] | undefined) => {
      restoreRollback(qc, rollback)
      reportError(error)
    },
    onSuccess: () => qc.invalidateQueries(),
  })
}
