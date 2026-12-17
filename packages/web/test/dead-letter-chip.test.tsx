/**
 * The dead-letter chip (operator UX ruling 2026-12-17): a journal-`rejected`
 * effect is TERMINAL — the drain handler's rejects are validation or
 * target-resolution verdicts no retry can fix (transient failures never
 * enter the journal as rejected; they stay pending on the replay backoff) —
 * so the lane informs ONCE in plain language (count-aware copy led by the
 * first letter's reason family), the chip drops the retry button on that
 * path, and the letters auto-retire after 15 s (or on × — "retire the
 * change").
 *
 * Verified at the REAL seam: a rejecting /mg/drain mock, the real flush
 * lane, the real outbox journal (fake-indexeddb), and the real
 * SyncStatusChip. The reason vocabulary is the deployed drain handler's
 * (`~/memogarden/memogarden-api/api/handlers/drain.py` @ main `b719f17`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { setWebappModeForTests } from '../src/lib/base.js'
import {
  deadLetterCopy,
  discardDeadLetters,
  flushSessionLane,
  plainDeadLetterReason,
  resetSessionLane,
  sessionLane,
} from '../src/lib/session-lane.js'
import { resetSyncEngine } from '../src/lib/sync-engine.js'
import { localStore } from '../src/lib/sync-store.js'
import { freshReplica, makeItem, pinClock } from './replica.js'
import { deleteSessionDatabase, resetSessionDbConnection } from '../src/lib/session-idb.js'
import { SyncStatusChip } from '../src/components/SyncStatusChip.js'
import { buildCreateEffect, buildEditEffect } from '@memogarden/appkit/session'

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

interface Wire {
  urls: string[]
  drainBodies: Array<Record<string, unknown>>
}

/** A platform wire whose /mg/drain rejects EVERY record with one verbatim
 *  drain reason; /mg (pull) answers empty queries. */
function makeRejectingWire(reason: string): { wire: Wire; fetchMock: ReturnType<typeof vi.fn> } {
  const wire: Wire = { urls: [], drainBodies: [] }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    wire.urls.push(url)
    if (url === '/-/health') return jsonResponse(200, { apps: { tada: { write_lane: true } } })
    if (url === '/mg') {
      return jsonResponse(200, { ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    }
    if (url === '/mg/drain') {
      const body = JSON.parse(String(init?.body)) as { batch_id: string; records: Array<{ internal_uuid: string }> }
      wire.drainBodies.push(body)
      return jsonResponse(200, {
        batch_id: body.batch_id,
        results: body.records.map((r) => ({ internal_uuid: r.internal_uuid, status: 'rejected', reason })),
      })
    }
    throw new Error(`dead-letter wire fired a forbidden request: ${url}`)
  })
  return { wire, fetchMock }
}

/** A healthy platform wire (all drains map, /mg answers empty queries). */
function makeHealthyWire(): { wire: Wire; fetchMock: ReturnType<typeof vi.fn> } {
  const wire: Wire = { urls: [], drainBodies: [] }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    wire.urls.push(url)
    if (url === '/-/health') return jsonResponse(200, { apps: { tada: { write_lane: true } } })
    if (url === '/mg') {
      return jsonResponse(200, { ok: true, result: { results: [], total: 0, start_index: 0, count: 0 } })
    }
    if (url === '/mg/drain') {
      const body = JSON.parse(String(init?.body)) as { batch_id: string; records: Array<{ internal_uuid: string; type: string }> }
      wire.drainBodies.push(body)
      return jsonResponse(200, {
        batch_id: body.batch_id,
        results: body.records.map((r) => ({
          internal_uuid: r.internal_uuid,
          status: 'mapped',
          global_uuid: r.type === 'Event' || r.type === 'Note' ? `soil_${r.internal_uuid.slice(0, 8)}` : `core_${r.internal_uuid.slice(0, 8)}`,
        })),
      })
    }
    throw new Error(`healthy wire fired a forbidden request: ${url}`)
  })
  return { wire, fetchMock }
}

beforeEach(async () => {
  setWebappModeForTests(true)
  resetSyncEngine()
  resetSessionLane()
  await deleteSessionDatabase()
  await freshReplica()
  pinClock('2026-12-15T10:00')
})

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetSyncEngine()
  resetSessionLane()
  setWebappModeForTests(null)
  resetSessionDbConnection()
  pinClock(null)
})

// ============================================================================
// The reason → plain map (the drain taxonomy, drain.py @ b719f17)
// ============================================================================

