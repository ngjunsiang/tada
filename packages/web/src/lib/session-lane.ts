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
  buildLiveNoteEffect,
  buildRelationRemoveEffect,
  buildRetargetEffect,
  buildRetireEffect,
  edgeGateDisqualifies,
  eventInternalUuid,
  findNoteClearEntry,
  latestNoteRow,
  noteCleared,
  noteVersionOfRow,
  postClearVersion,
  type NoteClearEntry,
  type OutboxEffect,
  type OutboxFlushSummary,
  type ReplicaChunk,
  type ReplicaDeltaCursors,
  type ReplicaDeltaSummary,
  type ReplicaProbe,
  type ReplicaRecord,
  type ReplicaRefreshSummary,
  type ReplicaWalkTotals,
} from '@memogarden/appkit/session'
import type { Item, Snapshot, SnapshotEntry } from '@tada/core'

import { isWebappMode } from './base.js'
import { DEFAULT_TADA_ZONE, entityToItem, entityToTemplate, utcIsoToNaive, MgAuthError } from './mg.js'
import { IdbSessionStorage } from './session-idb.js'
import { authSessionDead, cachedCsrfToken, raiseSessionDead } from './session.js'
import { flushTriggerQueue } from './session-triggers.js'
import { runningBuildFingerprint } from './update.js'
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
  noteClears = []
  noteClearsLoad = null
  pendingNoteClears.clear()
}

// ============================================================================
// The cleared-notes registry (tada#11 clearing switch, `provisional
// (2026-12-31)`): the LOCAL surface's immediate convergence for a clear —
// the relation lane is delta-silent (a head row's relations refresh only on
// a full walk), so the §6 edge gate alone would lag here. Entries persist
// in the session-idb `note-clears` store (keyed by uid, survives reload)
// and mirror into this module copy, which backs every head resolution.
// The SEMANTICS (entry shape, predicate, edge gate, re-add version rule)
// live in appkit's session/note-clear.ts — both surfaces share them.
// ============================================================================

let noteClears: NoteClearEntry[] = []
let noteClearsLoad: Promise<void> | null = null

/** Load the registry once per lane composition (idb getAll → module copy).
 *  Head-resolving paths await this so a reload-era registry is never read
 *  stale-empty. */
function noteClearsReady(): Promise<void> {
  noteClearsLoad ??= sessionLane()
    .storage.getNoteClears()
    .then((entries) => {
      noteClears = entries
    })
  return noteClearsLoad
}

/** Upsert at clear time: the cleared head's version + its read-through-remap
 *  ref (the web replica's row uuid IS the remapped ref idiom). Self-expiring
 *  — a re-add mints a higher version the predicate never disqualifies. */
async function upsertNoteClear(entry: NoteClearEntry): Promise<void> {
  noteClears = [...noteClears.filter((e) => e.uid !== entry.uid), entry]
  await sessionLane().storage.putNoteClear(entry)
}

/** Entries decided but not yet journaled, keyed by the remove effect's
 *  idempotency key — enqueueEffects pops each after its enqueue so a
 *  failed enqueue leaves NO registry entry (the clear retries). */
const pendingNoteClears = new Map<string, NoteClearEntry>()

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

/** One series template → the full-mirror Recurrence payload. A Recurrence
 *  ends by STAMPING (unlike Task's conversion): a cancelled template drains
 *  `source_status: 'ended'` — the Recurrence grammar's lifecycle-end marker
 *  (schemas/recurrence.yaml) that §10.54's stop-generating rule reads. The
 *  undefined branch serializes as a key omitted (JSON.stringify drops it):
 *  a live template never carries the stamp. */
