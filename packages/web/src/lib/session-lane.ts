/**
 * The webapp write lane (slice 5.1c C4; client-platform spec §5.2 session
 * adapter + §7.2 Core-era flip + §7.3 session-drain lane; rulings 2026-12-14,
 * notes/webapp-write-lane-design.md §3). Composition of the C3 appkit
 * session clients with tada's browser replica:
 *
 *   IdbSessionStorage (session-idb.ts) — the §5.3 "IndexedDB cache + outbox"
 *   CoreReplicaClient — hydrate/refresh Task + Recurrence + the Event/Note
 *     fact journal (metadata.source = 'tada'), global-uuid keyed
 *   OutboxClient — translated effects (create / edit / fact-pair), the
 *     crash-safe journal, idempotent replay through POST /mg/drain with the
 *     BFF cookie + X-MG-CSRF (the Referer of the same-origin fetch carries
 *     the /apps/tada/ slug binding — C2's lane)
 *
 * The UI keeps reading the tada replica (sync-store.ts, @tada/core
 * dispatchers): sessionPull projects replica rows onto tada Items
 * (mg.ts adapters, degrade-not-fabricate) and applies them as a full
 * replace; queueMutation translates an applied op into effects and
 * enqueues them (OutboxClient.optimisticApply mirrors them into the
 * appkit replica, whose flush feedback re-keys rows on the minted
 * globals). Facts render as snapshot days (wireframe, R1): a completed
 * / cancelled occurrence becomes a snapshot entry on its `metadata.day`.
 *
 * Core is the truth; refresh-on-focus converges (§5.2 v1 liveness).
 * Nothing here ever speaks /cmd or sync.pull (platform mode hard-gates
 * those in sync-engine.ts).
 */
import {
  CoreReplicaClient,
  OutboxClient,
  buildCreateEffect,
  buildEditEffect,
  buildFactPairEffect,
  type OutboxEffect,
  type OutboxFlushSummary,
  type ReplicaProbe,
  type ReplicaRecord,
} from '@memogarden/appkit/session'
import type { Item, Snapshot, SnapshotEntry } from '@tada/core'

import { isWebappMode } from './base.js'
import { DEFAULT_TADA_ZONE, entityToItem, entityToTemplate, utcIsoToNaive, MgAuthError } from './mg.js'
import { IdbSessionStorage } from './session-idb.js'
import { authSessionDead, cachedCsrfToken, raiseSessionDead } from './session.js'
import { flushTriggerQueue } from './session-triggers.js'
import { localStore } from './sync-store.js'
import { invalidateReadQueries } from './sync-engine.js'
import { refreshWriteLaneFlag, writeLaneActive } from './write-lane.js'

const APP_ID = 'tada'

// ============================================================================
// Lazy client composition (one lane per tab)
// ============================================================================

let lane: { replica: CoreReplicaClient; outbox: OutboxClient; storage: IdbSessionStorage } | null = null

export function sessionLane(): {
  replica: CoreReplicaClient
  outbox: OutboxClient
  storage: IdbSessionStorage
} {
  if (lane) return lane
  const storage = new IdbSessionStorage()
  const replica = new CoreReplicaClient({
    appId: APP_ID,
    storage,
    entityTypes: ['Task', 'Recurrence'],
    includeFacts: true,
    fetch: (...args) => globalThis.fetch(...args),
    getCsrfToken: () => cachedCsrfToken() ?? undefined,
  })
  const outbox = new OutboxClient({
    appId: APP_ID,
    storage,
    fetch: (...args) => globalThis.fetch(...args),
    getCsrfToken: () => cachedCsrfToken() ?? undefined,
    deviceLabel: 'tada-webapp',
    // The optimistic row the flush feedback converges lives here — the UI's
    // own optimistic view is the tada replica (sync-store), projected below.
    optimisticApply: true,
    onReplicaChange: (keys, reason) => replica.notify({ keys, reason }),
  })
  lane = { replica, outbox, storage }
  return lane
}

