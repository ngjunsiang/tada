import { useSyncExternalStore } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from './lib/api.js'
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

/** Any mutation invalidates everything — the store is small and local. */
export function useTadaMutation<T>(fn: (input: T) => Promise<unknown>, successMsg?: string) {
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
