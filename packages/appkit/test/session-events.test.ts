/**
 * P6 entity-change SSE — the session adapter's PUSH half
 * (`SessionEventStream`): subscription hold, defensive payload parse,
 * state surface. The host (tada web companion triggers) wires each
 * notification to its own delta tick; the interval stays the fallback.
 *
 * Invariants pinned here:
 * - a well-formed entity_changed / fact_changed frame reaches onChange
 *   parsed (uuid mandatory; tbl/kind/seq carried when well-formed);
 * - a notification is NEVER trusted: malformed JSON, non-object data, a
 *   missing changes array, or entries without uuids are dropped —
 *   onChange never sees a fabricated shape;
 * - unknown event names are not subscribed; only the named vocabulary
 *   fires;
 * - state transitions surface (connecting → open; error with a live
 *   source = down (native retry); error with a CLOSED source = closed);
 * - revive() re-opens only a closed stream; close() is final for that
 *   source and drops every listener (no callbacks after close).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SessionEventStream,
  parseSessionChangeEvent,
} from '../src/session/events.js'
import type {
  EventSourceLike,
  SessionChangeEventPayload,
  SessionEventFrame,
  SessionEventStreamState,
} from '../src/session/events.js'

// ============================================================================
// Fixtures — a scripted EventSource double
// ============================================================================

class FakeEventSource implements EventSourceLike {
  readonly readyState = 1 // OPEN
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>()
  closed = false

  constructor(readonly url: string, private readonly registry: Registry) {
    registry.instances.push(this)
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (this.closed) return
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  close(): void {
    this.closed = true
    this.listeners.clear()
  }

  /** Test side: fire one SSE frame. */
  emit(type: string, data: string): void {
    if (this.closed) return
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as SessionEventFrame)
    }
  }
}

class Registry {
  readonly instances: FakeEventSource[] = []
  factory = (url: string) => new FakeEventSource(url, this)
}

interface Harness {
  registry: Registry
  stream: SessionEventStream
  received: Array<{ name: string; payload: SessionChangeEventPayload }>
  states: SessionEventStreamState[]
  source(): FakeEventSource
}

function harness(overrides: Partial<ConstructorParameters<typeof SessionEventStream>[0]> = {}): Harness {
  const registry = new Registry()
  const received: Array<{ name: string; payload: SessionChangeEventPayload }> = []
  const states: SessionEventStreamState[] = []
  const options = {
    path: '/mg/events',
    onChange: (name: string, payload: SessionChangeEventPayload) => {
      received.push({ name, payload })
    },
    onStateChange: (state: SessionEventStreamState) => {
      states.push(state)
    },
    eventSourceFactory: (url: string) => registry.factory(url),
    ...overrides,
  }
  const stream = new SessionEventStream(options)
  return { registry, stream, received, states, source: () => registry.instances[0] }
}

// ============================================================================
// parseSessionChangeEvent
// ============================================================================

test('parse: a well-formed notification survives', () => {
  const payload = parseSessionChangeEvent(
    JSON.stringify({
      changes: [
        { tbl: 'entity', uuid: 'abc', kind: 'update', seq: 41 },
        { tbl: 'item', uuid: 'soil_def', kind: 'insert', seq: 42 },
      ],
    }),
  )
  assert.deepEqual(payload, {
    changes: [
      { uuid: 'abc', tbl: 'entity', kind: 'update', seq: 41 },
      { uuid: 'soil_def', tbl: 'item', kind: 'insert', seq: 42 },
    ],
  })
})

test('parse: uuid is the only mandatory field', () => {
  const payload = parseSessionChangeEvent(JSON.stringify({ changes: [{ uuid: 'x' }] }))
  assert.deepEqual(payload, { changes: [{ uuid: 'x' }] })
})

test('parse: a notification is never trusted — malformed frames drop whole', () => {
  assert.equal(parseSessionChangeEvent('not json'), null)
  assert.equal(parseSessionChangeEvent('[]'), null)
  assert.equal(parseSessionChangeEvent('null'), null)
  assert.equal(parseSessionChangeEvent(JSON.stringify({ nope: true })), null)
  assert.equal(parseSessionChangeEvent(JSON.stringify({ changes: 'nope' })), null)
  // Every entry failing validation drops the frame too — a real payload
  // always names at least one changed uuid.
  assert.equal(parseSessionChangeEvent(JSON.stringify({ changes: [{ no_uuid: true }] })), null)
})