/** Test hook: drop the composed lane (fresh storage next composition). */
export function resetSessionLane(): void {
  lane = null
}

// ============================================================================
// Item → Core payload projection (the electron mapping.ts analog, web-side)
// ============================================================================

/** Naive local wall time ("2026-12-15T09:00") in `zone` → UTC ISO with a
 *  Python-isoformat `+00:00` suffix (the importer/drain wire shape). Two-pass
 *  Intl offset resolution; null on unparsable input — absence is honest. */
export function naiveToUtcIso(naive: string, zone: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/.exec(naive)
  if (!m) return null
  const asUtc = Date.parse(`${naive}:00Z`)
  if (Number.isNaN(asUtc)) return null
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const offsetOf = (t: number): number => {
    const parts = fmt.formatToParts(new Date(t))
    const get = (ty: string) => Number(parts.find((p) => p.type === ty)?.value ?? '0')
    return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - t
  }
  const t = asUtc - offsetOf(asUtc - offsetOf(asUtc))
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, '+00:00')
}

function isoOrNull(naive: string | undefined, zone: string): string | null {
  return naive === undefined ? null : naiveToUtcIso(naive, zone)
}

function itemZone(item: Item): string {
  return typeof item.timeZone === 'string' && item.timeZone.length > 0 ? item.timeZone : DEFAULT_TADA_ZONE
}

/** One tada item → the full-mirror Task payload (electron mapping.ts
 *  itemToTaskPayload's projections; `app_local` never leaves the client and
 *  the webapp carries no legacy raw items to begin with). */
export function taskPayload(item: Item): Record<string, unknown> {
  const zone = itemZone(item)
  return {
    source_id: item.uid,
    title: item.title,
    kind: item.kind ?? 'task',
    status: item.status ?? 'confirmed',
    start_at: isoOrNull(item.start, zone),
    duration: item.duration ?? null,
    time_zone: zone,
    appear_after: item.appearAfter ?? null,
    notify: item.notify ?? null,
    focus: item.focus ?? null,
    tags: item.tags ?? [],
    recurrence_of: item.recurrenceOf ?? null,
    follows_from: item.followedFrom ?? null,
  }
}

/** One series template → the full-mirror Recurrence payload. */
export function recurrencePayload(template: Item): Record<string, unknown> {
  const zone = itemZone(template)
  return {
    source_id: template.uid,
    title: template.title,
    kind: template.kind ?? 'task',
    rrule: template.recurrenceRule,
    start_at: isoOrNull(template.start, zone),
    duration: template.duration ?? null,
    time_zone: zone,
    notify: template.notify ?? null,
    tags: template.tags ?? [],
  }
}

/** The relation entries of a projected payload (recurrence_of / follows_from
 *  → drain-lane relations whose internal targets resolve server-side via
 *  in-batch overlay or the persisted refs mapping). */
function relationsOf(item: Item): Array<{ relation_type: string; target: string }> {
  const relations: Array<{ relation_type: string; target: string }> = []
  if (item.recurrenceOf) relations.push({ relation_type: 'recurrence_of', target: item.recurrenceOf })
  if (item.followedFrom) relations.push({ relation_type: 'follows_from', target: item.followedFrom })
  return relations
}

// ============================================================================
// Op → effects translation (runs AFTER the local apply, so the resolved
// final items and the done/cancel results are the translation's inputs)
// ============================================================================

/** Uids the op itself targets (ref "@<start>" occurrence suffixes stripped —
 *  the materialized occurrence lands under its own uid, which the dispatch
 *  RESULT carries; done resolves through the result alone, never here). */
export function candidateUids(op: string, args: Record<string, unknown>): string[] {
  const candidates: string[] = []
  const push = (ref: unknown) => {
    if (typeof ref === 'string' && ref.length > 0) {
      const uid = ref.split('@')[0]
      if (uid) candidates.push(uid)
    }
  }
  push(args['ref'])
  push(args['uid'])
  push(args['adopt'])
  if (op === 'link' && Array.isArray(args['refs'])) {
    for (const ref of args['refs'] as unknown[]) push(ref)
  }
  return [...new Set(candidates)]
}

