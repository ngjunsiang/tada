/**
 * Snapshot fact feeder — tada's `DrainFactSource` (slice 5.1b, design
 * decisions 11–15; ruling R1). Reads the app-local snapshot journal
 * (`app_local/snapshots/<YYYY-MM-DD>.json`) and produces Event/Note fact
 * records shaped EXACTLY like the importer translation
 * (`providers/tada-importer/tada_importer/translate.py` is the shape of
 * record):
 *
 *   Event  internal uuid `<uid>::<day>`
 *          data     {source_id: <raw uid>, title, kind, start_at?, ends_at?, tags?}
 *          metadata {source: <appId>, day, status, resolved_at,
 *                    recurrence_of?/follows_from?  (native chain links,
 *                    carried into memory at conversion — event.yaml
 *                    METADATA; read from the stored Task record's
 *                    lossless app_local.raw, absent stays absent)}
 *          canonical_at resolved_at (completed) else (start_at else resolved_at)
 *   Note   internal uuid `<uid>::<day>::note`   (only when notes non-blank)
 *          data     {description: <raw notes>}
 *          metadata {source: <appId>, day, task_source_id: <raw uid>}
 *          relations [{relation_type: "contained_by", target: <Event internal uuid>}]
 *
 * The `contained_by` relation makes the existing Kahn ordering put every
 * Event before its Note (DrainClient merges facts BEFORE ordering).
 *
 * Cursor (`app_local/drain-facts-cursor.json`, decision 14):
 *   {last_day: <YYYY-MM-DD> | null, boundary: {<day>: [uid, …]}}
 *   - days < last_day  : fully drained;
 *   - last_day         : drained up to (exclusive) the boundary uid set;
 *   - days > last_day  : not drained.
 * The cursor advances ONLY from acked batch results (write-after-ack —
 * `onBatchAcked` fires after the drain_log `acked` entry is fsynced), and
 * only over per-entry terminal successes (`mapped`/`duplicate`); deferred
 * or rejected records keep their day at the cursor frontier so the next run
 * re-emits them. Rebuilds are deterministic, so a kill before ack re-emits
 * identical records and the server dedupes via `metadata.refs.<app_id>`
 * replay / cross-lane adopt — records adopted from the importer lane carry
 * their existing `soil_` uuid in the ack, land in remap.json exactly like
 * minted ones, and advance the cursor identically.
 *
 * `at`/`start` are naive local wall times read against the SNAPSHOT FILE's
 * `timeZone` field (mirroring translate.py's zone parameter); UTC math rides
 * the same luxon lane as the entity mapping (`mapping.ts naiveToUtcIso`) and
 * emits Python-`isoformat`-style `+00:00` strings so drained payloads are
 * byte-compatible with the importer lane.
 */
import { DateTime } from 'luxon'

import { SnapshotSchema, type Snapshot, type SnapshotEntry } from '@tada/core'
import {
  AppkitError,
  type DrainFactSource,
  type DrainResultStatus,
  type FactDrainRecord,
  type LocalStore,
} from '@memogarden/appkit'

import { rawItemOfPayload } from './mapping.js'

// ============================================================================
// Cursor (decision 14)
// ============================================================================

export const CURSOR_FILE = 'drain-facts-cursor.json'

