/**
 * The session-lane notify → Trigger coupling (Slice B half 2, webapp):
 * derivation off the final rows, the durable queue, and the replay
 * through the same-origin verb surface (cookie lane + X-MG-CSRF).
 * The replica hydrates for real (fake-indexeddb via setup.ts) and the
 * verb surface is a stubbed fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { freshReplica, makeItem, pinClock } from './replica.js'
import { localStore } from '../src/lib/sync-store.js'
import { resetSessionLane, sessionLane } from '../src/lib/session-lane.js'
import {
  enqueueTriggerEffects,
  flushTriggerQueue,
  resetTriggerQueue,
  translateTriggerEffects,
} from '../src/lib/session-triggers.js'

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

const posted: Array<{ path: string; body: Record<string, unknown>; headers: Record<string, string> }> = []

function stubFetch(handler?: (path: string, body: Record<string, unknown>) => Response | undefined): void {
  posted.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      const headers = (init?.headers ?? {}) as Record<string, string>
      posted.push({ path, body, headers })
      const scripted = handler?.(path, body)
      if (scripted) return scripted
      if (path === '/api/v1/triggers') return jsonResponse(201, { uuid: 'trg-1', status: 'armed', created: true })
      if (path === '/mg') return jsonResponse(200, { ok: true, result: { results: [] } })
      return jsonResponse(404, { error: { message: path } })
    }),
  )
}

async function seedReplicaRow(uid: string, globalUuid: string, isTemplate = false): Promise<void> {
  await sessionLane().storage.putReplicaRecord({
    uuid: globalUuid,
    kind: 'entity',
    type: isTemplate ? 'Recurrence' : 'Task',
    data: { source_id: uid, title: 'Water the garden' },
    metadata: null,
    created_at: '2026-10-12T00:00:00Z',
    updated_at: '2026-10-12T00:00:00Z',
    client_ref: uid,
  })
}

async function queueOf(): Promise<Array<{ kind: string; uid: string }>> {
  const raw = (await sessionLane().storage.getMeta('triggers.queue')) as
    | Array<{ kind: string; uid: string }>
    | undefined
  return raw ?? []
}

beforeEach(async () => {
  stubFetch()
  setCsrf('csrf-token-1')
  await freshReplica()
  await resetTriggerQueue()
  await localStore.ensureReady() // the production path awaits this before itemOf
})

afterEach(() => {
  vi.unstubAllGlobals()
  pinClock(null)
  resetSessionLane()
})

function setCsrf(token: string | null): void {
  if (token === null) {
    document.cookie = 'mg_app_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT'
  } else {
    document.cookie = `mg_app_csrf=${token}`
  }
}

describe('translateTriggerEffects — the coupling read off the final rows', () => {
  it('a live notify item implies an upsert', async () => {
    const item = makeItem({ uid: '11a11111-0000-4e6f-8000-000000000001', notify: true, start: '2026-10-13T09:00' })
    await freshReplica({ items: [item] })
    const effects = await translateTriggerEffects('edit', { uid: '11a11111-0000-4e6f-8000-000000000001', title: 'x' }, { type: 'item' })
    expect(effects).toEqual([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-000000000001', isTemplate: false, enqueuedAt: expect.any(String) }])
  })

  it('a completed or cancelled row implies a cancel; a muted row implies nothing', async () => {
    const done = makeItem({ uid: '11a11111-0000-4e6f-8000-000000000002', completedAt: '2026-10-12T09:00' })
    const cancelled = makeItem({ uid: '11a11111-0000-4e6f-8000-000000000003', status: 'cancelled' })
    const muted = makeItem({ uid: '11a11111-0000-4e6f-8000-000000000004' })
    await freshReplica({ items: [done, cancelled, muted] })
    expect((await translateTriggerEffects('edit', { uid: '11a11111-0000-4e6f-8000-000000000002' }, { type: 'item' })).map((e) => e.kind)).toEqual(['cancel'])
    expect((await translateTriggerEffects('cancel', { ref: '11a11111-0000-4e6f-8000-000000000003' }, { type: 'item' })).map((e) => e.kind)).toEqual(['cancel'])
    expect(await translateTriggerEffects('edit', { uid: '11a11111-0000-4e6f-8000-000000000004', title: 'x' }, { type: 'item' })).toEqual([])
  })

  it('done rides the RESULT item only', async () => {
    const done = makeItem({ uid: '11a11111-0000-4e6f-8000-000000000002', completedAt: '2026-10-12T09:00' })
    await freshReplica({ items: [] })
    const effects = await translateTriggerEffects('done', { ref: 'whatever' }, { type: 'done', item: done })
    expect(effects.map((e) => e.kind)).toEqual(['cancel'])
  })

  it('a vanished uid implies a cancel (converges quietly when never armed)', async () => {
    await freshReplica({ items: [] })
    const effects = await translateTriggerEffects('edit', { uid: '11a11111-0000-4e6f-8000-000000000005' }, { type: 'item' })
    expect(effects.map((e) => e.kind)).toEqual(['cancel'])
  })

  it('enqueue dedupes to the newest effect per kind+uid', async () => {
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-000000000006', isTemplate: false, enqueuedAt: 'a' }])
    await enqueueTriggerEffects([{ kind: 'cancel', uid: '11a11111-0000-4e6f-8000-000000000006', isTemplate: false, enqueuedAt: 'b' }])
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-000000000006', isTemplate: false, enqueuedAt: 'c' }])
    const queue = await queueOf()
    const uid = '11a11111-0000-4e6f-8000-000000000006'
    expect(queue.map((e) => e.kind)).toEqual(['cancel', 'upsert'])
    expect(queue.every((e) => e.uid === uid)).toBe(true)
  })
})

describe('flushTriggerQueue — the replay', () => {
  it('an upsert whose target is in the replica fires the exact payload + CSRF header', async () => {
    await freshReplica({ items: [makeItem({ uid: '11a11111-0000-4e6f-8000-000000000007', notify: true, start: '2026-10-13T09:00' })] })
    await seedReplicaRow('11a11111-0000-4e6f-8000-000000000007', 'core-global-1')
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-000000000007', isTemplate: false, enqueuedAt: 't' }])
    await flushTriggerQueue()

    expect(posted).toHaveLength(1)
    expect(posted[0].path).toBe('/api/v1/triggers')
    expect(posted[0].headers['X-MG-CSRF']).toBe('csrf-token-1')
    expect(posted[0].body).toEqual({
      target_uuid: 'core_core-global-1',
      source_key: '11a11111-0000-4e6f-8000-000000000007:start',
      condition: {
        kind: 'at_time',
        at_time: { kind: 'target_field', field: 'start_at' },
        while: { field: 'notify', equals: true },
        on_miss: 'drop',
      },
      action: {
        verb: 'notify.create',
        args: {
          title: 'tada — {target.title}',
          body: '{target.title} — {target.start_at}',
          open_path: 'tada/i/{target.source_id}',
        },
      },
    })
    expect(await queueOf()).toEqual([])
    const state = (await sessionLane().storage.getMeta('triggers.state')) as Record<string, { uuid?: string }>
    expect(state['11a11111-0000-4e6f-8000-000000000007:start']?.uuid).toBe('trg-1')
  })

  it('a series effect targets the Recurrence payload', async () => {
    await seedReplicaRow('22b22222-0000-4e6f-8000-000000000001', 'core-rec-1', true)
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '22b22222-0000-4e6f-8000-000000000001', isTemplate: true, enqueuedAt: 't' }])
    await flushTriggerQueue()
    expect(posted[0].body).toEqual({
      target_uuid: 'core_core-rec-1',
      source_key: 'series-22b22222-0000-4e6f-8000-000000000001:slot',
      condition: {
        kind: 'at_time',
        at_time: { kind: 'recurrence_slot', anchor_field: 'start_at', rrule_ref: 'recurrence_of' },
        while: { field: 'notify', equals: true },
        on_miss: 'drop',
      },
      action: {
        verb: 'notify.create',
        args: { title: 'tada — {target.title}', open_path: 'tada/i/{target.source_id}@{slot}' },
      },
    })
  })

  it('an unresolved target stays queued and posts nothing', async () => {
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-000000000008', isTemplate: false, enqueuedAt: 't' }])
    await flushTriggerQueue()
    expect(posted).toHaveLength(0)
    expect(await queueOf()).toHaveLength(1)
  })

  it('a converged upsert reporting cancelled forces the re-arm generation', async () => {
    await seedReplicaRow('11a11111-0000-4e6f-8000-000000000009', 'core-global-2')
    stubFetch((path) => {
      if (path === '/api/v1/triggers') {
        const hasRefs = 'refs' in posted.at(-1)!.body
        return jsonResponse(200, hasRefs ? { uuid: 'trg-9', status: 'armed', idempotent: false } : { uuid: 'trg-9', status: 'cancelled', idempotent: true })
      }
      return undefined
    })
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-000000000009', isTemplate: false, enqueuedAt: 't' }])
    await flushTriggerQueue()

    const triggerPosts = posted.filter((p) => p.path === '/api/v1/triggers')
    expect(triggerPosts).toHaveLength(2)
    expect('refs' in triggerPosts[0].body).toBe(false)
    expect(triggerPosts[1].body['refs']).toEqual({ tada: { rearm: '1' } })
    const state = (await sessionLane().storage.getMeta('triggers.state')) as Record<string, { rearm?: number }>
    expect(state['11a11111-0000-4e6f-8000-000000000009:start']?.rearm).toBe(1)
  })

  it('a cancel rides the state uuid; 409 converges', async () => {
    await sessionLane().storage.setMeta('triggers.state', { '11a11111-0000-4e6f-8000-000000000002:start': { uuid: 'trg-ledger', rearm: 0 } })
    stubFetch((path) => {
      if (path === '/api/v1/triggers/trg-ledger/cancel') return jsonResponse(409, { error: { message: 'already cancelled' } })
      return undefined
    })
    await enqueueTriggerEffects([{ kind: 'cancel', uid: '11a11111-0000-4e6f-8000-000000000002', isTemplate: false, enqueuedAt: 't' }])
    await flushTriggerQueue()

    expect(posted.map((p) => p.path)).toEqual(['/api/v1/triggers/trg-ledger/cancel'])
    expect(await queueOf()).toEqual([])
    const state = (await sessionLane().storage.getMeta('triggers.state')) as Record<string, unknown>
    expect(state['11a11111-0000-4e6f-8000-000000000002:start']).toBeUndefined()
  })

  it('a ledger-lost cancel falls back to the /mg query (envelope unwrapped)', async () => {
    stubFetch((path) => {
      if (path === '/mg') return jsonResponse(200, { ok: true, result: { results: [{ uuid: 'trg-found' }] } })
      if (path === '/api/v1/triggers/trg-found/cancel') return jsonResponse(200, { status: 'cancelled' })
      return undefined
    })
    await enqueueTriggerEffects([{ kind: 'cancel', uid: '11a11111-0000-4e6f-8000-000000000005', isTemplate: false, enqueuedAt: 't' }])
    await flushTriggerQueue()

    const query = posted.find((p) => p.path === '/mg')
    expect(query?.body).toMatchObject({
      op: 'query',
      filters: { _type: 'Trigger', creator: 'tada', source_key: '11a11111-0000-4e6f-8000-000000000005:start' },
    })
    expect(posted.some((p) => p.path === '/api/v1/triggers/trg-found/cancel')).toBe(true)
  })

  it('transport failures keep the effect queued', async () => {
    await seedReplicaRow('11a11111-0000-4e6f-8000-00000000000a', 'core-global-3')
    stubFetch(() => {
      throw new TypeError('network down')
    })
    await enqueueTriggerEffects([{ kind: 'upsert', uid: '11a11111-0000-4e6f-8000-00000000000a', isTemplate: false, enqueuedAt: 't' }])
    await expect(flushTriggerQueue()).resolves.toBeUndefined() // never throws
    expect(await queueOf()).toHaveLength(1)
  })
})
