/** OF-41 — the UI gate aligns with the data-layer gate. useWriteLaneActive()
 *  reads the live flag OR the OF-29 lane-seen-active marker (exactly
 *  writeLaneActive()'s semantics), so the capture surfaces can never render
 *  inert while the mutation lane would queue: not on an offline cold boot,
 *  and not when a settled non-ok probe (a CF 530 error page, the operator's
 *  12-28 screenshots) arrives mid-session. The viewer posture stays the
 *  fresh-profile default. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { setWebappModeForTests } from '../src/lib/base.js'
import { LANE_SEEN_ACTIVE_KEY, refreshWriteLaneFlag, setWriteLaneForTests } from '../src/lib/write-lane.js'
import { useViewerReadOnly, useWriteLaneActive } from '../src/hooks.js'

function jsonResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    type: 'default',
    statusText: status === 200 ? 'OK' : 'ERR',
    text: async () => text,
    json: async () => body,
  } as unknown as Response
}

beforeEach(() => {
  setWebappModeForTests(true)
  setWriteLaneForTests(null)
  localStorage.removeItem(LANE_SEEN_ACTIVE_KEY)
})

afterEach(() => {
  vi.unstubAllGlobals()
  setWriteLaneForTests(null)
  setWebappModeForTests(null)
})

describe('useWriteLaneActive / useViewerReadOnly — the OF-41 UI gate', () => {
  it('fresh profile (no probe settled, no marker): the viewer posture holds', () => {
    expect(renderHook(() => useWriteLaneActive()).result.current).toBe(false)
    expect(renderHook(() => useViewerReadOnly()).result.current).toBe(true)
  })

  it('a live advertisement opens the UI lane', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { apps: { tada: { write_lane: true } } })))
    await refreshWriteLaneFlag()
    expect(renderHook(() => useWriteLaneActive()).result.current).toBe(true)
    expect(renderHook(() => useViewerReadOnly()).result.current).toBe(false)
  })

  it('the marker alone keeps the UI lane open while the live verdict is false (offline boot / un-settled probe)', () => {
    // a used device: the marker from its last live session stands, no probe
    // has settled this boot (or the probe died) — the composer must render
    localStorage.setItem(LANE_SEEN_ACTIVE_KEY, '1')
    expect(renderHook(() => useWriteLaneActive()).result.current).toBe(true)
    expect(renderHook(() => useViewerReadOnly()).result.current).toBe(false)
  })

  it('non-webapp builds: the lane flag stays closed but the viewer posture is webapp-only (their own lanes run)', () => {
    localStorage.setItem(LANE_SEEN_ACTIVE_KEY, '1')
    setWebappModeForTests(false)
    expect(renderHook(() => useWriteLaneActive()).result.current).toBe(false)
    expect(renderHook(() => useViewerReadOnly()).result.current).toBe(false)
  })
})