describe('the dead-letter reason map', () => {
  it('maps each family to its ruled plain copy (verbatim drain reasons)', () => {
    // dead-target: the amend's target cannot be resolved, ever
    expect(plainDeadLetterReason('amend for unknown internal uuid (no prior drained create)')).toBe(
      'the item it edited no longer exists',
    )
    expect(plainDeadLetterReason('amend for unknown global uuid: core_deadbeef0000')).toBe('the item it edited no longer exists')
    expect(plainDeadLetterReason('unknown global relation target: core_deadbeef0000')).toBe('the item it edited no longer exists')
    // ambiguous: never guess
    expect(plainDeadLetterReason('ambiguous source ref: 2 live entities match source_id abc')).toBe('it matched more than one item')
    expect(plainDeadLetterReason('ambiguous relation target: 2 facts match (no day narrow)')).toBe('it matched more than one item')
    // invalid: payload/shape/schema-class problems (samples across both lanes)
    expect(plainDeadLetterReason('invalid internal_uuid (non-empty string, <=128 chars, no control chars)')).toBe(
      "the change couldn't be applied to current data",
    )
    expect(plainDeadLetterReason('type mismatch: entity is Task, amend as Recurrence')).toBe(
      "the change couldn't be applied to current data",
    )
    expect(plainDeadLetterReason('type mismatch: drained as Task, amend as Recurrence')).toBe(
      "the change couldn't be applied to current data",
    )
    expect(plainDeadLetterReason('fact relations reference soil facts, not core entities: core_deadbeef0000')).toBe(
      "the change couldn't be applied to current data",
    )
    expect(plainDeadLetterReason('payload must not carry the drain-owned refs.tada mapping key')).toBe(
      "the change couldn't be applied to current data",
    )
    // unknown/unmapped (incl. a local rollback's last_error) → the generic copy
    expect(plainDeadLetterReason('schema validation: nope')).toBe("the change couldn't be applied to current data")
    expect(plainDeadLetterReason('discarded before send')).toBe("the change couldn't be applied to current data")
    expect(plainDeadLetterReason('rejected')).toBe("the change couldn't be applied to current data")
    // case-insensitive substring matching
    expect(plainDeadLetterReason('AMEND FOR UNKNOWN INTERNAL UUID (NO PRIOR DRAINED CREATE)')).toBe(
      'the item it edited no longer exists',
    )
  })

  it('the chip copy is count-aware, led by the FIRST letter', () => {
    expect(deadLetterCopy(['amend for unknown internal uuid (no prior drained create)'])).toBe(
      'a queued change was dropped — the item it edited no longer exists',
    )
    expect(
      deadLetterCopy(['ambiguous source ref: x', 'amend for unknown global uuid: core_y']),
    ).toBe('2 queued changes were dropped — it matched more than one item')
    // defensive shape (the flush never enumerates zero letters)
    expect(deadLetterCopy([])).toBe("a queued change was dropped — the change couldn't be applied to current data")
  })
})

// ============================================================================
// The flush lane sets the DEAD-LETTER state (not the retryable error state)
// ============================================================================