export function recurrencePayload(template: Item): Record<string, unknown> {
  const zone = itemZone(template)
  return {
    source_id: template.uid,
    title: template.title,
    kind: template.kind ?? 'task',
    rrule: template.recurrenceRule,
    source_status: template.status === 'cancelled' ? 'ended' : undefined,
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

/** The entity-create effect EXACTLY as translateMutation's minted branch
 *  builds it: the full-mirror taskPayload/recurrencePayload, the payload
 *  relations, and the item's own client timestamps. NO note half — the note
 *  effects are the CALLER's decision (the create/edit path appends
 *  noteEffectsFor; the tada#10 conversion prepend omits them: the fact pair
 *  owns the note half at done time, notes-carrier contract §7 — a duplicate
 *  note effect risks a payload collision and a double Note fact). */
function createEffectFor(item: Item, template: boolean): OutboxEffect {
  const type = template ? 'Recurrence' : 'Task'
  const payload = template ? recurrencePayload(item) : taskPayload(item)
  const relations = relationsOf(item)
  return buildCreateEffect(APP_ID, {
    internalUuid: item.uid,
    type,
    data: payload,
    relations: relations.length > 0 ? relations : undefined,
    clientCreatedAt: naiveToUtcIso(item.createdAt, itemZone(item)) ?? undefined,
    clientUpdatedAt: naiveToUtcIso(item.updatedAt, itemZone(item)) ?? undefined,
  })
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
 *  drains (e.g. an alreadyDone completion — no new snapshot entry exists,
 *  and the entity was retired by the first done's effect).
 *
 *  Candidate policy: `done` resolves through its RESULT only (a
 *  `<seriesUid>@<start>` ref materializes an occurrence; the series template
 *  itself is never touched — resolving the ref would amend the wrong row).
 *  Every other op resolves its args' refs pre-dispatch and reads the final
 *  items post-dispatch. Created uids (minted by mintArgs) produce
 *  entity-create effects.
 *
 *  LANE-COMPLETION TRANSLATION (the 2026-12-17 fix slice; operator-ratified
 *  spec `notes/sync-reliability/tada-lane-completion-fix-spec.md`): ending
 *  records drain in CORE'S OWN GRAMMAR, never as status amends the schema
 *  does not admit —
 *  - `done` → the completed FACT PAIR first, then the RETIRE (Task ends by
 *    CONVERSION: the entity is superseded, Tombstone + supersede
 *    server-side; "a Task never records that anything happened" — the fact
 *    pair carries the memory, and the conversion ordering contract yields
 *    the Event fact BEFORE the retire — task.yaml:153–156,
 *    event.yaml:395–398; a retired Task with no Event record is the
 *    unrecoverable direction). An amend would write `status: confirmed`
 *    over a done — the resurrection defect this replaces. alreadyDone
 *    drains nothing: the first done's effect owns the retirement.
 *    TADA#7 (contract §7): with a non-blank live note head the pair sheds
 *    its Note half (the head's fact holds the prose) and a RETARGET moves
 *    the head's edge onto the Event fact; no head → today's pair,
 *    byte-identical (Note half iff local notes are non-blank).
 *    TADA#10 (the done-window prepend): a conversion whose target has no
 *    drained replica row AND whose create is absent from the outbox journal
 *    in EVERY state PREPENDS the entity create ([create, pair, retarget?,
 *    retire]) — the composer's unflushed window can otherwise retire a uid
 *    no create ever mapped (terminal-rejected unmapped, 2026-12-30).
 *  - `cancel` on a plain item → the cancelled FACT PAIR first, then the
 *    RETIRE (same conversion; the Task schema enum admits no 'cancelled').
 *  - `cancel` on a TEMPLATE → the full-mirror Recurrence amend, whose
 *    payload now carries `source_status: 'ended'` (a Recurrence ends by
 *    STAMPING — no retire, no fact pair; templates end, they are not
 *    converted). */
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
  // Amend addressing (refs-preferred, core_-fallback — the C3 documented
  // choice): a replica row carrying refs.tada = uid has the drain mapping →
  // address by the original internal uuid (refs-replay path); a record
  // Core holds WITHOUT a ref (importer-era) is addressed by its global
  // uuid (C2 amend-by-global contract); neither → the record is an
  // offline create still pending in the outbox — address by the pending
  // internal uid. tada#10: that create's PRESENCE in the journal is not
  // guaranteed (the composer's unflushed window can lose it — the 12-30
  // incident drained the done's [pair, retire] against a create that only
  // surfaced ~28s later), so a conversion whose target lands in this third
  // branch PREPENDS the create when the journal holds none for the uid —
  // see conversionCreatePrependNeeded below.
  const addressOf = async (
    uid: string,
    type: string,
  ): Promise<{ clientRef?: string; targetGlobalUuid?: string; replicaUuid?: string }> => {
    const { replica } = sessionLane()
    const byRef = await replica.getByClientRef(uid)
    if (byRef) return { clientRef: uid, replicaUuid: byRef.uuid }
    const match = (await replica.byType(type)).find((r) => r.data['source_id'] === uid)
    if (match) return { targetGlobalUuid: match.uuid, replicaUuid: match.uuid }
    return { clientRef: uid }
  }
  // The entity ref note edges name (tada#7, contract §4a): the lane's
  // existing address ladder — the `core_` global when the replica holds the
  // row, else the pending internal uid (same-batch overlay resolves it).
  const entityRefOf = async (uid: string, type: string): Promise<string> =>
    (await addressOf(uid, type)).replicaUuid ?? uid
  const pushEntityEffect = async (uid: string) => {
    const item = await itemOf(uid)
    if (!item) return
    const template = await isTemplateRow(uid)
    const type = template ? 'Recurrence' : 'Task'
    const payload = template ? recurrencePayload(item) : taskPayload(item)
    if (mintedUids.includes(uid)) {
      effects.push(createEffectFor(item, template))
    } else {
      effects.push(
        buildEditEffect(APP_ID, { type, set: payload, ...(await addressOf(uid, type)) }),
      )
    }
    // The notes carrier (tada#7): prose never rides the entity payload —
    // decide the live-note mint/supersede against the fact head (contract §6).
    effects.push(...(await noteEffectsFor(item, await entityRefOf(uid, type))))
  }
  // The retire effect for a done/cancelled row: same addressing ladder,
  // empty payload — the server resolves the target and supersedes it.
  // Idempotent server-side (an already-superseded target answers
  // duplicate), so a crash-window replay double-forgets nothing. The
  // client_created_at stamp is the conversion moment: the flush's
  // topological tie-break sorts client_created_at-less records (empty
  // keys) first, so the unstamped fact pair keeps its lead in the wire
  // batch even though the bare task uid sorts lexicographically before
  // the `<uid>::<day>` fact uuids — the retire drains LAST (the
  // conversion ordering contract, task.yaml:153–156 / event.yaml:395–398).
  const pushRetireEffect = async (uid: string) => {
    const template = await isTemplateRow(uid)
    const type = template ? 'Recurrence' : 'Task'
    effects.push(
      buildRetireEffect(APP_ID, {
        type,
        clientCreatedAt: new Date().toISOString(),
        ...(await addressOf(uid, type)),
      }),
    )
  }

  // tada#10 — the done-window prepend. A done/cancel conversion must never
  // emit a retire whose target would drain unmapped. The composer's
  // unflushed window can leave a locally-created item with NO create in the
  // journal (the 12-30 incident: the done's [pair, retire] batch drained
  // against a create that only surfaced ~28s later — the retire, addressed
  // by the bare uid, missed find_by_ref and terminal-rejected unmapped →
  // conversion half-applied; re-done threw effect_already_settled). The
  // conversion PREPENDS the entity create when BOTH hold:
  //   1. The retire's target has no drained replica row (addressOf's third
  //      branch: no refs-replay hit, no importer-era global-uuid row), AND
  //   2. The outbox journal holds NO create effect for the uid in ANY state:
  //      pending → the same-batch (or earlier-seq) topo resolves the retire
  //      — no prepend; applied → the server mapping exists, the retire
  //      resolves via find_by_ref on the wire — no prepend; rejected/
  //      discarded → the dead letter is the truth of record, prepending
  //      would retry or resurrect a settled change — no prepend.
  // mintedUids is NOT the discriminator (per-call, empty for done/cancel
  // ops) — the journal check is. Prepending only when no create exists at
  // all also keeps the outbox's `effect_already_settled` guard
  // (outbox.ts) unreachable from this path — guard semantics preserved.
  const conversionCreatePrependNeeded = async (uid: string): Promise<boolean> => {
    const template = await isTemplateRow(uid)
    const address = await addressOf(uid, template ? 'Recurrence' : 'Task')
    if (address.replicaUuid !== undefined || address.targetGlobalUuid !== undefined) return false
    return !(await sessionLane().outbox.hasCreateRecord(uid))
  }
  // The prepended create: EXACTLY the minted branch's builder, WITHOUT the
  // noteEffectsFor call — the fact pair owns the note half at done time
  // (notes-carrier contract §7). Effects order: create first, then the
  // fact pair, then the retarget (if a live head — pushFactPair), then the
  // retire: pair leads retire (the conversion ordering contract,
  // task.yaml:153–156 / event.yaml:395–398) and create precedes retire on
  // the wire (the create carries the item's own client timestamps; the
  // retire carries the conversion-moment stamp which sorts last — the
  // flush's topo tie-break, see pushRetireEffect below).
  const pushConversionCreate = async (uid: string): Promise<void> => {
    const item = await itemOf(uid)
    if (!item) return // degrade-not-fabricate: no row to build the payload from
    effects.push(createEffectFor(item, await isTemplateRow(uid)))
  }

  // Fact pair for completed / cancelled occurrences (R1): the snapshot entry
  // the dispatcher just wrote is the translation's source, keeping the
  // webapp's fact shapes byte-compatible with the importer + desktop
  // feeder. Pushed BEFORE the retire — the conversion ordering contract
  // (task.yaml:153–156 / event.yaml:395–398: the Event fact is yielded
  // BEFORE the retire; a retired Task with no Event record is the
  // unrecoverable direction, so the pair leads in the effects array, in
  // the journal seq, and on the wire batch).
  const pushFactPair = async (): Promise<void> => {
    const day = result.snapshotDate
    if (typeof day !== 'string') return
    if (op === 'done' && result.alreadyDone) return
    const uid = result.item?.uid
    if (!uid) return
    // tada#7 (contract §7): a NON-BLANK live head converts WITHOUT a Note
    // half — the prose already lives in the head's fact — plus a RETARGET
    // of the head's edge onto the Event fact (P3's done-phase grammar,
    // item→item, so the done read resolves the retargeted note through
    // idiom 1 unchanged). A blank head reads as "no notes" (P2): today's
    // pair, byte-identical.
    const head = await noteHeadRowFor(uid)
    const headText = head === null ? undefined : noteTextOf(head)
    const pair = await factPairForEntry(uid, day, result.item, headText === undefined)
    if (!pair) return
    effects.push(pair)
    if (head === null || headText === undefined) return
    effects.push(
      buildRetargetEffect(APP_ID, {
        uid,
        day,
        source: head.uuid,
        fromTarget: await entityRefOf(uid, 'Task'),
        toTarget: eventInternalUuid(uid, day),
      }),
    )
  }

  if (op === 'done') {
    if (result.item && !result.alreadyDone) {
      // tada#10: heal the unflushed window BEFORE the conversion records —
      // the prepend fires only for a never-drained target with no create
      // in the journal at all (see conversionCreatePrependNeeded).
      if (await conversionCreatePrependNeeded(result.item.uid)) await pushConversionCreate(result.item.uid)
      await pushFactPair()
      await pushRetireEffect(result.item.uid)
    }
  } else {
    for (const uid of candidateUids(op, finalArgs)) {
      if (op === 'cancel' && (await isTemplateRow(uid))) {
        // §10.54 series end: the template stamps `source_status: 'ended'`
        // through the full-mirror amend — no retire, no fact pair (a
        // Recurrence ends by STAMPING; not a conversion).
        await pushEntityEffect(uid)
      } else if (op === 'cancel') {
        // A plain item's cancellation is a conversion, not a status (A):
        // fact pair FIRST, retire LAST (the conversion ordering contract).
        // tada#10: the done-window prepend applies identically (same
        // conversion wire shape — create first when unmapped + journal-less).
        if (await conversionCreatePrependNeeded(uid)) await pushConversionCreate(uid)
        await pushFactPair()
        await pushRetireEffect(uid)
      } else {
        await pushEntityEffect(uid)
      }
    }
  }
  return effects
}

/** The fact-pair effect for the snapshot entry an apply just wrote, or null
 *  when the entry is not in the replica (degrade-not-fabricate). `item` is
 *  the final completed Item (the dispatcher's result): the snapshot entry
 *  schema carries no link fields, so the chain links ride from the item —
 *  event.yaml:374–375 ("native links … carried into memory at conversion"),
 *  in the importer's metadata key style (translate.py: metadata.follows_from
 *  / metadata.recurrence_of, present only when the source item carries
 *  them; a series occurrence's recurrence_of is its template uid — the same
 *  value the entity payload's recurrence_of field uses).
 *
 *  `withNoteHalf=false` is the tada#7 live-head conversion (contract §7):
 *  the prose already lives in the head's fact, so minting a Note half here
 *  would duplicate it — the caller retargets the head's edge onto the Event
 *  instead. */
async function factPairForEntry(
  uid: string | undefined,
  day: string,
  item: Item | undefined,
  withNoteHalf = true,
): Promise<OutboxEffect | null> {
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
  const links: Record<string, unknown> = {}
  if (item?.followedFrom) links['follows_from'] = item.followedFrom
  if (item?.recurrenceOf) links['recurrence_of'] = item.recurrenceOf
  return buildFactPairEffect(APP_ID, {
    uid: entry.uid,
    day,
    // metadata.status + resolved_at mirror the importer/desktop fact shape
    // (metadata.source + metadata.day are builder-owned); the chain links
    // join them when the completed item carries them.
    event: { data, metadata: { status, resolved_at: resolvedAt, ...links }, canonical_at: canonicalAt },
    ...(withNoteHalf && notes.trim()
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

// ============================================================================
// The live-note head (tada#7 notes carrier, contract §6): a live item's
// notes read from the replica's Note FACTS — the entity never carries prose
// (mg.ts adapter; task.yaml:157), so the fact head is the only source.
// ============================================================================

/** The head candidate's note_version (missing = 0 — done-phase notes carry
 *  none and lose to any live version). */
function noteVersionOf(row: ReplicaRecord): number {
  const version = row.metadata?.['note_version']
  return typeof version === 'number' && Number.isFinite(version) ? version : 0
}

/** The row's note text, trimmed; undefined for a blank/absent description
 *  (P2: a blank head reads as "no notes"). */
function noteTextOf(row: ReplicaRecord): string | undefined {
  const description = row.data['description']
  if (typeof description !== 'string') return undefined
  const trimmed = description.trim()
  return trimmed === '' ? undefined : trimmed
}

/** The head ROW under `uid` (contract §6): the highest-`note_version`
 *  replica Note row matching the edge idiom (`contained_by` → the item's
 *  `core_` ref) or the metadata idiom (`metadata.task_source_id === uid`).
 *  The replica can briefly hold a superseded lower version (optimistic
 *  window, pre-prune) — never assume a single candidate; equal versions
 *  break deterministically on (updated_at, uuid).
 *
 *  tada#11 disqualifiers, applied to every candidate AFTER the idiom match:
 *  the §6 edge gate (a drained `soil_` v≥1 row whose SERVER-READ relations
 *  lack the `contained_by → core_<uid>` edge the server deleted — the gate
 *  applies ONLY to rows whose `relations` are an array read from the
 *  server; a row with no `relations` key, optimistic or re-keyed by drain
 *  feedback only, is never edge-disqualified, and neither are v0 rows) and
 *  the cleared-registry predicate (version ≤ the cleared entry's version —
 *  the clearing surface's immediate convergence; the edge gate alone lags
 *  until the row's relations refresh on a full walk). */
export function noteHeadRowFromRows(rows: ReplicaRecord[], uid: string): ReplicaRecord | null {
  const entityRef = `core_${uid}`
  let head: ReplicaRecord | null = null
  for (const row of rows) {
    if (row.kind !== 'fact' || row.type !== 'Note') continue
    const byEdge = row.relations?.some((e) => e.relation_type === 'contained_by' && e.target === entityRef) ?? false
    const byMeta = row.metadata?.['task_source_id'] === uid
    if (!byEdge && !byMeta) continue
    if (edgeGateDisqualifies(row, uid)) continue
    if (noteCleared(noteClears, uid, noteVersionOf(row))) continue
    if (
      head === null ||
      noteVersionOf(row) > noteVersionOf(head) ||
      (noteVersionOf(row) === noteVersionOf(head) &&
        `${row.updated_at ?? ''}${row.uuid}` > `${head.updated_at ?? ''}${head.uuid}`)
    ) {
      head = row
    }
  }
  return head
}

/** The head's text under `uid` from rows in hand (the pull seam), or
 *  undefined when there is none (contract §6). */
export function notesHeadFromRows(rows: ReplicaRecord[], uid: string): string | undefined {
  const head = noteHeadRowFromRows(rows, uid)
  return head === null ? undefined : noteTextOf(head)
}

/** The head row from the live replica. */
async function noteHeadRowFor(uid: string): Promise<ReplicaRecord | null> {
  const { replica } = sessionLane()
  return noteHeadRowFromRows(await replica.all(), uid)
}

/** The head's text from the live replica — the standalone read. */
export async function notesHeadFor(uid: string): Promise<string | undefined> {
  const head = await noteHeadRowFor(uid)
  return head === null ? undefined : noteTextOf(head)
}

/**
 * The note-effect decider (tada#7, contract §6/§7 — spec B6; tada#11
 * clearing switch): one live-note effect (or none) for an entity whose
 * notes may have changed. Generic over Task and Recurrence — both drain as
 * entities. The replica rows are read ONCE per decision — the head
 * resolution and the re-add version floor below see one snapshot. No head
 * + non-blank notes → mint v1 — or, post-clear, the re-add version rule:
 * the HIGHER of `postClearVersion(...) ?? 1` and one past the LATEST row
 * the replica still holds for the uid (`latestNoteRow` — cleared rows
 * included, both disqualifiers ignored), with `supersedes` = the cleared
 * entry's headRef when an entry stands, else that latest row's uuid (the
 * replica uuid IS the ref idiom). A blind v1 re-mint would reuse the
 * deterministic uuid `<uid>::note` and the server would answer duplicate
 * forever — and the floor no longer depends on the cleared-list surviving
 * (pre-merge fix 2027-01-01: list lost → v1 → collision with the live,
 * unlinked v1). Head text equals the trimmed notes → NO effect. Head differs
 * and notes stay non-blank → supersede + mint v(N+1) carrying `supersedes`
 * = the head's ref (its replica uuid — the `soil_` global when drained,
 * else the pending internal uuid). Notes CLEARED (head non-blank + trimmed
 * notes '') → the amended-P2 REMOVE: enqueue the Relation/remove edge op
 * (NO supersede, NO empty successor, NO optimistic Note row) and upsert the
 * cleared-registry entry — the registry converges THIS surface immediately,
 * the §6 edge gate converges the other one. Runs at BOTH the create path
 * and the edit path (and the template's end stamp, which is an edit-path
 * call).
 */
async function noteEffectsFor(item: Item, entityRef: string): Promise<OutboxEffect[]> {
  await noteClearsReady()
  const notes = (item.notes ?? '').trim()
  // ONE replica read: the head resolution and the re-add floor share it.
  const rows = await sessionLane().replica.all()
  const head = noteHeadRowFromRows(rows, item.uid)
  if (head === null) {
    if (notes === '') return []
    // Re-add version rule (the deterministic-uuid corruption guard): the
    // cleared-list's one-past-the-cleared-version, floored on one past the
    // LATEST row the replica holds for the uid — cleared rows included (a
    // cleared row stays live and pulled, so it still counts even when the
    // list itself is gone). supersedes: the cleared entry's headRef when an
    // entry stands, else the latest row's uuid.
    const cleared = postClearVersion(noteClears, item.uid)
    const entry = findNoteClearEntry(noteClears, item.uid)
    const latest = latestNoteRow(rows, item.uid)
    const version =
      latest === null ? (cleared ?? 1) : Math.max(cleared ?? 1, noteVersionOfRow(latest) + 1)
    const supersedes = entry?.headRef ?? latest?.uuid
    return [
      buildLiveNoteEffect(APP_ID, {
        uid: item.uid,
        version,
        description: notes,
        target: entityRef,
        ...(supersedes !== undefined ? { supersedes } : {}),
      }),
    ]
  }
  if (noteTextOf(head) === notes) return []
  if (notes === '') {
    // THE CLEAR (amended P2): delete the head→entity edge. `source` = the
    // head's read-through-remap ref — the replica row uuid IS the remapped
    // ref idiom (the `soil_` global when drained, else the pending internal
    // uuid). No Note fact minted, no optimistic row — an edge op has no
    // view of its own (the retarget precedent). The registry entry upserts
    // AFTER the journal enqueue (enqueueEffects pops the stash) — an
    // enqueue failure must not strand a registry entry with nothing queued
    // to remove the edge (that would silence the head AND the retry).
    const version = noteVersionOf(head)
    const effect = buildRelationRemoveEffect(APP_ID, {
      uid: item.uid,
      version,
      source: head.uuid,
      fromTarget: entityRef,
    })
    pendingNoteClears.set(effect.idempotencyKeys[0]!, {
      uid: item.uid,
      version,
      headRef: head.uuid,
    })
    return [effect]
  }
  return [
    buildLiveNoteEffect(APP_ID, {
      uid: item.uid,
      version: noteVersionOf(head) + 1,
      description: notes,
      target: entityRef,
      supersedes: head.uuid,
    }),
  ]
}

/** C9 (tada#7): a projected live Item with `notes` from the fact head
 *  (contract §6) — undefined stays absent (blank head → no notes; the
 *  whole-row replace semantics of applySyncPull drop a stale key). */
function withFactNotes(item: Item, noteRows: ReplicaRecord[]): Item {
  const notes = notesHeadFromRows(noteRows, item.uid)
  return notes === undefined ? item : { ...item, notes }
}

/** Enqueue the translated effects (the durable journal). Public so the sync
 *  engine's write-lane path can persist right after its local apply.
 *  tada#11: a clear's registry entry lands AFTER its journal entry — a
 *  failed enqueue leaves no registry entry, so the clear re-decides on the
 *  next put instead of stranding a silenced head with no edge op queued. */
export async function enqueueEffects(effects: OutboxEffect[]): Promise<void> {
  const { outbox } = sessionLane()
  for (const effect of effects) {
    await outbox.enqueue(effect)
    const clear = pendingNoteClears.get(effect.idempotencyKeys[0]!)
    if (clear) {
      pendingNoteClears.delete(effect.idempotencyKeys[0]!)
      await upsertNoteClear(clear)
    }
  }
}

// ============================================================================
// Facts wireframe (R1): Event/Note facts → snapshot days for the done rails
// ============================================================================

/** Build snapshot days from the replica's Event/Note facts. A completed or
 *  cancelled occurrence (metadata.status, metadata.day) becomes a snapshot
 *  entry on that day; a Note rides along as the entry's notes. Note → Event
 *  linkage resolves through three idioms in order (F fold-in, spec item 10 —
 *  see {@link noteTargetEventUuid}). Wireframe scope: past-day done rails
 *  reflect completed history; no view rebuilds. */
export function snapshotsFromFacts(rows: ReplicaRecord[]): Snapshot[] {
  const events = rows.filter((r) => r.kind === 'fact' && r.type === 'Event')
  const eventBySourceId = new Map<string, ReplicaRecord>()
  for (const event of events) {
    const sourceId = event.data['source_id']
    if (typeof sourceId === 'string') eventBySourceId.set(sourceId, event)
  }
  const noteByEvent = new Map<string, string>()
  for (const row of rows) {
    if (row.kind !== 'fact' || row.type !== 'Note') continue
    const description = row.data['description']
    if (typeof description !== 'string') continue
    const target = noteTargetEventUuid(row, eventBySourceId)
    if (target) noteByEvent.set(target, description)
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

/** The Note → Event linkage, three idioms in resolution order (F fold-in,
 *  spec item 10). Returns the EVENT's uuid for the `noteByEvent` map, or
 *  null when no idiom resolves (a note whose event has not arrived yet
 *  stays unlinked; the accumulated projection re-runs over it when the
 *  event's chunk lands — cross-chunk note arrival).
 *
 *  1. `record.relations` — the api's relation edges (post-F, item 8): the
 *     Note's `contained_by` edge names its Event's uuid directly.
 *  2. `metadata.task_source_id` — the drain-lane shape (today's live
 *     writes): the entry uid, MATCHED against the walked events'
 *     `data.source_id` (an unmatched id links nothing — degrade, never
 *     fabricate).
 *  3. `data.relations` — legacy importer rows that carried the edge inline:
 *     a `contained_by`-typed target preferred, else the first string target
 *     (the pre-F behavior verbatim). */
function noteTargetEventUuid(
  note: ReplicaRecord,
  eventBySourceId: Map<string, ReplicaRecord>,
): string | null {
  const containedBy = note.relations?.find((edge) => edge.relation_type === 'contained_by')
  if (containedBy) return containedBy.target
  const taskSourceId = note.metadata?.['task_source_id']
  if (typeof taskSourceId === 'string') {
    const event = eventBySourceId.get(taskSourceId)
    if (event) return event.uuid
  }
  const inline = note.data['relations']
  if (Array.isArray(inline)) {
    const targets = inline
      .filter((r) => r !== null && typeof r === 'object')
      .map((r) => r as Record<string, unknown>)
    const typed = targets.find(
      (r) => r['relation_type'] === 'contained_by' && typeof r['target'] === 'string',
    )
    if (typed) return typed['target'] as string
    const fallback = targets.map((r) => r['target']).find((t): t is string => typeof t === 'string')
    if (fallback) return fallback
  }
  return null
}

// ============================================================================
// The pull (refresh) + flush (replay) lanes
// ============================================================================

export interface SessionPullOutcome {
  entities: number
  facts: number
  /** Entity rows the adapter could not project (skipped, never invented). */
  skipped: number
  /** P3: the probe matched the last completed walk's stamp — no walk (and
   *  no apply, no invalidation) ran; the one-row probes were the whole
   *  pull. */
  probeSkipped?: boolean
  /** P4: the pull's mode when it ran — a delta cursor walk or a full walk. */
  mode?: 'delta' | 'full'
  /** P4 delta: the delta answers' vanished drop-list size (the subset the
   *  replica actually held is in the appkit summary's deleted* arrays). */
  vanished?: number
}

/** The session IDB meta key holding the last COMPLETED walk's probe stamp
 *  (the LEGACY-api fallback gate's baseline — delta-era pulls don't touch
 *  it; a legacy rollback re-baselines it on its first full walk). */
const PROBE_META_KEY = 'last-walk-probe'

/** P4: the session IDB meta key holding the last delta's per-plane cursors
 *  (`{entity?, fact?}` — core.change_log / soil.change_log seq). */
const LAST_SEQ_META_KEY = 'last-walk-seq'

/** P4: the last full walk's live-row totals (the delta safety valve's
 *  baseline; deltas never learn live totals). */
const LAST_TOTALS_META_KEY = 'last-walk-totals'

/** The RUNNING build's fingerprint recorded by the last COMPLETED walk
 *  ({@link runningBuildFingerprint} — the page's hashed asset refs).
 *  Client-semantics deploys (kind filters, mappers) never move Core, so the
 *  liveness gates would skip the very re-projection that applies the new
 *  semantics (live 2026-12-17: the kind-filter build booted, the P3 gate
 *  matched, billy's pre-filter transaction series stayed). A boot on a
 *  different build therefore force-walks ONCE — re-projecting everything
 *  under the new build — then re-stamps, and quiet ticks resume. */
const LAST_BUILD_META_KEY = 'last-walk-build'

/** Key-order-stamp equality: both sides are constructed by the same
 *  deterministic shape (entityTypes order, facts last), so a stringify
 *  compare is exact; structured clone round-trips preserve it. */
function probeStampEquals(stored: unknown, probe: ReplicaProbe): boolean {
  if (stored === null || typeof stored !== 'object') return false
  return JSON.stringify(stored) === JSON.stringify(probe)
}

/** A cursor stamp proven present on BOTH planes (the delta contract needs
 *  a range per plane; assignable to {@link ReplicaDeltaCursors}). */
interface SaneCursors {
  entity: number
  fact: number
}

/** Shape-check the stored per-plane cursor stamp; the epoch check (cursor
 *  beyond the server's current MAX = the change_log went backwards → cold
 *  start) runs against the DELTA PROBE's fresh echoes in sessionPull. */
function deltaCursorsFrom(stored: unknown): SaneCursors | null {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return null
  const entity = (stored as Record<string, unknown>)['entity']
  const fact = (stored as Record<string, unknown>)['fact']
  if (typeof entity !== 'number' || !Number.isFinite(entity) || entity < 0) return null
  if (typeof fact !== 'number' || !Number.isFinite(fact) || fact < 0) return null
  return { entity, fact }
}

/** Shape-check the stored live-row totals (the valve's baseline); absent or
 *  malformed → no valve. */
function walkTotalsFrom(stored: unknown): ReplicaWalkTotals | undefined {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return undefined
  const raw = stored as Record<string, unknown>
  const entitiesRaw = raw['entities']
  if (entitiesRaw === null || typeof entitiesRaw !== 'object' || Array.isArray(entitiesRaw)) return undefined
  const entities: Record<string, number> = {}
  for (const [key, value] of Object.entries(entitiesRaw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) entities[key] = value
  }
  const facts = raw['facts']
  const totals: ReplicaWalkTotals = { entities }
  if (typeof facts === 'number' && Number.isFinite(facts) && facts >= 0) totals.facts = facts
  return totals
}

// ============================================================================
// F1 (tada#3): the walk-scoped emit/invalidate coalescer. A walk used to
// flush per chunk — applySyncPull's emit (full-Shell re-render) +
// invalidateReadQueries (~18 dayView recomputes, 160-260ms/chunk on
// phone-class CPU) — so an N-chunk walk blocked input N times. The walk now
// owns ONE coalescer: chunk-level flushes trail into ≤ one per
// WALK_FLUSH_WINDOW_MS regardless of chunk count, mid-walk (the UX-P8
// "renders as it walks" invariant — never batched to walk end), with a
// guaranteed final flush at walk end AND on abnormal exit (the walk's
// finally). The wakeup primitive is requestAnimationFrame when available
// (frame-aligned flush), else a trailing setTimeout of the window (jsdom).
//
// The chip's progress FIELD keeps updating per chunk (a cheap store-field
// write); only its notification is coalesced — a suppressed emit schedules
// the same flush. Chunk-level invalidations piggyback that flush only when
// a chunk actually changed rows (S6: zero-delta applies schedule nothing).
// Non-walk callers of emit/invalidateReadQueries are untouched — the
// suppression scope opens inside sessionPull and closes in its finally.
// ============================================================================
const WALK_FLUSH_WINDOW_MS = 250

/** Tests pin the cadence: 0 = flush synchronously on every schedule (the
 *  pre-F1 per-chunk behavior — the progressive/delta suites keep their
 *  per-chunk chip observability over real timers this way); a full window
 *  + fake timers drives the coalesced cadence deterministically
 *  (session-pull-coalesce.test.ts). */
let walkFlushWindowMs = WALK_FLUSH_WINDOW_MS

export function setWalkFlushWindowForTests(ms: number): void {
  walkFlushWindowMs = ms
}

interface WalkFlushCoalescer {
  /** Render-only schedule — the store's suppressed-emit callback: a chip or
   *  status emit landed during the walk; make sure a flush is armed. */
  schedule: () => void
  /** Mark the flush as carrying a read-query invalidation (a chunk changed
   *  rows) and make sure a flush is armed. */
  invalidate: () => void
  /** The guaranteed final flush — walk end AND abnormal exit. Idempotent;
   *  delivers the pending emit(s) + invalidation immediately. */
  flushNow: () => void
}

function createWalkFlushCoalescer(): WalkFlushCoalescer {
  let renderPending = false
  let invalidatePending = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null

  const disarm = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    rafId = null
    if (timerId !== null) clearTimeout(timerId)
    timerId = null
  }

  const flushNow = (): void => {
    disarm()
    if (!renderPending && !invalidatePending) return
    renderPending = false
    const invalidate = invalidatePending
    invalidatePending = false
    localStore.flushCoalescedEmits()
    if (invalidate) invalidateReadQueries()
  }

  const flushNowRef = (): void => flushNow()

  const arm = (): void => {
    if (rafId !== null || timerId !== null) return // a flush is already trailing
    if (walkFlushWindowMs <= 0) {
      // Tests: synchronous flush per schedule — the pre-F1 per-chunk cadence.
      flushNowRef()
      return
    }
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null
        // The trailing edge trails the WINDOW, not the frame — a flush is
        // one frame-aligned setTimeout away once the animation frame wakes.
        timerId = setTimeout(flushNowRef, walkFlushWindowMs)
      })
    } else {
      timerId = setTimeout(flushNowRef, walkFlushWindowMs)
    }
  }

  return {
    schedule: () => {
      renderPending = true
      arm()
    },
    invalidate: () => {
      invalidatePending = true
      renderPending = true
      arm()
    },
    flushNow: flushNowRef,
  }
}

/** One write-lane pull: /mg refresh (C3 replica) + projection onto the tada
 *  replica (full replace on a full walk; incremental upserts + the vanished
 *  drop list on a delta). Failures never blank cached views; MgAuthError
 *  propagates to the caller's banner lane.
 *
 *  P4 delta-as-probe: with a per-plane cursor stamp (LAST_SEQ_META_KEY), the
 *  pull's liveness check IS a delta — ONE count-1 delta query per ENTITY
 *  TYPE plus the fact plane (`since_seq` = the plane stamp; every write —
 *  in-place entity amends included — moves the plane's change_log, so
 *  nothing is invisible; the per-type split is load-bearing, tada#2: the
 *  api scopes next_seq to the plane but results/vanished to the query's
 *  type filter, so a first-type-only probe reads a non-first-type amend as
 *  quiet and stamps past it). Quiet queries ride the api's §6(a) empty-range
 *  fast path: a VERIFIED-empty answer (no rows, no drops, a next_seq echo)
 *  on EVERY query advances the stamp to the minimum echo (condition b —
 *  the tick examined every change through it) and applies nothing: no chip,
 *  no invalidation, (entityTypes + 1) queries and done. A changed query's
 *  probe answer IS the delta pull's first page for its type — the pull
 *  continues from it fused (no repeated first fetch) through the SAME
 *  progressive
 *  apply path (chunks through onChunk); the vanished drop list maps to
 *  deletedItems/deletedSeries (P1's mapping) and whole-day re-projections
 *  for vanished facts; the safety valve (a delta beyond half the stamped
 *  live totals) routes into the full walk's exact post-conditions.
 *
 *  Build-change invalidation (before both liveness gates): the gates'
 *  boundary is CORE movement — Core-moves open deltas (or full walks),
 *  quiet ticks skip. BUILD movement is invisible to them: a client-
 *  semantics deploy (kind filters, mappers) never touches Core, so a boot
 *  on a different build would probe-match and keep the OLD projection. The
 *  walk stamp therefore records the RUNNING build's fingerprint
 *  (LAST_BUILD_META_KEY); a stored stamp that differs from the running one
 *  forces ONE full walk — re-projecting everything under the new
 *  semantics, probeless (the legacy gate's baseline stays untouched; the
 *  build meta replaces its role here) — then re-stamps. No stamp at all
 *  (cold start — neither the build stamp nor the probe stamp) or a
 *  fingerprintless page (runningBuildFingerprint() empty, on the
 *  comparison branch) leaves the gates in charge. LEGACY HERITAGE: a
 *  store carrying the PROBE stamp but no build stamp predates this
 *  feature (the freshness-bundle desktop of 2026-12-17 — it stamped
 *  probe/seq/totals but could not write the build key); it force-walks
 *  too — exactly once per upgraded device, then the build meta exists
 *  and quiet ticks resume.
 *
 *  A probe answer without a next_seq echo (a LEGACY api never carries the
 *  delta fields — it can never read as quiet), an EPOCH mismatch (a plane's
 *  echo BELOW its stamp: the server's change_log went backwards — a
 *  re-seeded instance — and a delta would silently skip the replayed
 *  range), or no stamp at all drops to the cold-start path: the P3 probe
 *  (three one-row {total, newestUuid} queries — the legacy gate; unchanged
 *  stamp → probe-skip) then a per-plane seq harvest (sentinel delta queries
 *  — taken BEFORE the walk: anything landing mid-walk re-delivers through
 *  the next delta, never a skip) and the full walk. Stamps land only after
 *  a COMPLETED walk+apply — a killed walk leaves them unset and the next
 *  tick re-walks. Probe failure throws (conservative: the caller keeps its
 *  previous state and the next tick retries).
 *
 *  UX-P8 progressive hydration: the walk RENDERS AS IT WALKS. Each durable
 *  chunk the replica emits (entity type put / fact-journal flush) is
 *  applied to the visible store while the walk is still running — the
 *  server already delivers facts newest-first (`realized_at DESC`; entities
 *  `created_at DESC`), so today's days populate first and the deep importer
 *  backfill trails. A walk the phone's lifecycle kills mid-journal keeps
 *  every ALREADY-APPLIED day on screen (no deletions, no stamp — the next
 *  tick re-walks and converges). Walk progress rides the store's
 *  `walkProgress` for the status chip — the ruled plain `syncing … (a/b)`
 *  for both walk modes (bare `syncing …` while no total is known; operator
 *  copy ruling 2026-12-17); the chip state clears in a `finally` (success
 *  or failure), while the applied days persist.
 *
 *  F1 (tada#3): the whole pull is an emit-suppression scope — chunk-level
 *  emit + invalidateReadQueries pairs trail into the walk coalescer (≤4 Hz,
 *  rAF-woken where available) instead of firing per chunk (two full-Shell
 *  renders + an ~18-dayView sweep per chunk was the measured 160-260ms
 *  phone-class cost); the walk still RENDERS AS IT WALKS through the
 *  mid-walk flushes, and the scope's finally guarantees one final flush on
 *  success and on abnormal exit. See {@link createWalkFlushCoalescer}. */
export async function sessionPull(): Promise<SessionPullOutcome> {
  const { replica, storage } = sessionLane()
  // tada#11: the cleared-registry copy must stand before any head
  // projection (withFactNotes reads it synchronously below).
  await noteClearsReady()
  const storedCursors = deltaCursorsFrom(await storage.getMeta(LAST_SEQ_META_KEY))
  let factsTotal: number | null = null
  // Delta walks: the chip's known denominator — the delta's total change
  // count (changed rows + vanished drops), read off the probe's first pages
  // before the walk starts. The probes cover EVERY entity type (tada#2 —
  // one count-1 query per type) plus the facts, so the denominator spans
  // the whole changed set (modulo writes landing mid-pull; the chip clears
  // at walk end regardless).
  let deltaChangesTotal: number | null = null
  // The chip follows the MODE actually being walked — a delta that trips
  // the safety valve mid-flight becomes a full walk, chip included.
  let chipMode: 'full' | 'delta' = storedCursors !== null ? 'delta' : 'full'
  // Walk-scoped progressive state (FULL walks): a day's rows can straddle
  // chunk boundaries, so each fact chunk re-projects the ACCUMULATED fact
  // rows and applies only the days whose day-snapshot changed — the
  // whole-day replace semantics of applySyncPull(full:false) stay correct
  // and monotone. (Delta pulls project from the replica's journal instead —
  // see projectAndApplyFacts.) The per-day signature is the projected
  // entries JSON: entry count, uid set, order, and Note-attached notes all
  // move it (cheap; days are small).
  const accumulatedFacts: ReplicaRecord[] = []
  const appliedDaySignatures = new Map<string, string>()
  // P4 delta chip numerator: chunk rows applied so far.
  let changesApplied = 0

  const raiseDeltaChip = (phase: 'entities' | 'facts'): void => {
    localStore.setWalkProgress({ mode: 'delta', phase, factsApplied: 0, factsTotal: deltaChangesTotal, daysHydrated: 0, changesApplied })
  }

  const applyEntityChunk = async (type: string, records: ReplicaRecord[]): Promise<void> => {
    // C9 (tada#7): the fact journal is the only notes source for live rows
    // (entityToItem never maps prose) — read the head per item against the
    // journal AS IT STANDS; the walk's converged applies re-project below.
    const noteRows = (await replica.all()).filter((r) => r.kind === 'fact' && r.type === 'Note')
    const items: Item[] = []
    const series: Item[] = []
    for (const row of records) {
      const projected = type === 'Recurrence' ? entityToTemplate(row) : entityToItem(row)
      // Degrade-not-fabricate, same as the end apply — non-projectable rows
      // are NOT counted here (the converged end apply recounts from
      // replica.all(); a killed walk never returns an outcome anyway).
      if (!projected) continue
      const item = withFactNotes(projected, noteRows)
      if (type === 'Recurrence') series.push(item)
      else items.push(item)
    }
    if (chipMode === 'delta') {
      // A delta has no end-of-walk full re-projection: the chip counts the
      // changes as their chunks land.
      changesApplied += records.length
      raiseDeltaChip('entities')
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
    // F1: the chunk-level invalidation rides the walk coalescer (≤4 Hz) —
    // this was a full ~18-dayView sweep per chunk before.
    if (changed) walkFlush.invalidate()
  }

  const projectAndApplyFacts = async (): Promise<void> => {
    // The projection SOURCE is mode-critical: a full walk's accumulated
    // journal grows to the whole answer (the killed-walk partial-days
    // property rides it), but a DELTA's accumulated set is only the CHANGED
    // rows — projecting shared days from it would wipe untouched entries.
    // A delta therefore projects from the replica's CURRENT fact journal
    // (the appkit walk puts chunks + deletes vanished rows there), so every
    // interim projection is already convergence-shaped.
    const source =
      chipMode === 'delta' ? (await replica.all()).filter((r) => r.kind === 'fact') : accumulatedFacts
    const snapshots = snapshotsFromFacts(source)
    const changedDays: Snapshot[] = []
    const changedSignatures = new Map<string, string>()
    for (const snap of snapshots) {
      const signature = JSON.stringify(snap.entries)
      if (chipMode === 'delta') {
        // Diff against the UI store itself: a delta touches few rows, so
        // most days already hold exactly the projected entries — re-applying
        // them would rewrite the whole journal per chunk.
        const current = localStore.memory.snapshots.get(snap.date)
        if (current && JSON.stringify(current.entries) === signature) continue
      } else if (appliedDaySignatures.get(snap.date) === signature) {
        continue
      }
      changedSignatures.set(snap.date, signature)
      changedDays.push(snap)
    }
    if (chipMode === 'delta') {
      raiseDeltaChip('facts')
    } else {
      const daysHydrated = new Set(
        source
          .map((r) => r.metadata?.['day'])
          .filter((day): day is string => typeof day === 'string'),
      ).size
      localStore.setWalkProgress({
        phase: 'facts',
        factsApplied: source.length,
        factsTotal,
        daysHydrated,
      })
    }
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
    if (changed) walkFlush.invalidate()
  }

  const applyFactChunk = async (records: ReplicaRecord[]): Promise<void> => {
    if (chipMode !== 'delta') accumulatedFacts.push(...records)
    else changesApplied += records.length
    await projectAndApplyFacts()
  }

  const onChunk = (chunk: ReplicaChunk): void | Promise<void> =>
    chunk.kind === 'entity' ? applyEntityChunk(chunk.type, chunk.records) : applyFactChunk(chunk.records)

  /** The completed walk's converged entity projection (the full walk's end
   *  apply + the delta path's chunk-apply-error heal share it). C9 (tada#7):
   *  live rows carry the note head from the fact journal (`rows` includes
   *  facts — the callers pass replica.all()). */
  const projectEntityRows = (rows: ReplicaRecord[]): { items: Item[]; series: Item[]; skipped: number } => {
    const noteRows = rows.filter((r) => r.kind === 'fact' && r.type === 'Note')
    const items: Item[] = []
    const series: Item[] = []
    let skipped = 0
    for (const row of rows) {
      if (row.kind !== 'entity') continue
      const projected = row.type === 'Recurrence' ? entityToTemplate(row) : entityToItem(row)
      if (!projected) {
        skipped += 1
        continue
      }
      const item = withFactNotes(projected, noteRows)
      if (row.type === 'Recurrence') series.push(item)
      else items.push(item)
    }
    return { items, series, skipped }
  }

  const finishFullWalk = async (
    summary: ReplicaRefreshSummary,
    seq: ReplicaDeltaCursors,
    probeStamp?: ReplicaProbe,
  ): Promise<SessionPullOutcome> => {
    const rows = await replica.all()
    const { items, series, skipped: projectedSkipped } = projectEntityRows(rows)
    let skipped = summary.skipped + projectedSkipped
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
    // F1: the walk-end invalidation rides the same coalescer — it flushes in
    // the guaranteed final flush (walk end or abnormal exit, sessionPull's
    // finally), delivering the end apply's emit + this invalidation together.
    walkFlush.invalidate()
    // Stamp AFTER the completed walk + apply: a killed walk (or a failed
    // apply) leaves the previous stamps, so the next trigger walks again.
    // P4: the per-plane cursors are the PRE-WALK seq harvest — measured
    // before the walk's first page, so every mid-walk write has seq above
    // them and re-delivers through the next delta (a post-walk MAX could
    // stamp away a write the pagination race skipped). An empty harvest
    // (legacy api — no echo) stamps nothing: the legacy gate below owns
    // quiet ticks instead.
    if (seq.entity !== undefined || seq.fact !== undefined) {
      await storage.setMeta(
        LAST_SEQ_META_KEY,
        {
          ...(seq.entity !== undefined ? { entity: seq.entity } : {}),
          ...(seq.fact !== undefined ? { fact: seq.fact } : {}),
        },
      )
    }
    // The valve's live-totals baseline (deltas never learn live totals).
    if (summary.totals) {
      await storage.setMeta(LAST_TOTALS_META_KEY, summary.totals)
    }
    // The P3 stamp — the LEGACY-api fallback gate's baseline only; delta-era
    // ticks never consult it, and a legacy rollback re-baselines it on its
    // first full walk. The valve fallback (which runs mid-delta, probeless)
    // passes no stamp and leaves it untouched.
    if (probeStamp) {
      await storage.setMeta(PROBE_META_KEY, probeStamp)
    }
    // The build stamp — this walk just re-projected the whole store under
    // the RUNNING build's semantics, so record its fingerprint (the document
    // is static after load; the read here is the fingerprint the walk ran
    // under). Same kill-safety rule as every stamp: a killed walk never
    // reaches this line — the OLD build stamp survives and the next tick
    // force-walks again.
    await storage.setMeta(LAST_BUILD_META_KEY, runningBuildFingerprint())
    return { entities: items.length + series.length, facts: summary.facts, skipped, mode: 'full' }
  }

  const finishDeltaWalk = async (
    summary: ReplicaDeltaSummary,
    walked: ReplicaDeltaCursors,
  ): Promise<SessionPullOutcome> => {
    // P1's deletedItems/deletedSeries mapping, delta edition: the replica
    // rows the delta DELETED (Core's vanished drop list) leave the UI store
    // too — applySyncPull honors the deletion arrays under full:false.
    const deletedItems: string[] = []
    const deletedSeries: string[] = []
    for (const row of summary.deletedEntities) {
      const uid = row.data['source_id']
      if (typeof uid !== 'string' || uid.length === 0) continue
      if (row.type === 'Recurrence') deletedSeries.push(uid)
      else deletedItems.push(uid)
    }
    if (deletedItems.length > 0 || deletedSeries.length > 0) {
      const changed = await localStore.applySyncPull({
        type: 'sync',
        full: false,
        items: [],
        series: [],
        snapshots: [],
        deletedItems,
        deletedSeries,
        syncCursor: 0,
        dbEpoch: 'session-lane',
        hasMore: false,
        nextCursor: null,
        zone: DEFAULT_TADA_ZONE,
      })
      // F1: rides the walk coalescer — flushed with the walk's final flush.
      if (changed) walkFlush.invalidate()
    }
    // Vanished facts: their days re-project from the replica's current fact
    // journal — the appkit walk already deleted those rows there, so the
    // journal-wide re-projection drops exactly the retired entries (the
    // whole-day replace semantics, P1-analog) while untouched entries on
    // shared days survive.
    if (summary.deletedFacts.length > 0) {
      await projectAndApplyFacts()
    }
    // C9 (tada#7): the delta walk lands ENTITY chunks before the fact
    // plane, so a same-delta new note head was invisible to
    // applyEntityChunk's enrichment — re-project the entities against the
    // CONVERGED journal (full:false; only the touched heads' notes move).
    if (summary.facts > 0 || summary.deletedFacts.length > 0) {
      const { items, series } = projectEntityRows(await replica.all())
      if (items.length > 0 || series.length > 0) {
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
        // F1: rides the walk coalescer — flushed with the walk's final flush.
        if (changed) walkFlush.invalidate()
      }
    }
    // A failed chunk apply (counted into chunkApplyErrors, the walk
    // continued) leaves its rows durable in the replica but unapplied here
    // — heal by re-projecting the converged replica incrementally
    // (full:false: optimistic pending rows survive; no deletions — the
    // vanished handling above already ran).
    if (summary.chunkApplyErrors > 0) {
      const { items, series } = projectEntityRows(await replica.all())
      if (items.length > 0 || series.length > 0) {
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
        // F1: rides the walk coalescer — flushed with the walk's final flush.
        if (changed) walkFlush.invalidate()
      }
    }
    // Stamp the per-plane cursors (condition b — an empty delta examined
    // every change through next_seq). Where a plane's pages echoed no
    // next_seq (legacy), keep the walked cursor — a repeated range
    // re-applies idempotently.
    await storage.setMeta(LAST_SEQ_META_KEY, {
      ...(summary.nextSeq.entity !== undefined ? { entity: summary.nextSeq.entity } : { entity: walked.entity }),
      ...(summary.nextSeq.fact !== undefined ? { fact: summary.nextSeq.fact } : { fact: walked.fact }),
    })
    // Deltas stamp the build too: a completed delta ran the RUNNING build's
    // adapters over every touched row, so the projection is this build's.
    // (Unreachable on a changed build — the build gate at the top of
    // sessionPull intercepts before the delta branch can run — so this only
    // refreshes a same-build baseline.)
    await storage.setMeta(LAST_BUILD_META_KEY, runningBuildFingerprint())
    return {
      entities: summary.entities,
      facts: summary.facts,
      skipped: summary.skipped,
      mode: 'delta',
      vanished: summary.vanished,
    }
  }

  // F1 walk scope: every emit from here on (chip raises, chunk applies,
  // walk-end applies, the progress clear) is suppressed and delivered
  // through the coalescer's ≤4 Hz flushes; the finally guarantees the final
  // flush on success AND on abnormal exit. Outside this scope nothing
  // coalesces.
  const walkFlush = createWalkFlushCoalescer()
  localStore.beginCoalescedEmits(walkFlush.schedule)
  try {
    // BUILD-CHANGE INVALIDATION (before both liveness gates): a boot on a
    // different build than the one that completed the last walk force-walks
    // ONCE — re-projecting the whole store under the new build's client
    // semantics — then re-stamps. getMeta answers undefined (not null) for
    // a missing key: either way there is no baseline, so the gates below
    // decide as before (cold start stays the normal cold-start path). An
    // empty running fingerprint (a page that is not the app shell) never
    // force-walks on the comparison branch.
    // LEGACY HERITAGE (the operator's live desktop, 2026-12-17): a store
    // predating this feature carries probe/seq/totals stamps but NO build
    // stamp — the freshness bundle booted the morning of the kind filter.
    // Reading that shape as cold start let the probe gate skip the very
    // first boot of the build-stamp build, and the stale pre-filter
    // projection survived. Any stamped store without a build stamp is
    // pre-feature heritage by construction (cold starts have NEITHER
    // stamp; every completed walk stamps both) — it force-walks too,
    // exactly once per upgraded device: this walk writes the build meta,
    // and from then on the comparison branch owns the gate.
    const running = runningBuildFingerprint()
    const storedBuild = await storage.getMeta(LAST_BUILD_META_KEY)
    const storedProbe = storedBuild === undefined ? await storage.getMeta(PROBE_META_KEY) : undefined
    const legacyHeritage = storedBuild === undefined && storedProbe !== undefined && storedProbe !== null
    const buildChanged =
      (storedBuild !== undefined && storedBuild !== null && storedBuild !== running && running !== '') ||
      legacyHeritage
    if (buildChanged) {
      chipMode = 'full'
      // The probe is skipped, so no facts total is known — the chip runs its
      // bare "syncing …" shape until the fact phase counts the journal.
      localStore.setWalkProgress({ phase: 'entities', factsApplied: 0, factsTotal: null, daysHydrated: 0 })
      const harvest = await replica.seqCursors()
      const summary = await replica.refresh({ onChunk })
      // No probeStamp: the legacy gate's baseline stays untouched on a
      // build-forced walk (the build meta replaces its role here); the seq
      // + totals stamps re-baseline from the pre-walk harvest as usual.
      return await finishFullWalk(summary, harvest)
    }
    if (storedCursors) {
      // Delta-as-probe: one count-1 delta query per entity type + the fact
      // plane decides the whole tick (tada#2 — per-TYPE probes; a
      // first-type-only probe is blind to non-first-type amends).
      const deltaProbe = await replica.probeDelta(storedCursors)
      const entityAnswers = Object.values(deltaProbe.entities)
      const fact = deltaProbe.fact
      const modern =
        entityAnswers.length > 0 &&
        entityAnswers.every((a) => a.nextSeq !== null) &&
        fact !== undefined &&
        fact.nextSeq !== null
      if (modern) {
        // EPOCH check: a plane's echo BELOW its stamp means the server's
        // change_log went backwards (a re-seeded instance) — a delta would
        // silently skip the replayed range. CLEAR the cursor (no pre-stamp:
        // a walk killed later this tick must leave nothing that reads as
        // caught-up) and drop to the cold-start path: unchanged Core skips
        // at the P3 gate; moved data full-walks, converges, and re-stamps
        // everything. The stale-high cursor cannot re-detect the epoch
        // forever — it is gone this tick.
        const epochReset =
          entityAnswers.some((a) => a.nextSeq! < storedCursors.entity) || fact!.nextSeq! < storedCursors.fact
        if (epochReset) {
          await storage.setMeta(LAST_SEQ_META_KEY, {})
        } else {
          // QUIET: every entity type's answer AND the fact plane's are
          // verified-empty (no rows, no drops, a cursor echo). The plane
          // stamp advances to the MINIMUM echo across the entity probes —
          // a write landing between the per-type probes moves the plane
          // MAX mid-scan, and the minimum re-examines the whole tail next
          // round (the walk's MIN-across-pages rule, probe edition).
          if (entityAnswers.every((a) => a.quiet) && fact!.quiet) {
            const entityStamp = Math.min(...entityAnswers.map((a) => a.nextSeq!))
            // The tick examined every change through next_seq — advance
            // the stamp (condition b), apply nothing, raise no chip,
            // invalidate nothing.
            await storage.setMeta(LAST_SEQ_META_KEY, { entity: entityStamp, fact: fact!.nextSeq! })
            return { entities: 0, facts: 0, skipped: 0, probeSkipped: true }
          }
          // The delta chip's denominator: the walk's total change count —
          // each query's changed-row total (the first page's `total`) plus
          // its vanished drop list (which rides the page whole).
          deltaChangesTotal =
            entityAnswers.reduce((sum, a) => sum + a.total + a.vanished.length, 0) +
            (fact ? fact.total + fact.vanished.length : 0)
          // Changed query/queries: each type's probe answer IS the delta's
          // first page for that type — the pull continues from them fused.
          const summary = await replica.refreshDelta(storedCursors, {
            totals: walkTotalsFrom(await storage.getMeta(LAST_TOTALS_META_KEY)),
            firstPages: { entities: deltaProbe.entities, fact },
            onChunk,
          })
          if (summary.mode === 'delta') {
            return await finishDeltaWalk(summary, storedCursors)
          }
          // The safety valve tripped: a complete full walk ran instead — its
          // post-conditions (full replace, absence reconciliation, stamps
          // from the pre-fallback harvest riding summary.nextSeq) are
          // exactly finishFullWalk's.
          chipMode = 'full'
          return await finishFullWalk(summary, summary.nextSeq)
        }
      }
      // Legacy-shaped probe answers (no next_seq echo — a legacy api can
      // never read as quiet) fall through to the P3 gate: without it a
      // rolled-back api would full-walk on every tick.
    }
    const probe = await replica.probe()
    if (probeStampEquals(await storage.getMeta(PROBE_META_KEY), probe)) {
      return { entities: 0, facts: 0, skipped: 0, probeSkipped: true }
    }
    factsTotal = typeof probe.facts?.total === 'number' ? probe.facts.total : null
    // The full walk's stamp source, taken BEFORE the walk (see
    // finishFullWalk): sentinel delta queries answer the per-plane MAX(seq)
    // through the fast path.
    const harvest = await replica.seqCursors()
    chipMode = 'full'
    localStore.setWalkProgress({ phase: 'entities', factsApplied: 0, factsTotal, daysHydrated: 0 })
    const summary = await replica.refresh({ onChunk })
    return await finishFullWalk(summary, harvest, probe)
  } finally {
    // Cleared on success AND failure: a killed walk keeps its applied days
    // visible (that is the UX point) but the walk is over — the chip's
    // state must not outlive it. The existing flushSessionLane catch keeps
    // the error posture; the next tick re-walks.
    localStore.setWalkProgress(null)
    // F1: the guaranteed final flush — walk end AND abnormal exit deliver
    // every suppressed emit (chip clear included) + any pending invalidation
    // as one wave; endCoalescedEmits then closes the suppression scope
    // (backstopping any emit that raced between).
    walkFlush.flushNow()
    localStore.endCoalescedEmits()
  }
}

// ============================================================================
// Dead letters (operator UX ruling 2026-12-17): a rejected effect is terminal
// ============================================================================

/**
 * The drain reject-reason taxonomy, enumerated from the deployed drain
 * handler (`~/memogarden/memogarden-api/api/handlers/drain.py`, read at
 * deployed main `b719f17`). Every `rejected` result is a TERMINAL verdict —
 * a validation or target-resolution failure no retry can fix (transient
 * failures never enter the journal as rejected: transport death, 5xx, 429
 * and 401 stay pending and ride the existing replay backoff / auth lane).
 * Therefore rejected ⇒ dead letter ⇒ inform once, auto-retire, no retry.
 * Raw drain strings are not user-facing (plain-language ruling); each
 * family maps to one plain sentence. Verbatim current vocabulary:
 *
 * | family    | drain reason (verbatim, parameterized)                                                                                                                                                        | plain copy                           |
 * |-----------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|--------------------------------------|
 * | dead-target | `amend for unknown internal uuid (no prior drained create)`                                                                                                                                                 | the item it edited no longer exists  |
 * | dead-target | `amend for unknown global uuid: <uuid>`                                                                                                                                                     | the item it edited no longer exists  |
 * | dead-target | `unknown global relation target: <target>` (entity AND fact lane)                                                                                                                           | the item it edited no longer exists  |
 * | ambiguous | `ambiguous source ref: <exc>` (entity adopt + fact adopt)                                                                                                                                     | it matched more than one item        |
 * | ambiguous | `ambiguous relation target: <exc>` (fact relation adopt)                                                                                                                                      | it matched more than one item        |
 * | invalid   | payload/shape validation failures — `record must be an object`; `invalid internal_uuid (non-empty string, <=128 chars, no control chars)`; `unknown or non-drainable type: <t> (drainable: …)`; `op must be one of ['amend', 'create', 'retire'], got <op>`; `retire payload must be empty (the forget mechanics take no data)`; `payload must be an object`; `payload must not carry the drain-owned 'drain' key`; `payload.refs must be an object`; `payload must not carry the drain-owned refs.<app_id> mapping key`; `<client_created_at\|client_updated_at> must be an ISO-8601 string`; `payload.relations must be a list`; `payload.relations entries must be objects with a non-empty 'target' string`; `create with a core_-prefixed internal_uuid …`; `type mismatch: entity is <t>, amend as <t>`; `type mismatch: entity is <t>, retire as <t>`; `type mismatch: drained as <t>, amend as <t>`; `type mismatch: drained as <t>, retire as <t>`; `unknown or non-drainable fact type: <t> …`; `facts are immutable: op must be 'create', got <op> …`; `unknown payload field(s): <k> (allowed: …)`; `payload.data must be an object`; `payload.metadata …` (shape / drain-owned key / refs.<app_id> key / source mismatch); `payload.canonical_at must be an ISO-8601 string`; `fact relations reference soil facts, not core entities: <target>` (the relation-plane mismatch) | the change couldn't be applied to current data |
 * | unknown   | anything unmapped (incl. a locally-discarded effect's `last_error`)                                                                                                                           | the change couldn't be applied to current data |
 *
 * NOT a reject: `relation target not yet drained: <target>` — the handler
 * answers that as `deferred` (never `rejected`); the record stays queued
 * and retries on a later flush.
 */

interface DeadLetterFamily {
  family: 'dead-target' | 'ambiguous'
  /** Case-insensitive substring needles into the raw drain reason. */
  needles: string[]
  plain: string
}

const DEAD_LETTER_FAMILIES: DeadLetterFamily[] = [
  {
    family: 'dead-target',
    needles: ['unknown internal uuid', 'unknown global uuid', 'unknown global relation target'],
    plain: 'the item it edited no longer exists',
  },
  {
    family: 'ambiguous',
    needles: ['ambiguous'],
    plain: 'it matched more than one item',
  },
]

/** The invalid family AND every unmapped reason share the generic copy. */
const DEAD_LETTER_GENERIC = "the change couldn't be applied to current data"

/** One raw drain reason → its family's plain copy (case-insensitive
 *  substring-family matching per the table above). */
export function plainDeadLetterReason(reason: string): string {
  const haystack = reason.toLowerCase()
  for (const fam of DEAD_LETTER_FAMILIES) {
    if (fam.needles.some((needle) => haystack.includes(needle))) return fam.plain
  }
  return DEAD_LETTER_GENERIC
}

/** The dead-letter chip copy: count-aware, led by the FIRST letter's plain
 *  reason (the ruled singular/plural shapes). */
export function deadLetterCopy(reasons: string[]): string {
  const plain = plainDeadLetterReason(reasons[0] ?? '')
  return reasons.length <= 1
    ? `a queued change was dropped — ${plain}`
    : `${reasons.length} queued changes were dropped — ${plain}`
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
 *  banner). Rejected effects are DEAD LETTERS (operator UX ruling
 *  2026-12-17 — rejected is terminal, transient failures never enter the
 *  journal as rejected): the flush informs once through the dead-letter
 *  chip lane (plain copy, no retry button; the chip auto-retires the
 *  letters after 15 s via {@link discardDeadLetters}) and they are never
 *  replayed (journal state `rejected`). */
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
    const letters = await rejectedLetters()
    if (letters.length > 0) {
      // The dead-letter lane (ruling 2026-12-17): terminal rejects inform
      // once in plain language — the chip renders it WITHOUT the retry
      // button and arms the 15 s auto-retire. Transport-class errors keep
      // the retryable lane untouched.
      localStore.setSyncDeadLetter(deadLetterCopy(letters.map((l) => l.reason)))
    } else {
      localStore.setSyncError(null)
    }
    localStore.setSyncStatus(letters.length > 0 ? 'error' : (await pendingCount()) > 0 ? 'pending' : 'idle')
    // Core truth convergence: refresh right after a flush (mirrors the
    // legacy engine's post-flush pull; failures degrade to the cached view).
    // AUTH DEATH PROPAGATES (C5 fix, E2E S17): a 401 here is the session's
    // verdict — swallowing it left an unauthenticated lane silently inert
    // (capture surfaces live, no banner, no login path). Other refresh
    // failures keep the flushed posture; the next focus refreshes again.
    try {
      await sessionPull()
      if (letters.length === 0) localStore.setSyncStatus((await pendingCount()) > 0 ? 'pending' : 'idle')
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
      ...(letters.length > 0 ? { rejected: letters[0] } : {}),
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

/** Every unsettled dead letter (journal state `rejected`), seq order, with
 *  the entry's RAW drain reason (`results`' rejected reason, else the
 *  `last_error` the local rollback stamped, else the bare verdict).
 *  Discarded letters — already retired by {@link discardDeadLetters} — are
 *  not enumerated again, so a later flush raises nothing. */
async function rejectedLetters(): Promise<Array<{ effect_id: string; reason: string }>> {
  const letters: Array<{ effect_id: string; reason: string }> = []
  for (const entry of await sessionLane().outbox.entries()) {
    if (entry.state !== 'rejected') continue
    const reason = entry.results?.find((r) => r.status === 'rejected')?.reason ?? entry.last_error ?? 'rejected'
    letters.push({ effect_id: entry.effect_id, reason })
  }
  return letters
}

/**
 * Retire the dead letters — what the dead-letter chip's × dismiss calls
 * early and its 15 s timer calls (operator UX ruling 2026-12-17: rejected
 * effects are terminal; nothing is gained by keeping them). Discards every
 * rejected journal entry (`outbox.discardRejected()`), then — when the
 * dead-letter state is still the one showing — clears it and re-evaluates
 * the pending posture. If a transport-class error replaced the display in
 * the meantime (a flush raced the timer), the discard STILL ran (retire the
 * change) but that error keeps its lane and the status is left alone.
 * Idempotent.
 *
 * ENTITY-CREATE TEARDOWN (memogarden#35 defer-reject): the draft rows a
 * rejected create minted in the TADA replica (the UI's own optimistic
 * view — the AFLOAT list enumerates it) are deleted with the journal
 * retire, before the pending re-evaluation. Neither the pull walks (they
 * never delete client-minted rows) nor the flush feedback (mapped/
 * duplicate only) touches them, so without this a discarded create kept
 * its ghost AFLOAT row forever. The session storage's optimistic twin is
 * torn down by the outbox's own discardRejected; this is the UI store's
 * half. Invalidates the read caches on change (the pull paths' posture).
 */
export async function discardDeadLetters(): Promise<void> {
  const draftUids: string[] = []
  for (const entry of await sessionLane().outbox.entries()) {
    if (entry.state !== 'rejected' || entry.kind !== 'entity-create') continue
    for (const record of entry.records) draftUids.push(record.internal_uuid)
  }
  await sessionLane().outbox.discardRejected()
  if (draftUids.length > 0 && (await localStore.discardDraftItems(draftUids))) {
    invalidateReadQueries()
  }
  if (localStore.snapshotState().syncErrorKind !== 'dead-letter') return
  localStore.setSyncError(null)
  localStore.setSyncStatus((await pendingCount()) > 0 ? 'pending' : 'idle')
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
