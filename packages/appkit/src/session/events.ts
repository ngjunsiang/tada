/**
 * `SessionEventStream` — the session adapter's PUSH half (P6
 * entity-change SSE; tada sync lane, 2026-12-17).
 *
 * The `/mg/events` stream is a NOTIFICATION channel, not a data channel:
 * each event names what changed server-side (entity/fact table, uuid,
 * change-log kind + seq — no row data), and the subscriber REACTION is
 * its existing delta tick run immediately (the api's §4.9(5) suppress
 * already judged the connection's visibility server-side; the tick then
 * runs the app's own scoped queries, so scope visibility is never
 * bypassed). Actual data keeps flowing through the proven delta lane
 * (`since_seq` → apply → cursor-after-completed-apply) — there is no
 * second apply path and no payload consistency question.
 *
 * Liveness posture: push replaces the 60s interval's URGENCY, not the
 * interval itself — missed events (stream down, suspended tab,
 * backgrounded device) are the interval tick's job, and EventSource's
 * native reconnect covers transport blips. This class therefore does
 * exactly three things: hold the subscription, parse the notification
 * payloads defensively (a malformed frame is dropped — a notification is
 * never trusted), and surface stream state so the host can decide when
 * a revive is worth one attempt.
 *
 * APP-AGNOSTIC, zero deps: the EventSource constructor is INJECTED
 * (`eventSourceFactory`; browsers provide `globalThis.EventSource`).
 * Auth rides the stream request itself — the webapp's same-origin BFF
 * cookie needs no headers, a bearer-token host injects a factory that
 * constructs the source with credentials of its own.
 */

/** One change-feed entry as named by the api's entity_changed /
 *  fact_changed payload (api/change_events.py): table plane, uuid, feed
 *  kind, change-log seq. Only `uuid` is contractually guaranteed. */
export interface SessionEventChange {
  tbl?: string
  uuid: string
  kind?: 'insert' | 'update' | 'delete'
  seq?: number
}

/** The parsed notification payload: `{"changes": [...]}` (one event per
 *  write dispatch, uuid-deduped server-side; possibly `truncated`). */
export interface SessionChangeEventPayload {
  changes: SessionEventChange[]
}

export type SessionEventStreamState = 'connecting' | 'open' | 'down' | 'closed'

/** One SSE frame as handed to a listener — the field this module reads
 *  (data: the raw `data:` line; the WHATWG MessageEvent subset). */
export interface SessionEventFrame {
  readonly data: unknown
}

/** The EventSource surface this module touches (the WHATWG subset; a
 *  test double needs exactly this). Appkit carries no DOM lib — the
 *  browser's EventSource is structurally compatible. */
export interface EventSourceLike {
  readonly readyState: number
  onopen: (() => void) | null
  onerror: (() => void) | null
  addEventListener(type: string, listener: (event: SessionEventFrame) => void): void
  close(): void
}

export type EventSourceFactory = (url: string) => EventSourceLike

/** EventSource readyState numbers (WHATWG). */
const CLOSED = 2

type EventSourceCtor = new (url: string) => EventSourceLike

/** The browser runtime's EventSource, looked up at CALL time (tests stub
 *  it via the global). A runtime without one throws — the caller decides
 *  the fallback (the interval tick stays the liveness lane anyway). */
function defaultEventSourceFactory(url: string): EventSourceLike {
  const ctor = (globalThis as unknown as Record<string, unknown>)['EventSource']
  if (typeof ctor !== 'function') {
    throw new Error('EventSource unavailable in this runtime')
  }
  return new (ctor as EventSourceCtor)(url)
}

/** The SSE event names this module subscribes to when the host does not
 *  name its own (the P6 vocabulary — a closed server-side frozenset). */
export const SESSION_EVENT_NAMES = ['entity_changed', 'fact_changed'] as const