export async function itemOf(uid: string): Promise<Item | null> {
  return (await localStore.memory.getItem(uid)) ?? (await localStore.memory.getTemplate(uid))
}

async function isTemplateRow(uid: string): Promise<boolean> {
  return (await localStore.memory.getTemplate(uid)) !== null
}

/** Effects for one applied op. Returns [] when the op changed nothing that
 *  drains (e.g. an alreadyDone completion — no new snapshot entry exists).
 *
 *  Candidate policy: `done` resolves through its RESULT only (a
 *  `<seriesUid>@<start>` ref materializes an occurrence; the series template
 *  itself is never touched — resolving the ref would amend the wrong row).
 *  Every other op resolves its args' refs pre-dispatch and reads the final
 *  items post-dispatch. Created uids (minted by mintArgs) produce
 *  entity-create effects; touched existing uids produce full-mirror amends
 *  (the desktop lane's posture: every write op re-projects the record). */
export async function translateMutation(
  op: string,
  finalArgs: Record<string, unknown>,
  mintedUids: string[],
  result: {
    type: string
    item?: Item | undefined
    isTemplate?: boolean | undefined
    snapshotDate?: string | undefined
    alreadyDone?: boolean | undefined
  },
): Promise<OutboxEffect[]> {
  const effects: OutboxEffect[] = []
  const pushEntityEffect = async (uid: string) => {
    const item = await itemOf(uid)
    if (!item) return
    const template = await isTemplateRow(uid)
    const type = template ? 'Recurrence' : 'Task'
    const payload = template ? recurrencePayload(item) : taskPayload(item)
    const relations = relationsOf(item)
    if (mintedUids.includes(uid)) {
      effects.push(
        buildCreateEffect(APP_ID, {
          internalUuid: uid,
          type,
          data: payload,
          relations: relations.length > 0 ? relations : undefined,
          clientCreatedAt: naiveToUtcIso(item.createdAt, itemZone(item)) ?? undefined,
          clientUpdatedAt: naiveToUtcIso(item.updatedAt, itemZone(item)) ?? undefined,
        }),
      )
      return
    }
    // Amend addressing (refs-preferred, core_-fallback — the C3 documented
    // choice): a replica row carrying refs.tada = uid has the drain mapping →
    // address by the original internal uuid (refs-replay path); a record
    // Core holds WITHOUT a ref (importer-era) is addressed by its global
    // uuid (C2 amend-by-global contract); neither → the record is an
    // offline create still pending in the outbox — address by the pending
    // internal uuid, whose create the same flush topo-orders first.
    const { replica } = sessionLane()
    const byRef = await replica.getByClientRef(uid)
    let clientRef: string | undefined
    let targetGlobalUuid: string | undefined
    let replicaUuid: string | undefined
    if (byRef) {
      clientRef = uid
      replicaUuid = byRef.uuid
    } else {
      const match = (await replica.byType(type)).find((r) => r.data['source_id'] === uid)
      if (match) {
        targetGlobalUuid = match.uuid
        replicaUuid = match.uuid
      } else {
        clientRef = uid
      }
    }
    effects.push(buildEditEffect(APP_ID, { type, set: payload, clientRef, targetGlobalUuid, replicaUuid }))
  }

  if (op === 'done') {
    if (result.item) await pushEntityEffect(result.item.uid)
  } else {
    for (const uid of candidateUids(op, finalArgs)) await pushEntityEffect(uid)
  }

  // Fact pair for completed / cancelled occurrences (R1): the snapshot entry
  // the dispatcher just wrote is the translation's source, keeping the
  // webapp's fact shapes byte-compatible with the importer + desktop feeder.
  const day = result.snapshotDate
  if ((op === 'done' || op === 'cancel') && typeof day === 'string' && !(op === 'done' && result.alreadyDone)) {
    const pair = await factPairForEntry(result.item?.uid, day)
    if (pair) effects.push(pair)
  }
  return effects
}