describe('flushSessionLane dead letters', () => {
  it('count-aware copy: two doomed effects drop as ONE plural dead letter led by the first reason', async () => {
    const { fetchMock } = makeRejectingWire('ambiguous source ref: 2 live entities match source_id abc')
    vi.stubGlobal('fetch', fetchMock)
    const { outbox } = sessionLane()
    await outbox.enqueue(
      buildCreateEffect('tada', { internalUuid: 'abcd1234-4d5a-4e6f-8000-00000000aa01', type: 'Task', data: { title: 'one' } }),
    )
    await outbox.enqueue(
      buildCreateEffect('tada', { internalUuid: 'abcd1234-4d5a-4e6f-8000-00000000aa02', type: 'Task', data: { title: 'two' } }),
    )
    await flushSessionLane()
    const state = localStore.snapshotState()
    expect(state.syncErrorKind).toBe('dead-letter')
    expect(state.syncError).toBe('2 queued changes were dropped — it matched more than one item')
    expect(state.syncStatus).toBe('error')
    expect((await outbox.entries()).map((e) => e.state)).toEqual(['rejected', 'rejected'])
  })

  it('a transport-class failure stays the RETRYABLE lane (dead letters are rejects only)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/-/health') return jsonResponse(200, { apps: { tada: { write_lane: true } } })
      throw new TypeError('network down')
    })
    vi.stubGlobal('fetch', fetchMock)
    const { outbox } = sessionLane()
    await outbox.enqueue(
      buildCreateEffect('tada', { internalUuid: 'abcd1234-4d5a-4e6f-8000-00000000aa03', type: 'Task', data: {} }),
    )
    await flushSessionLane()
    const state = localStore.snapshotState()
    expect(state.syncErrorKind).toBe('retryable')
    expect(state.syncError).toContain('network down') // appkit wraps the transport message
    expect(state.syncStatus).toBe('error')
    // the entry is NOT a dead letter — it stays queued for the backoff replay
    expect((await outbox.entries()).map((e) => e.state)).toEqual(['sent'])
    // a stray discardDeadLetters (the timer's export) discards no letters and
    // must NOT clear a retryable error — only the dead-letter lane retires
    await discardDeadLetters()
    expect(localStore.snapshotState().syncError).toContain('network down')
    expect(localStore.snapshotState().syncStatus).toBe('error')
  })

  it('REGRESSION (the operator live case, 2026-12-17): one legacy rejected letter informs once, auto-retires at 15 s, never re-raises', async () => {
    const { fetchMock } = makeRejectingWire('amend for unknown internal uuid (no prior drained create)')
    vi.stubGlobal('fetch', fetchMock)
    // the shape that died live: an offline amend addressed by its internal
    // uuid whose create never drained
    const item = makeItem()
    const { outbox } = sessionLane()
    await outbox.enqueue(buildEditEffect('tada', { type: 'Task', set: { title: 'renamed offline' }, clientRef: item.uid }))
    await flushSessionLane()
    // informed ONCE — the dead-letter lane, the ruled dead-target plain copy
    expect(localStore.snapshotState().syncErrorKind).toBe('dead-letter')
    expect(localStore.snapshotState().syncError).toBe('a queued change was dropped — the item it edited no longer exists')
    expect(localStore.snapshotState().syncStatus).toBe('error')
    expect((await outbox.entries())[0]?.state).toBe('rejected')

    // the chip: the plain copy, NO retry button — then the 15 s auto-retire
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<SyncStatusChip />)
    expect(screen.getByRole('status').textContent).toContain('dropped — the item it edited no longer exists')
    expect(screen.queryByLabelText('retry sync')).toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    vi.useRealTimers()
    await waitFor(() => expect(localStore.snapshotState().syncError).toBeNull())
    expect(localStore.snapshotState().syncStatus).toBe('idle')
    // the letter itself is retired (journal `discarded`, kept in storage)
    const entry = (await sessionLane().outbox.entries())[0]
    expect(entry?.state).toBe('discarded')
    expect(entry?.results?.[0]?.reason).toBe('amend for unknown internal uuid (no prior drained create)')
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())

    // never re-raises: the next flush has nothing rejected to enumerate and
    // nothing queued to replay
    const healthy = makeHealthyWire()
    vi.stubGlobal('fetch', healthy.fetchMock)
    await flushSessionLane()
    expect(healthy.wire.drainBodies.length).toBe(0)
    expect(localStore.snapshotState().syncError).toBeNull()
    expect(localStore.snapshotState().syncErrorKind).toBe('retryable')
    expect(localStore.snapshotState().syncStatus).toBe('idle')
  })
})

// ============================================================================
// The chip
// ============================================================================

describe('SyncStatusChip dead-letter state (ruling 2026-12-17)', () => {
  it('renders the plain copy with the × and NO retry; the 15 s timer fires discardDeadLetters and clears', async () => {
    localStore.setSyncDeadLetter('a queued change was dropped — the item it edited no longer exists')
    expect(localStore.snapshotState().syncStatus).toBe('error')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    render(<SyncStatusChip />)
    expect(screen.getByRole('status').textContent).toContain('a queued change was dropped — the item it edited no longer exists')
    expect(screen.queryByLabelText('retry sync')).toBeNull()
    expect(screen.getByLabelText('remove')).toBeTruthy()
    // just before the deadline nothing happens
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_000)
    })
    expect(localStore.snapshotState().syncError).not.toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })
    vi.useRealTimers()
    await waitFor(() => expect(localStore.snapshotState().syncError).toBeNull())
    expect(localStore.snapshotState().syncStatus).toBe('idle')
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('× dismisses early AND retires the letters (the journal entry lands discarded)', async () => {
    const { fetchMock } = makeRejectingWire('amend for unknown internal uuid (no prior drained create)')
    vi.stubGlobal('fetch', fetchMock)
    const item = makeItem()
    const { outbox } = sessionLane()
    await outbox.enqueue(buildEditEffect('tada', { type: 'Task', set: { title: 'x' }, clientRef: item.uid }))
    await flushSessionLane()
    expect(localStore.snapshotState().syncErrorKind).toBe('dead-letter')
    render(<SyncStatusChip />)
    expect(screen.queryByLabelText('retry sync')).toBeNull()
    fireEvent.click(screen.getByLabelText('remove'))
    await waitFor(() => expect(localStore.snapshotState().syncError).toBeNull())
    expect(localStore.snapshotState().syncStatus).toBe('idle')
    expect((await sessionLane().outbox.entries())[0]?.state).toBe('discarded')
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })

  it('a transport-class error keeps the retry button and arms no retire timer', async () => {
    localStore.setSyncError('network down')
    render(<SyncStatusChip />)
    expect(screen.getByRole('status').textContent).toContain('network down')
    expect(screen.getByLabelText('retry sync')).toBeTruthy()
    expect(localStore.snapshotState().syncErrorKind).toBe('retryable')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    vi.useRealTimers()
    // no timer ran: the error stands untouched, retry still offered
    expect(localStore.snapshotState().syncError).toBe('network down')
    expect(screen.getByLabelText('retry sync')).toBeTruthy()
  })
})