/** `app_local/drain-facts-cursor.json` — at most ONE partial day (last_day) exists. */
export interface DrainFactsCursor {
  last_day: string | null
  boundary: Record<string, string[]>
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Lenient read: a missing/blank/garbage cursor means "nothing drained yet". */
export function normalizeCursor(raw: unknown): DrainFactsCursor {
  if (raw === null || typeof raw !== 'object') return { last_day: null, boundary: {} }
  const r = raw as Record<string, unknown>
  const last =
    typeof r['last_day'] === 'string' && DAY_RE.test(r['last_day']) ? r['last_day'] : null
  const boundary: Record<string, string[]> = {}
  const rawBoundary = r['boundary']
  if (rawBoundary !== null && typeof rawBoundary === 'object' && !Array.isArray(rawBoundary)) {
    for (const [day, uids] of Object.entries(rawBoundary as Record<string, unknown>)) {
      if (!DAY_RE.test(day) || !Array.isArray(uids)) continue
      const clean = uids.filter((u): u is string => typeof u === 'string' && u.length > 0)
      if (clean.length > 0) boundary[day] = clean
    }
  }
  return { last_day: last, boundary }
}

// ============================================================================
// Deterministic internal uuids (decision 12)
// ============================================================================

/** tada uids are UUID-shaped (`@tada/core` Uid) — `::` is unambiguous. */
const UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function eventInternalUuid(uid: string, day: string): string {
  return `${uid}::${day}`
}

export function noteInternalUuid(uid: string, day: string): string {
  return `${uid}::${day}::note`
}

/** Parse a deterministic fact uuid back to (uid, day); null for non-fact ids. */
export function parseFactInternalUuid(internal: string): { uid: string; day: string } | null {
  const parts = internal.split('::')
  if (parts.length !== 2 && parts.length !== 3) return null
  if (parts.length === 3 && parts[2] !== 'note') return null
  const [uid, day] = parts
  if (!UID_RE.test(uid) || !DAY_RE.test(day)) return null
  return { uid, day }
}

// ============================================================================
// UTC math — mirrors translate.py against the snapshot file's timeZone
// ============================================================================

/** Luxon UTC ISO in the Python-`isoformat` shape: `+00:00` suffix, seconds always. */
function isoUtcPlus(dt: DateTime): string {
  const iso = dt.toUTC().toISO({ suppressMilliseconds: true })!
  return iso.endsWith('Z') ? `${iso.slice(0, -1)}+00:00` : iso
}

/**
 * Naive local wall time (`YYYY-MM-DDTHH:MM`) in `zone` → UTC ISO string in
 * the Python-`isoformat` shape (seconds always, `+00:00`), the same luxon
 * lane as `mapping.ts naiveToUtcIso` (ICU tz database). Snapshot entries are
 * schema-validated, so a throw here means a corrupt zone label — loud, not
 * silent mis-conversion.
 */
export function naiveToUtcIso(naive: string, zone: string): string {
  const dt = DateTime.fromISO(naive, { zone })
  if (!dt.isValid) {
    throw new AppkitError(
      `invalid naive datetime ${JSON.stringify(naive)} for zone ${JSON.stringify(zone)}` +
        (dt.invalidReason ? ` (${dt.invalidReason})` : ''),
      'fact_feeder_bad_naive',
    )
  }
  return isoUtcPlus(dt)
}

/** translate.py's duration grammar — full match or null (absence is honest). */
const DURATION_RE = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/

/**
 * start + ISO duration → EXCLUSIVE ends_at in UTC, Python-style string.
 * Null on an unparseable duration — a bad duration must not corrupt the
 * slot (translate.py semantics).
 */
export function endsAtUtcIso(startNaive: string, duration: string, zone: string): string | null {
  const match = DURATION_RE.exec(duration.trim())
  if (!match) return null
  const days = match[1] ? parseInt(match[1], 10) : 0
  const hours = match[2] ? parseInt(match[2], 10) : 0
  const minutes = match[3] ? parseInt(match[3], 10) : 0
  const seconds = match[4] ? parseInt(match[4], 10) : 0
  const start = DateTime.fromISO(startNaive, { zone })
  if (!start.isValid) return null
  return isoUtcPlus(start.plus({ days, hours, minutes, seconds }))
}

// ============================================================================
// Entry translation — the translate.py analog (shape of record)
// ============================================================================

/** outcome → metadata.status (translate.py `_STATUS_BY_OUTCOME` minus the reserved 'skipped'). */
const STATUS_BY_OUTCOME: Record<string, string> = {
  done: 'completed',
  cancelled: 'cancelled',
}

/**
 * Translate one snapshot entry into its fact records: the Event, then the
 * Note when the notes are non-blank (raw text carried, blank-gated —
 * translate.py semantics). Entries with an outcome outside
 * {done, cancelled} yield nothing (unknown outcomes yield no facts).
 *
 * `links` carries the Task entity's native chain links
 * (recurrenceOf/followedFrom) — R3: they ride into memory at conversion
 * (event.yaml METADATA; the importer lane carries them, translate.py).
 * Absent links stay absent (degrade, never fabricate).
 */
export function translateSnapshotEntry(
  entry: SnapshotEntry,
  day: string,
  timeZone: string,
  appId: string,
  links?: { recurrenceOf?: string; followedFrom?: string },
): FactDrainRecord[] {
  const status = STATUS_BY_OUTCOME[entry.outcome]
  if (status === undefined) return []

  const resolvedAt = naiveToUtcIso(entry.at, timeZone)
  const startUtc = entry.start ? naiveToUtcIso(entry.start, timeZone) : null
  const endsUtc =
    entry.start && entry.duration ? endsAtUtcIso(entry.start, entry.duration, timeZone) : null

  const data: Record<string, unknown> = {
    source_id: entry.uid,
    title: entry.title,
    kind: entry.kind,
  }
  if (startUtc) data['start_at'] = startUtc
  if (endsUtc) data['ends_at'] = endsUtc
  if (entry.tags.length > 0) data['tags'] = entry.tags

  const metadata: Record<string, unknown> = {
    source: appId,
    day,
    status,
    resolved_at: resolvedAt,
  }
  if (links?.recurrenceOf) metadata['recurrence_of'] = links.recurrenceOf
  if (links?.followedFrom) metadata['follows_from'] = links.followedFrom

  // canonical_at: when it finished, else the slot it was meant for, else
  // the decision moment (translate.py).
  const canonicalAt = status === 'completed' ? resolvedAt : (startUtc ?? resolvedAt)

  const event: FactDrainRecord = {
    internal_uuid: eventInternalUuid(entry.uid, day),
    type: 'Event',
    op: 'create',
    payload: { data, metadata, canonical_at: canonicalAt },
  }

  const notes = entry.notes ?? ''
  if (!notes.trim()) return [event]

  const note: FactDrainRecord = {
    internal_uuid: noteInternalUuid(entry.uid, day),
    type: 'Note',
    op: 'create',
    payload: {
      data: { description: notes },
      metadata: { source: appId, day, task_source_id: entry.uid },
      canonical_at: canonicalAt,
      relations: [{ relation_type: 'contained_by', target: event.internal_uuid }],
    },
  }
  return [event, note]
}

// ============================================================================
// The feeder
// ============================================================================

export interface SnapshotFactFeederOptions {
  localStore: LocalStore
  /** The drain app_id — also `metadata.source` on every payload (server: MUST equal app_id). */
  appId: string
}

export class SnapshotFactFeeder implements DrainFactSource {
  private readonly localStore: LocalStore
  readonly appId: string

