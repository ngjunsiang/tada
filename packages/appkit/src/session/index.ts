/**
 * The `session` adapter (client-platform spec §5.2, `provisional
 * (2026-12-14)`): the webapp write lane's SDK half, shared by the tada and
 * billy webapps through `@memogarden/appkit`.
 *
 * - {@link CoreReplicaClient} — the replica: hydrate/refresh from `/mg`
 *   queries keyed on GLOBAL uuids from birth, refresh-on-focus/visibility
 *   via injected {@link RefreshTrigger}s, a plain read model
 *   (get/byType/all/subscribe). P4: the probe-v2 stamp carries the
 *   per-plane change_log seq ({@link ReplicaProbe.maxSeq}) and
 *   {@link CoreReplicaClient.refreshDelta} walks only the range since the
 *   caller's cursors — the full walk stays the cold-start path.
 * - {@link OutboxClient} — the write lane: translated effects
 *   (create/edit/fact-pair builders), a crash-safe journal
 *   (persist-before-send / mark-after-ack), idempotent replay through the
 *   session-drain lane (`POST /mg/drain` + `X-MG-CSRF`), chunked ≤1000,
 *   topo-ordered, with results fed back to the replica key space.
 * - {@link InMemorySessionStorage} — the reference storage backend for
 *   tests; the browser IndexedDB binding is the caller's (C4).
 * - {@link SessionEventStream} — the push half (P6 entity-change SSE):
 *   hold the `/mg/events` subscription, parse notification payloads
 *   defensively, surface stream state. The host wires each notification
 *   to its own delta tick; the interval stays the liveness fallback.
 *
 * APP-AGNOSTIC, zero npm deps, zero `@tada/*` imports, zero `node:`
 * builtins — transport and storage are INJECTED.
 */

export {
  CoreReplicaClient,
  LAST_REFRESH_META_KEY,
} from './replica.js'
export type { CoreReplicaClientOptions } from './replica.js'

export {
  OutboxClient,
  buildCreateEffect,
  buildEditEffect,
  buildFactPairEffect,
  buildLiveNoteEffect,
  buildRelationRemoveEffect,
  buildRetargetEffect,
  buildRetireEffect,
  eventInternalUuid,
  liveNoteInternalUuid,
  noteInternalUuid,
} from './outbox.js'
export type {
  CreateEffectInput,
  EditEffectInput,
  FactPairEffectInput,
  LiveNoteEffectInput,
  OutboxClientOptions,
  RelationRemoveEffectInput,
  RetireEffectInput,
  RetargetNoteEffectInput,
} from './outbox.js'

/**
 * The cleared-notes registry + §6 edge gate semantics (tada#11 clearing
 * switch, `provisional(2026-12-31)`): the entry shape, the predicate, the
 * re-add version rule, and the edge gate — shared by both surfaces; each
 * surface owns its own persistence store.
 */
export {
  edgeGateDisqualifies,
  findNoteClearEntry,
  latestNoteRow,
  noteCleared,
  noteVersionOfRow,
  postClearVersion,
} from './note-clear.js'
export type { NoteClearEntry, NoteClearRow } from './note-clear.js'

export { InMemorySessionStorage } from './storage-memory.js'
export { MAX_QUERY_PAGE_RECORDS } from './limits.js'

/**
 * `SessionEventStream` — the session adapter's PUSH half (P6
 * entity-change SSE): hold the `/mg/events` subscription, parse
 * notification payloads defensively, surface stream state. The host
 * wires each notification to its own delta tick; the interval stays the
 * liveness fallback.
 */
export {
  SESSION_EVENT_NAMES,
  SessionEventStream,
  parseSessionChangeEvent,
} from './events.js'
export type {
  EventSourceFactory,
  EventSourceLike,
  SessionChangeEventPayload,
  SessionEventChange,
  SessionEventStreamOptions,
  SessionEventStreamState,
} from './events.js'

export type {
  CsrfProvider,
  OutboxEffect,
  OutboxEffectKind,
  OutboxFlushSummary,
  OutboxJournalEntry,
  RefreshTrigger,
  ReplicaChange,
  ReplicaChunk,
  ReplicaDeltaCursors,
  ReplicaDeltaFirstPage,
  ReplicaDeltaProbe,
  ReplicaDeltaProbeAnswer,
  ReplicaDeltaSummary,
  ReplicaKind,
  ReplicaProbe,
  ReplicaProbeState,
  ReplicaRecord,
  ReplicaRefreshSummary,
  ReplicaWalkTotals,
  SessionClientOptionsBase,
  SessionStorageAdapter,
} from './types.js'