/** The fact-pair effect for the snapshot entry an apply just wrote, or null
 *  when the entry is not in the replica (degrade-not-fabricate). */
async function factPairForEntry(uid: string | undefined, day: string): Promise<OutboxEffect | null> {
  if (!uid) return null
  const snap = await localStore.memory.getSnapshot(day)
  const entry = snap?.entries.find((e) => e.uid === uid)
  if (!entry) return null
  const zone = snap?.timeZone ?? DEFAULT_TADA_ZONE
  const resolvedAt = naiveToUtcIso(entry.at, zone)
  if (!resolvedAt) return null
  const startUtc = entry.start ? naiveToUtcIso(entry.start, zone) : null
  const endsUtc =
    entry.start && entry.duration ? endsAtUtcIso(entry.start, entry.duration, zone) : null
  const data: Record<string, unknown> = {
    source_id: entry.uid,
    title: entry.title,
    kind: entry.kind,
  }
  if (startUtc) data['start_at'] = startUtc
  if (endsUtc) data['ends_at'] = endsUtc
  if (entry.tags.length > 0) data['tags'] = entry.tags
  const status = entry.outcome === 'cancelled' ? 'cancelled' : 'completed'
  const canonicalAt = status === 'completed' ? resolvedAt : (startUtc ?? resolvedAt)
  const notes = entry.notes ?? ''
  return buildFactPairEffect(APP_ID, {
    uid: entry.uid,
    day,
    // metadata.status + resolved_at mirror the importer/desktop fact shape
    // (metadata.source + metadata.day are builder-owned).
    event: { data, metadata: { status, resolved_at: resolvedAt }, canonical_at: canonicalAt },
    ...(notes.trim()
      ? { note: { data: { description: notes }, metadata: { task_source_id: entry.uid }, canonical_at: canonicalAt } }
      : {}),
  })
}

/** start + ISO duration → EXCLUSIVE ends_at UTC (translate.py grammar; null
 *  on an unparseable duration — a bad slot must not corrupt the fact). */
function endsAtUtcIso(startNaive: string, duration: string, zone: string): string | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration.trim())
  if (!m) return null
  const start = Date.parse(`${startNaive}:00Z`)
  if (Number.isNaN(start)) return null
  // naiveToUtcIso of the start, then add the duration — compose via the zone
  // math by converting the (already local) start first.
  const startIso = naiveToUtcIso(startNaive, zone)
  if (!startIso) return null
  const startMs = Date.parse(startIso.replace('+00:00', 'Z'))
  const ms =
    startMs +
    (m[1] ? Number(m[1]) * 86_400_000 : 0) +
    (m[2] ? Number(m[2]) * 3_600_000 : 0) +
    (m[3] ? Number(m[3]) * 60_000 : 0) +
    (m[4] ? Number(m[4]) * 1_000 : 0)
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00')
}

/** Enqueue the translated effects (the durable journal). Public so the sync
 *  engine's write-lane path can persist right after its local apply. */
export async function enqueueEffects(effects: OutboxEffect[]): Promise<void> {
  const { outbox } = sessionLane()
  for (const effect of effects) {
    await outbox.enqueue(effect)
  }
}

// ============================================================================
// Facts wireframe (R1): Event/Note facts → snapshot days for the done rails
// ============================================================================

/** Build snapshot days from the replica's Event/Note facts. A completed or
 *  cancelled occurrence (metadata.status, metadata.day) becomes a snapshot
 *  entry on that day; a Note rides along as the entry's notes. Wireframe
 *  scope: past-day done rails reflect completed history; no view rebuilds. */