  constructor(opts: SnapshotFactFeederOptions) {
    this.localStore = opts.localStore
    this.appId = opts.appId
  }

  // -- cursor -----------------------------------------------------------------

  async readCursor(): Promise<DrainFactsCursor> {
    const raw = await this.localStore.readAppLocalJson<unknown>(CURSOR_FILE)
    return normalizeCursor(raw)
  }

  async writeCursor(cursor: DrainFactsCursor): Promise<void> {
    await this.localStore.writeAppLocalJson(CURSOR_FILE, cursor)
  }

  // -- snapshot access ----------------------------------------------------------

  /** Snapshot day files (`<YYYY-MM-DD>.json`), sorted ascending. */
  async snapshotDates(): Promise<string[]> {
    const names = await this.localStore.listAppLocalFiles('snapshots')
    const days: string[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const day = name.slice(0, -'.json'.length)
      if (DAY_RE.test(day)) days.push(day)
    }
    days.sort()
    return days
  }

  /** Load + schema-validate one day file; null when absent. */
  async loadSnapshot(day: string): Promise<Snapshot | null> {
    const raw = await this.localStore.readAppLocalJson<unknown>(`snapshots/${day}.json`)
    if (raw === null) return null
    const parsed = SnapshotSchema.safeParse(raw)
    if (!parsed.success) {
      throw new AppkitError(
        `snapshot file snapshots/${day}.json failed schema validation: ${parsed.error.message}`,
        'fact_feeder_invalid_snapshot',
      )
    }
    return parsed.data
  }

  /** Entry uids of `day` that produce facts (unknown outcomes yield none). Sorted. */
  async drainableUids(day: string): Promise<string[]> {
    const snap = await this.loadSnapshot(day)
    if (!snap) return []
    const uids = snap.entries
      .filter((e) => STATUS_BY_OUTCOME[e.outcome] !== undefined)
      .map((e) => e.uid)
    uids.sort()
    return uids
  }

  // -- DrainFactSource -----------------------------------------------------------

  /**
   * Fact records for every not-yet-cursor-covered day, ascending by day;
   * entries within a day sorted by uid; Event before its Note. Deterministic:
   * identical snapshot + cursor + item-record state rebuild identical record
   * streams (kill-9 replay safety) — the link lookup reads frozen records:
   * a done/cancelled item is core-frozen, so its chain links cannot change
   * under a re-emitted entry.
   */
  async collect(): Promise<FactDrainRecord[]> {
    const cursor = await this.readCursor()
    const out: FactDrainRecord[] = []
    for (const day of await this.snapshotDates()) {
      if (cursor.last_day !== null && day < cursor.last_day) continue
      const done =
        day === cursor.last_day ? new Set(cursor.boundary[day] ?? []) : new Set<string>()
      // last_day with an EMPTY boundary is the recorded "fully drained"
      // state — nothing left to emit for it.
      const fullyDone = day === cursor.last_day && done.size === 0
      if (fullyDone) continue
      const snap = await this.loadSnapshot(day)
      if (!snap) continue
      const entries = [...snap.entries].sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
      for (const entry of entries) {
        if (done.has(entry.uid)) continue
        out.push(
          ...translateSnapshotEntry(
            entry,
            day,
            snap.timeZone,
            this.appId,
            await this.linksOf(entry.uid),
          ),
        )
      }
    }
    return out
  }