export interface SessionEventStreamOptions {
  /** The SSE endpoint (path or absolute URL — the api serves
   *  `/mg/events`; the webapp passes it same-origin). */
  path: string
  /** Which SSE event names carry notifications (default
   *  {@link SESSION_EVENT_NAMES}). */
  eventNames?: readonly string[]
  /** Fires for every well-formed notification, in arrival order. */
  onChange: (eventName: string, payload: SessionChangeEventPayload) => void
  /** Stream-state transitions (connecting → open → down/closed). */
  onStateChange?: (state: SessionEventStreamState) => void
  /** Injectable EventSource constructor (tests; default
   *  `globalThis.EventSource` — absent there, construction throws and
   *  the host falls back to its interval posture). */
  eventSourceFactory?: EventSourceFactory
}

/** Parse one notification frame's `data:` JSON. A notification is never
 *  trusted: anything that is not `{changes: [{uuid, ...}]}`-shaped is
 *  dropped whole; per-entry, only entries carrying a string uuid survive
 *  (server truncation stamps ride as their own entry). */
export function parseSessionChangeEvent(raw: string): SessionChangeEventPayload | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const changesRaw = (parsed as Record<string, unknown>)['changes']
  if (!Array.isArray(changesRaw)) return null
  const changes: SessionEventChange[] = []
  for (const entry of changesRaw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    if (typeof record['uuid'] !== 'string' || record['uuid'].length === 0) continue
    const change: SessionEventChange = { uuid: record['uuid'] }
    if (typeof record['tbl'] === 'string') change['tbl'] = record['tbl']
    if (
      record['kind'] === 'insert' || record['kind'] === 'update' || record['kind'] === 'delete'
    ) {
      change['kind'] = record['kind']
    }
    if (typeof record['seq'] === 'number' && Number.isFinite(record['seq'])) {
      change['seq'] = record['seq']
    }
    changes.push(change)
  }
  // Every real payload names at least one changed uuid (the api publishes
  // only when its sweep found changes, and truncation never strips them);
  // a frame whose every entry failed validation is malformed whole.
  if (changes.length === 0) return null
  return { changes }
}

export class SessionEventStream {
  private readonly options: SessionEventStreamOptions
  private source: EventSourceLike | null = null
  /** Neutral start so the constructor's open() records the
   *  'connecting' transition through the same setState path. */
  private stateValue: SessionEventStreamState = 'closed'

  constructor(options: SessionEventStreamOptions) {
    this.options = options
    this.open()
  }

  /** Current stream state (informational — liveness never DEPENDS on
   *  the stream; the interval tick is the fallback by design). */
  get state(): SessionEventStreamState {
    return this.stateValue
  }

  /** True when the underlying source gave up for good (the browser
   *  closes EventSource on refused auth; native retry only covers
   *  transport blips). The host revives after a successful pull (e.g.
   *  post re-auth) when it wants the push lane back. */
  get isClosed(): boolean {
    return this.stateValue === 'closed'
  }

  /** (Re-)open the subscription. A no-op while a source is live. */
  open(): void {
    if (this.source !== null) return
    const factory = this.options.eventSourceFactory ?? defaultEventSourceFactory
    const source = factory(this.options.path)
    this.source = source
    this.setState('connecting')
    source.onopen = () => this.setState('open')
    source.onerror = () => {
      if (source.readyState === CLOSED) this.setState('closed')
      else this.setState('down')
    }
    for (const name of this.options.eventNames ?? SESSION_EVENT_NAMES) {
      source.addEventListener(name, (event: SessionEventFrame) => {
        const payload = parseSessionChangeEvent(typeof event.data === 'string' ? event.data : '')
        if (payload !== null) this.options.onChange(name, payload)
      })
    }
  }

  /** One revive attempt for a CLOSED stream (auth came back, the api
   *  re-deployed): close the dead source and re-open. A no-op while
   *  connected, connecting, or in a native-retry `down`. */
  revive(): void {
    if (this.stateValue !== 'closed') return
    this.close()
    this.open()
  }

  close(): void {
    if (this.source === null) return
    const source = this.source
    this.source = null
    source.onopen = null
    source.onerror = null
    source.close()
    this.setState('closed')
  }

  private setState(state: SessionEventStreamState): void {
    if (this.stateValue === state) return
    this.stateValue = state
    this.options.onStateChange?.(state)
  }
}