test('parse: entries without a uuid drop; well-formed siblings survive', () => {
  const payload = parseSessionChangeEvent(
    JSON.stringify({
      changes: [{ kind: 'insert' }, { uuid: 'keep' }, null, { uuid: 42 }],
    }),
  )
  assert.deepEqual(payload, { changes: [{ uuid: 'keep' }] })
})

test('parse: a truncation stamp rides as its own entry shape is dropped silently', () => {
  // The server may cap a huge dispatch with a {"truncated": n} entry —
  // no uuid, so it drops; the notification itself still fires.
  const payload = parseSessionChangeEvent(
    JSON.stringify({ changes: [{ uuid: 'a', seq: 1 }, { truncated: 5 }] }),
  )
  assert.deepEqual(payload, { changes: [{ uuid: 'a', seq: 1 }] })
})

// ============================================================================
// Subscription behavior
// ============================================================================

test('entity_changed frames reach onChange parsed', () => {
  const h = harness()
  h.source().emit(
    'entity_changed',
    JSON.stringify({ changes: [{ tbl: 'entity', uuid: 'e1', kind: 'insert', seq: 7 }] }),
  )
  assert.equal(h.received.length, 1)
  assert.equal(h.received[0].name, 'entity_changed')
  assert.deepEqual(h.received[0].payload.changes, [
    { uuid: 'e1', tbl: 'entity', kind: 'insert', seq: 7 },
  ])
  h.stream.close()
})

test('fact_changed frames reach onChange too', () => {
  const h = harness()
  h.source().emit(
    'fact_changed',
    JSON.stringify({ changes: [{ tbl: 'item', uuid: 'soil_f1', kind: 'update', seq: 8 }] }),
  )
  assert.equal(h.received[0].name, 'fact_changed')
  h.stream.close()
})

test('malformed frames never reach onChange', () => {
  const h = harness()
  h.source().emit('entity_changed', 'garbage')
  h.source().emit('entity_changed', JSON.stringify({ changes: [{ no_uuid: true }] }))
  assert.equal(h.received.length, 0)
  h.stream.close()
})

test('unrelated event names are not subscribed', () => {
  const h = harness()
  assert.equal(h.source().listeners.has('artifact_delta'), false)
  assert.equal(h.source().listeners.has('message_sent'), false)
  h.source().emit('artifact_delta', JSON.stringify({ changes: [{ uuid: 'x' }] }))
  assert.equal(h.received.length, 0)
  h.stream.close()
})

test('custom eventNames override the default vocabulary', () => {
  const h = harness({ eventNames: ['entity_changed'] })
  assert.equal(h.source().listeners.has('fact_changed'), false)
  h.stream.close()
})

// ============================================================================
// State surface + lifecycle
// ============================================================================

test('state transitions: connecting → open → down → closed', () => {
  const h = harness()
  assert.deepEqual(h.states, ['connecting'])
  h.source().onopen?.()
  assert.deepEqual(h.states, ['connecting', 'open'])
  // Transport blip: source still live (readyState OPEN≠CLOSED) → down.
  h.source().onerror?.()
  assert.deepEqual(h.states.at(-1), 'down')
  // Hard close (refused auth) → closed.
  Object.defineProperty(h.source(), 'readyState', { value: 2 })
  h.source().onerror?.()
  assert.deepEqual(h.states.at(-1), 'closed')
  assert.equal(h.stream.isClosed, true)
  h.stream.close()
})

test('close() drops listeners — no callbacks afterwards', () => {
  const h = harness()
  const source = h.source()
  h.stream.close()
  source.emit('entity_changed', JSON.stringify({ changes: [{ uuid: 'late' }] }))
  assert.equal(h.received.length, 0)
  assert.equal(h.stream.state, 'closed')
})

test('revive() re-opens only a closed stream', () => {
  const h = harness()
  h.stream.revive() // connecting stream — no-op
  assert.equal(h.registry.instances.length, 1)
  h.stream.close()
  h.stream.revive() // closed → new source
  assert.equal(h.registry.instances.length, 2)
  assert.equal(h.registry.instances[1].url, '/mg/events')
  assert.equal(h.stream.isClosed, false)
  h.stream.close()
})

test('revived stream delivers notifications', () => {
  const h = harness()
  h.stream.close()
  h.stream.revive()
  h.registry.instances[1].emit(
    'entity_changed',
    JSON.stringify({ changes: [{ uuid: 'fresh' }] }),
  )
  assert.equal(h.received.length, 1)
  assert.deepEqual(h.received[0].payload.changes, [{ uuid: 'fresh' }])
  h.stream.close()
})