export function snapshotsFromFacts(rows: ReplicaRecord[]): Snapshot[] {
  const events = rows.filter((r) => r.kind === 'fact' && r.type === 'Event')
  const noteByEvent = new Map<string, string>()
  for (const row of rows) {
    if (row.kind !== 'fact' || row.type !== 'Note') continue
    const relations = row.data['relations']
    const containedBy =
      Array.isArray(relations)
        ? relations
            .filter((r) => r !== null && typeof r === 'object')
            .map((r) => (r as Record<string, unknown>)['target'])
            .find((t): t is string => typeof t === 'string')
        : undefined
    const description = row.data['description']
    if (containedBy && typeof description === 'string') noteByEvent.set(containedBy, description)
  }
  const byDay = new Map<string, Snapshot>()
  for (const event of events) {
    const day = event.metadata?.['day']
    const status = event.metadata?.['status']
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    if (status !== 'completed' && status !== 'cancelled') continue
    const data = event.data
    const uid = data['source_id']
    const title = data['title']
    if (typeof uid !== 'string' || typeof title !== 'string') continue
    const resolved = utcIsoToNaive(event.metadata?.['resolved_at'], DEFAULT_TADA_ZONE)
    const start = utcIsoToNaive(data['start_at'], DEFAULT_TADA_ZONE)
    const duration = typeof data['duration'] === 'string' ? data['duration'] : undefined
    const tags = Array.isArray(data['tags'])
      ? (data['tags'] as unknown[]).filter((t): t is string => typeof t === 'string')
      : []
    const entry: SnapshotEntry = {
      uid,
      title,
      kind: data['kind'] === 'event' ? 'event' : 'task',
      outcome: status === 'cancelled' ? 'cancelled' : 'done',
      at: resolved ?? start ?? '1970-01-01T00:00',
      tags,
      ...(start ? { start } : {}),
      ...(duration ? { duration } : {}),
      ...(noteByEvent.has(event.uuid) ? { notes: noteByEvent.get(event.uuid) } : {}),
    }
    const snap = byDay.get(day) ?? { date: day, timeZone: DEFAULT_TADA_ZONE, entries: [] }
    if (!snap.entries.some((e) => e.uid === uid)) snap.entries.push(entry)
    byDay.set(day, snap)
  }
  return [...byDay.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

// ============================================================================
// The pull (refresh) + flush (replay) lanes
// ============================================================================

export interface SessionPullOutcome {
  entities: number
  facts: number
  /** Entity rows the adapter could not project (skipped, never invented). */
  skipped: number
  /** P3: the probe matched the last completed walk's stamp — the full walk
   *  (and the apply + invalidation with it) was skipped; three one-row
   *  queries were the whole pull. */
  probeSkipped?: boolean
}

/** The session IDB meta key holding the last COMPLETED walk's probe stamp. */
const PROBE_META_KEY = 'last-walk-probe'

/** Key-order-stamp equality: both sides are constructed by the same
 *  deterministic shape (entityTypes order, facts last), so a stringify
 *  compare is exact; structured clone round-trips preserve it. */
function probeStampEquals(stored: unknown, probe: ReplicaProbe): boolean {
  if (stored === null || typeof stored !== 'object') return false
  return JSON.stringify(stored) === JSON.stringify(probe)
}

/** One write-lane pull: /mg refresh (C3 replica) + projection onto the tada
 *  replica as a full replace (stale uids not in the answer are gone —
 *  optimistic pending rows project through and survive). Failures never
 *  blank cached views; MgAuthError propagates to the caller's banner lane.
 *
 *  P3 probe-before-walk: three one-row queries ({total, newestUuid} per
 *  walked query — readly's cheapest-freshness pattern) gate the full walk.
 *  Unchanged Core → the pull IS just the probe (no refresh, no apply, no
 *  invalidation). Changed → the walk runs and only a COMPLETED walk+apply
 *  stamps the probe, so a killed walk leaves the stamp unset and the next
 *  trigger walks again. Probe failure throws (conservative: the caller keeps
 *  its previous state and the next tick retries). A pure in-place entity
 *  amend is invisible to {total, newestUuid} — documented P4 gap; the flush
 *  path's own facts/entity writes move the probe for everything the lane
 *  authors.
 *
 *  UX-P8 progressive hydration: the walk now RENDERS AS IT WALKS. Each
 *  durable chunk the replica emits (entity type put / fact-journal flush)
 *  is applied to the visible store while the walk is still running — the
 *  server already delivers facts newest-first (`realized_at DESC`; entities
 *  `created_at DESC`), so today's days populate first and the deep importer
 *  backfill trails. A walk the phone's lifecycle kills mid-journal keeps
 *  every ALREADY-APPLIED day on screen (no deletions, no stamp — the next
 *  tick re-walks and converges). Walk progress rides the store's
 *  `walkProgress` for the status chip; the chip state clears in a `finally`
 *  (success or failure), while the applied days persist. */
export async function sessionPull(): Promise<SessionPullOutcome> {
  const { replica, storage } = sessionLane()
  const probe = await replica.probe()
  if (probeStampEquals(await storage.getMeta(PROBE_META_KEY), probe)) {
    return { entities: 0, facts: 0, skipped: 0, probeSkipped: true }
  }
  const factsTotal = typeof probe.facts?.total === 'number' ? probe.facts.total : null
  // Walk-scoped progressive state. A day's rows can straddle chunk
  // boundaries, so each fact chunk re-projects the ACCUMULATED fact rows and
  // applies only the days whose day-snapshot changed — the whole-day replace
  // semantics of applySyncPull(full:false) stay correct and monotone. The
  // per-day signature is the projected entries JSON: entry count, uid set,
  // order, and Note-attached notes all move it (cheap; days are small).
  const accumulatedFacts: ReplicaRecord[] = []
  const appliedDaySignatures = new Map<string, string>()

  const applyEntityChunk = async (type: string, records: ReplicaRecord[]): Promise<void> => {
    const items: Item[] = []
    const series: Item[] = []
    for (const row of records) {
      const item = type === 'Recurrence' ? entityToTemplate(row) : entityToItem(row)
      // Degrade-not-fabricate, same as the end apply — non-projectable rows
      // are NOT counted here (the converged end apply recounts from
      // replica.all(); a killed walk never returns an outcome anyway).
      if (!item) continue
      if (type === 'Recurrence') series.push(item)
      else items.push(item)
    }
    if (items.length === 0 && series.length === 0) return
    const changed = await localStore.applySyncPull({
      type: 'sync',
      full: false,
      items,
      series,
      snapshots: [],
      deletedItems: [],
      deletedSeries: [],
      syncCursor: 0,
      dbEpoch: 'session-lane',
      hasMore: false,
      nextCursor: null,
      zone: DEFAULT_TADA_ZONE,
    })
    if (changed) invalidateReadQueries()
  }

  const applyFactChunk = async (records: ReplicaRecord[]): Promise<void> => {
    accumulatedFacts.push(...records)
    const snapshots = snapshotsFromFacts(accumulatedFacts)
    const changedDays: Snapshot[] = []
    const changedSignatures = new Map<string, string>()
    for (const snap of snapshots) {
      const signature = JSON.stringify(snap.entries)
      if (appliedDaySignatures.get(snap.date) === signature) continue
      changedSignatures.set(snap.date, signature)
      changedDays.push(snap)
    }
    const daysHydrated = new Set(
      accumulatedFacts
        .map((r) => r.metadata?.['day'])
        .filter((day): day is string => typeof day === 'string'),
    ).size
    localStore.setWalkProgress({
      phase: 'facts',
      factsApplied: accumulatedFacts.length,
      factsTotal,
      daysHydrated,
    })
    if (changedDays.length === 0) return
    const changed = await localStore.applySyncPull({
      type: 'sync',
      full: false,
      items: [],
      series: [],
      snapshots: changedDays,
      deletedItems: [],
      deletedSeries: [],
      syncCursor: 0,
      dbEpoch: 'session-lane',
      hasMore: false,
      nextCursor: null,
      zone: DEFAULT_TADA_ZONE,
    })
    // Commit the day signatures only AFTER the apply resolved: a failed
    // apply (the walker counts it into chunkApplyErrors and continues) must
    // leave the day unmarked, so a later chunk re-applies it.
    for (const [date, signature] of changedSignatures) appliedDaySignatures.set(date, signature)
    if (changed) invalidateReadQueries()
  }

  localStore.setWalkProgress({ phase: 'entities', factsApplied: 0, factsTotal, daysHydrated: 0 })
  try {
    const summary = await replica.refresh({
      onChunk: (chunk) =>
        chunk.kind === 'entity' ? applyEntityChunk(chunk.type, chunk.records) : applyFactChunk(chunk.records),
    })
    const rows = await replica.all()
    const items: Item[] = []
    const series: Item[] = []
    let skipped = summary.skipped
    for (const row of rows) {
      if (row.kind !== 'entity') continue
      const item = row.type === 'Recurrence' ? entityToTemplate(row) : entityToItem(row)
      if (!item) {
        skipped += 1
        continue
      }
      if (row.type === 'Recurrence') series.push(item)
      else items.push(item)
    }
    const snapshots = snapshotsFromFacts(rows)
    // P1 deletion propagation: the completed walk IS the truth snapshot — the
    // replica rows it found absent are retired/deleted in Core (and already
    // deleted from the replica), so their PROJECTED uids must leave the UI
    // store too. applySyncPull honors the arrays under full:true (belt and
    // braces: the full replace would drop them anyway, but the explicit
    // deletion is the contract the zz staleness fix pins).
    const deletedItems: string[] = []
    const deletedSeries: string[] = []
    for (const row of summary.deletedEntities) {
      const uid = row.data['source_id']
      if (typeof uid !== 'string' || uid.length === 0) continue
      if (row.type === 'Recurrence') deletedSeries.push(uid)
      else deletedItems.push(uid)
    }
    await localStore.applySyncPull({
      type: 'sync',
      full: true,
      items,
      series,
      snapshots,
      deletedItems,
      deletedSeries,
      syncCursor: 0,
      dbEpoch: 'session-lane',
      hasMore: false,
      nextCursor: null,
      zone: DEFAULT_TADA_ZONE,
    })
    invalidateReadQueries()
    // Stamp AFTER the completed walk + apply: a killed walk (or a failed
    // apply) leaves the previous stamp, so the next trigger walks again.
    await storage.setMeta(PROBE_META_KEY, probe)
    return { entities: items.length + series.length, facts: summary.facts, skipped }
  } finally {
    // Cleared on success AND failure: a killed walk keeps its applied days
    // visible (that is the UX point) but the walk is over — the chip's
    // hydrating state must not outlive it. The existing flushSessionLane
    // catch keeps the error posture; the next tick re-walks.
    localStore.setWalkProgress(null)
  }
}

export interface SessionFlushOutcome {
  flushed: number
  remaining: number
  authExpired: boolean
  /** First rejected effect (already flagged in the journal, never replayed). */
  rejected?: { effect_id: string; reason: string }
}

/** One write-lane flush: replay the outbox through the session-drain lane,
 *  then converge the replica from Core. Auth death pauses (status chip +
 *  banner); rejected effects surface in the non-blocking banner and are
 *  never replayed (journal state `rejected`). */
export async function flushSessionLane(): Promise<SessionFlushOutcome> {
  await localStore.ensureReady()
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    localStore.setSyncStatus('offline')
    return { flushed: 0, remaining: await pendingCount(), authExpired: false }
  }
  // S9 posture: recovering from auth-expired — probe before replaying.
  if (localStore.snapshotState().syncStatus === 'auth-expired') {
    if (await authSessionDead()) return { flushed: 0, remaining: await pendingCount(), authExpired: true }
    localStore.setSyncError(null)
    localStore.setSyncStatus('idle')
  }
  localStore.setSyncStatus('syncing')
  try {
    const summary: OutboxFlushSummary = await sessionLane().outbox.flush()
    const rejected = await firstRejected()
    if (rejected) {
      localStore.setSyncError(`queued change rejected — ${rejected.reason}`)
    } else {
      localStore.setSyncError(null)
    }
    localStore.setSyncStatus(rejected !== null ? 'error' : (await pendingCount()) > 0 ? 'pending' : 'idle')
    // Core truth convergence: refresh right after a flush (mirrors the
    // legacy engine's post-flush pull; failures degrade to the cached view).
    // AUTH DEATH PROPAGATES (C5 fix, E2E S17): a 401 here is the session's
    // verdict — swallowing it left an unauthenticated lane silently inert
    // (capture surfaces live, no banner, no login path). Other refresh
    // failures keep the flushed posture; the next focus refreshes again.
    try {
      await sessionPull()
      if (rejected === null) localStore.setSyncStatus((await pendingCount()) > 0 ? 'pending' : 'idle')
    } catch (err) {
      if (isUnauthorized(err) || err instanceof MgAuthError) throw err
      /* keep the flushed posture; the next focus refreshes again */
    }
    // The notify → Trigger lane (Slice B half 2) rides the flush AFTER
    // the outbox + refresh: queued effects whose targets just landed in
    // Core now resolve. Never throws into the flush outcome.
    try {
      await flushTriggerQueue()
    } catch {
      /* unresolved effects stay queued for the next flush */
    }
    return {
      flushed: summary.applied + summary.replayed,
      remaining: await pendingCount(),
      authExpired: false,
      ...(rejected ? { rejected } : {}),
    }
  } catch (err) {
    // An explicit 401 from the platform (appkit's PlatformHttpError carries
    // the status; the mg lane's MgAuthError shape too): the session is dead —
    // raise the LoginPanel banner and pause the outbox.
    if (isUnauthorized(err) || err instanceof MgAuthError) {
      raiseSessionDead()
      localStore.setSyncStatus('auth-expired')
      localStore.setSyncError(null)
      return { flushed: 0, remaining: await pendingCount(), authExpired: true }
    }
    if (await authSessionDead()) {
      localStore.setSyncStatus('auth-expired')
      localStore.setSyncError(null)
      return { flushed: 0, remaining: await pendingCount(), authExpired: true }
    }
    localStore.setSyncStatus(navigator.onLine === false ? 'offline' : 'error')
    localStore.setSyncError(err instanceof Error ? err.message : 'sync failed')
    return { flushed: 0, remaining: await pendingCount(), authExpired: false }
  }
}

/** True for an appkit PlatformHttpError carrying a 401 status (the
 *  session-drain / mg lane's explicit "session dead" verdict). */
function isUnauthorized(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    (err as { status?: unknown }).status === 401
  )
}

async function pendingCount(): Promise<number> {
  return (await sessionLane().outbox.pending()).length
}

async function firstRejected(): Promise<{ effect_id: string; reason: string } | null> {
  for (const entry of await sessionLane().outbox.entries()) {
    if (entry.state !== 'rejected') continue
    const reason = entry.results?.find((r) => r.status === 'rejected')?.reason ?? entry.last_error ?? 'rejected'
    return { effect_id: entry.effect_id, reason }
  }
  return null
}

/** The webapp pull entry point (boot + comeback triggers, via companion.ts):
 *  re-probe the flip flag first, then either run the write lane (flush +
 *  refresh) or keep the 5.1b viewer pull. Returns the lane decision for
 *  tests. */
export async function webappPull(): Promise<'viewer' | 'lane'> {
  if (!isWebappMode()) return 'viewer'
  const active = await refreshWriteLaneFlag()
  if (!active) return 'viewer'
  await flushSessionLane()
  return 'lane'
}

export { writeLaneActive }