  /**
   * The Task entity's native chain links (recurrenceOf/followedFrom) for a
   * snapshot entry's uid, read from the stored record's lossless
   * `app_local.raw`. A missing record or missing link contributes nothing —
   * absence is honest (the fact stays byte-compatible with the importer's
   * optional-key shape).
   */
  private async linksOf(uid: string): Promise<{ recurrenceOf?: string; followedFrom?: string }> {
    const record = await this.localStore.getEntity('Task', uid)
    const raw = rawItemOfPayload(record?.payload)
    const links: { recurrenceOf?: string; followedFrom?: string } = {}
    if (raw?.recurrenceOf) links.recurrenceOf = raw.recurrenceOf
    if (raw?.followedFrom) links.followedFrom = raw.followedFrom
    return links
  }

  /**
   * Write-after-ack cursor advance (decision 14): walk candidate days
   * ascending; a day is covered when every drainable uid of that day has a
   * terminal-success result (this run's acks ∪ the existing boundary).
   * Covered days move the frontier; the first day with remaining uids
   * becomes last_day with the covered uids as its boundary; a day with NO
   * progress stops the walk WITHOUT moving the frontier past undrained
   * days. When every candidate day is covered the cursor points PAST the
   * final day — the pinned invariant (`days < last_day` fully drained)
   * still holds, and `collect()` reaches its terminal no-op state instead
   * of re-emitting the final day as duplicates on every future run.
   */
  async onBatchAcked(results: DrainResultStatus[]): Promise<void> {
    const ackedByDay = new Map<string, Set<string>>()
    for (const result of results) {
      if (result.status !== 'mapped' && result.status !== 'duplicate') continue
      const parsed = parseFactInternalUuid(result.internal_uuid)
      if (!parsed) continue // entity result, or a fact uuid this feeder did not mint
      let set = ackedByDay.get(parsed.day)
      if (!set) {
        set = new Set<string>()
        ackedByDay.set(parsed.day, set)
      }
      set.add(parsed.uid)
    }
    if (ackedByDay.size === 0) return

    const cursor = await this.readCursor()
    const next = await this.advance(cursor, ackedByDay)
    const before = JSON.stringify(cursor)
    const after = JSON.stringify(next)
    if (before !== after) {
      await this.writeCursor(next)
    }
  }

  /** Pure cursor walk (no writes). */
  private async advance(
    cursor: DrainFactsCursor,
    ackedByDay: Map<string, Set<string>>,
  ): Promise<DrainFactsCursor> {
    const dates = await this.snapshotDates()
    const candidates = dates.filter((d) => cursor.last_day === null || d >= cursor.last_day)
    if (candidates.length === 0) return cursor

    let newLast: string | null = null
    const boundaryFor: Record<string, string[]> = {}
    for (const day of candidates) {
      const eligible = await this.drainableUids(day)
      const done = new Set<string>(ackedByDay.get(day) ?? [])
      const priorBoundary = day === cursor.last_day ? (cursor.boundary[day] ?? []) : []
      for (const uid of priorBoundary) done.add(uid)
      const doneInDay = eligible.filter((uid) => done.has(uid))
      // A day is covered when every drainable uid has a terminal ack, OR
      // when it IS the cursor's last_day with an empty boundary — that is
      // the recorded prior state "fully drained, nothing re-emittable",
      // so the frontier may pass it without fresh acks.
      const coveredByPrior = day === cursor.last_day && priorBoundary.length === 0
      if (doneInDay.length >= eligible.length || coveredByPrior) {
        newLast = day
        continue
      }
      if (doneInDay.length > 0 || priorBoundary.length > 0) {
        // Partial frontier: hold here; later days stay beyond the cursor.
        newLast = day
        boundaryFor[day] = doneInDay
      }
      // Zero progress on an untouched day: stop, frontier holds at the last
      // covered day (or stays null when nothing was covered).
      break
    }

    if (newLast === null) return cursor
    const boundary = boundaryFor[newLast]
    if (boundary) return { last_day: newLast, boundary: { [newLast]: boundary } }
    if (newLast === dates[dates.length - 1]) {
      // Every candidate day covered (the walk reached the final day):
      // point past it — collect() then has nothing left to emit.
      return { last_day: dayAfter(newLast), boundary: {} }
    }
    return { last_day: newLast, boundary: {} }
  }
}

/** The calendar day after `day` (YYYY-MM-DD, UTC arithmetic). */
function dayAfter(day: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`)
  return new Date(ms + 86_400_000).toISOString().slice(0, 10)
}
