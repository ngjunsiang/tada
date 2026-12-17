/** The companion webapp's data lane (slice 5.1b decision 17): read-only
 *  `/mg` queries over the platform BFF cookie session — `POST /mg
 *  {op:"query", type:"Task"|"Recurrence", ...}` → `{ok:true, result:{
 *  results:[entity...], total, start_index, count}}` — and the adapter that
 *  maps Core Task/Recurrence entities onto the tada UI item model.
 *
 *  Read-only v1: entities only. Completed history lives in Core as Event
 *  facts (the R1 fact lane), which the viewer does not render yet — a
 *  documented follow-up. Degrade-not-fabricate governs the adapter: fields
 *  Core doesn't carry (notes, completedAt, recoveries, reschedules) are
 *  simply absent — the UI degrades; nothing is invented. Series templates
 *  are additionally kind-gated (entityToTemplate): tada renders only its own
 *  kinds — foreign-kind Recurrences (billy's kind:"transaction" series) are
 *  skipped, never rendered as phantom tada templates (operator-ruled
 *  2026-12-17).
 *
 *  Entity shapes of record (verified 2026-12-14):
 *  - electron drain lane: packages/electron/src/mapping.ts itemToTaskPayload
 *    / templateToRecurrencePayload (Core-schema projection; the lossless
 *    app_local.raw carrier is stripped at the drain wire — see
 *    @memogarden/appkit toDrainRecord).
 *  - importer lane: providers/tada-importer/tada_importer/
 *    translate_entities.py task_upsert / recurrence_upsert (+ metadata etag
 *    = the tada naive updatedAt, metadata.tada_source).
 *  - drain overlay (api/handlers/drain.py): data.refs.tada = internal uuid,
 *    data.drain = {device?, client_created_at?, client_updated_at?}.
 */
import type { Item } from '@tada/core'
import { ApiError } from './api-error.js'
import { bffIntrospect, cachedCsrfToken, raiseSessionDead, watchForAuthDeath } from './session.js'

const MG_PATH = '/mg'
const MG_TIMEOUT_MS = 15_000
/** Page size for the two inventory queries (Task, Recurrence). The api's
 *  QueryRequest caps count at 100 (schemas/semantic.py `le=100`) — a larger
 *  page 400s the whole pull. */
const PAGE_COUNT = 100

/** The zone tada has always run in (packages/electron/src/mapping.ts
 *  DEFAULT_TADA_ZONE — sync-ticktick's JOURNAL_ZONE): the fallback when a
 *  Core entity carries no usable time_zone. */
export const DEFAULT_TADA_ZONE = 'Asia/Singapore'

/** An explicit 401 from the platform: the session is dead — the caller
 *  surfaces the LoginPanel, not an error banner. */
export class MgAuthError extends Error {
  constructor() {
    super('session dead')
    this.name = 'MgAuthError'
  }
}

interface MgEnvelope {
  ok?: unknown
  result?: unknown
}

/** A queried entity row: the core entity table's dict shape (uuid core_-
 *  prefixed; Core-side created_at/updated_at ISO). */
export interface MgEntity {
  uuid: string
  type: string
  data: Record<string, unknown>
  metadata?: Record<string, unknown> | null
  created_at?: string | null
  updated_at?: string | null
}

export interface MgQueryResult {
  results: MgEntity[]
  total: number
  start_index: number
  count: number
}

/** True for the `403 csrf_failed` shape the platform's CSRF guard raises. */
function isCsrfError(e: unknown): boolean {
  return e instanceof ApiError && e.status === 403 && e.code === 'csrf_failed'
}

async function rawMgPost(op: Record<string, unknown>): Promise<{ res: Response; body: MgEnvelope | null }> {
  const csrf = cachedCsrfToken()
  let res: Response
  try {
    res = await fetch(MG_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(csrf ? { 'X-MG-CSRF': csrf } : {}),
      },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify(op),
      signal: AbortSignal.timeout(MG_TIMEOUT_MS),
    })
  } catch (e) {
    // network-level death: offline, platform down — or a dead session, which
    // the probe detects and surfaces as the auth-expired pause
    watchForAuthDeath(e)
    throw e
  }
  const body = (await res.json().catch(() => null)) as MgEnvelope | null
  return { res, body }
}

function errorFrom(res: Response, body: MgEnvelope | null): ApiError {
  const err = body && body.ok === false ? (body as { error?: { message?: string; code?: string } }).error : undefined
  const code = (err?.code ?? (res.status === 403 ? 'csrf_failed' : 'http')) as string
  return new ApiError(err?.message ?? `${res.status} ${res.statusText}`, res.status, code)
}

/** One /mg query attempt. An explicit 401 raises the session-dead handler
 *  (LoginPanel) and rejects with MgAuthError. */
async function mgQueryAttempt(type: string, startIndex: number): Promise<MgQueryResult> {
  const { res, body } = await rawMgPost({ op: 'query', type, count: PAGE_COUNT, start_index: startIndex })
  if (res.status === 401) {
    raiseSessionDead()
    throw new MgAuthError()
  }
  if (!res.ok) throw errorFrom(res, body)
  const env = body as MgEnvelope | null
  if (!env || env.ok !== true) throw new ApiError(`${res.status} ${res.statusText}`, res.status, 'http')
  return env.result as MgQueryResult
}

/** One /mg query page with the csrf stale-token dance: on `403 csrf_failed`,
 *  refresh the double-submit pair via GET /auth/session and retry ONCE. If
 *  the refresh fails or cannot yield a token, rethrow the original error. */
async function mgQueryPage(type: string, startIndex: number): Promise<MgQueryResult> {
  try {
    return await mgQueryAttempt(type, startIndex)
  } catch (e) {
    if (!isCsrfError(e)) throw e
    try {
      await bffIntrospect()
    } catch {
      throw e // refresh failed (likely a dead session) — surface the original
    }
    if (!cachedCsrfToken()) throw e // refresh yielded no token — same call
    return await mgQueryAttempt(type, startIndex) // a second csrf_failed propagates: no loops
  }
}

/** All entities of one type, paging through the inventory (AUTH_SESSION_PATH
 *  is re-exported nowhere; this module is the only /mg speaker). */
export async function mgQueryAll(type: 'Task' | 'Recurrence'): Promise<MgEntity[]> {
  const out: MgEntity[] = []
  let startIndex = 0
  for (;;) {
    const page = await mgQueryPage(type, startIndex)
    const rows = Array.isArray(page?.results) ? page.results : []
    out.push(...rows)
    const total = typeof page.total === 'number' ? page.total : out.length
    startIndex += rows.length
    if (rows.length === 0 || startIndex >= total) break
  }
  return out
}

/* ---------------------------------------------------------------------------
 * Core entity → tada Item adapter (degrade-not-fabricate)
 * ------------------------------------------------------------------------- */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAIVE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** ISO-8601 duration, e.g. "PT1H", "PT45M" (@tada/core IsoDuration). */
const DURATION_RE = /^P(?=\d|T\d)(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?$/

function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v)
}

function naiveOf(v: unknown): string | undefined {
  return typeof v === 'string' && NAIVE_RE.test(v) ? v : undefined
}

/** UTC ISO instant → naive local wall-clock minute in `zone` ("2026-12-
 * 14T09:00"), the inverse of the drain's naiveToUtcIso. Returns null when
 *  absent or unparsable — absence is honest. */
export function utcIsoToNaive(iso: unknown, zone: string): string | null {
  if (typeof iso !== 'string' || iso === '') return null
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return null
  // en-CA yields ISO-ish YYYY-MM-DD; the time parts need zero-padding by hand
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(dt)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const date = `${get('year')}-${get('month')}-${get('day')}`
  const time = `${get('hour')}:${get('minute')}`
  if (!DATE_RE.test(date)) return null
  return `${date}T${time}`
}

/** The best honest updatedAt/createdAt for an Item, in order:
 *  1. the importer lane's metadata.etag (the tada naive updatedAt verbatim);
 *  2. the drain lane's data.drain.client_updated_at / client_created_at
 *     (UTC ISO) → naive in the item zone;
 *  3. the Core entity row's created_at / updated_at (when Core first saw /
 *     last rewrote it) → naive;
 *  4. the epoch sentinel — ItemSchema requires the fields; a visible
 *     1970 stamp beats a fabricated recent one. */
function honestTimestamp(data: Record<string, unknown>, row: MgEntity, zone: string, which: 'created' | 'updated'): string {
  const etag = which === 'updated' ? naiveOf(row.metadata?.['etag']) : undefined
  if (etag) return etag
  const drain = (data['drain'] ?? null) as Record<string, unknown> | null
  const clientAt = drain && typeof drain === 'object' ? drain[`client_${which}_at`] : undefined
  const fromDrain = utcIsoToNaive(clientAt, zone)
  if (fromDrain) return fromDrain
  const fromRow = utcIsoToNaive(which === 'updated' ? row.updated_at : row.created_at, zone)
  if (fromRow) return fromRow
  return '1970-01-01T00:00'
}

function tagsOf(data: Record<string, unknown>): string[] {
  const tags = data['tags']
  if (!Array.isArray(tags)) return []
  return tags.filter((t): t is string => typeof t === 'string' && t.length > 0)
}

function boolOf(v: unknown): boolean | undefined {
  return v === true ? true : undefined
}

/** One Core `Task` entity → a tada Item. Returns null when the entity lacks
 *  an identity tada cannot recover (no uuid-shaped source_id, no title) —
 *  the row is skipped, never invented. */
export function entityToItem(entity: MgEntity): Item | null {
  const data = entity?.data
  if (!data || typeof data !== 'object') return null
  const uid = data['source_id']
  const title = data['title']
  if (!isUuid(uid) || typeof title !== 'string' || title.length === 0) return null
  const zone = typeof data['time_zone'] === 'string' && data['time_zone'].length > 0 ? data['time_zone'] : DEFAULT_TADA_ZONE
  const kind = data['kind'] === 'event' ? 'event' : 'task'
  // Series-end stamp (the lane-completion slice, B): a Recurrence's
  // lifecycle ends by STAMPING `source_status: 'ended'` (unlike Task's
  // conversion) — project it to the template's tada status so an ended
  // series renders cancelled and §10.54 stops generating its occurrences.
  // Runs for Task rows too, harmlessly: Tasks never carry the stamp (they
  // end by conversion — the row is superseded and never projects at all).
  const status =
    data['source_status'] === 'ended'
      ? 'cancelled'
      : data['status'] === 'tentative' || data['status'] === 'cancelled'
        ? data['status']
        : 'confirmed'
  const start = utcIsoToNaive(data['start_at'], zone) ?? undefined
  const updatedAt = honestTimestamp(data, entity, zone, 'updated')
  const appearAfterRaw = data['appear_after']
  const appearAfter = typeof appearAfterRaw === 'string' && DATE_RE.test(appearAfterRaw) ? appearAfterRaw : undefined
  const item: Item = {
    uid,
    kind,
    title,
    duration: typeof data['duration'] === 'string' && DURATION_RE.test(data['duration']) ? data['duration'] : undefined,
    timeZone: zone,
    status,
    appearAfter,
    notify: boolOf(data['notify']),
    focus: boolOf(data['focus']),
    tags: tagsOf(data),
    refs: [],
    recoveries: [],
    reschedules: [],
    recurrenceOf: isUuid(data['recurrence_of']) ? (data['recurrence_of'] as string) : undefined,
    followedFrom: isUuid(data['follows_from']) ? (data['follows_from'] as string) : undefined,
    source: entity.metadata?.['tada_source'] === 'ticktick' ? 'ticktick' : undefined,
    createdAt: honestTimestamp(data, entity, zone, 'created'),
    updatedAt,
    ...(start ? { start } : {}),
  }
  return item
}

/** One Core `Recurrence` entity → a tada series template. The rrule is the
 *  template's recurrenceRule verbatim; an entity without one degrades to a
 *  template with no virtual occurrences (never a fabricated rule).
 *
 *  Kind gate (operator-ruled 2026-12-17): tada renders only its OWN kinds —
 *  'task' | 'event'. A Recurrence whose kind is present and foreign (billy's
 *  kind:"transaction" series) returns null, and every consumer (companion
 *  loadOnce, session-lane chunk apply + end apply) already skips nulls — the
 *  foreign series never becomes a phantom tada template, and the P1
 *  deletion propagation is kind-blind, so dropping it here is a harmless
 *  no-op for deletions. The gate is on kind, NOT source: the shared
 *  Recurrence schema (schemas/recurrence.yaml) makes kind an open
 *  source-convention vocab — a future gcal kind:"event" series is legitimate
 *  tada content a source filter would wrongly hide. Missing or null kind →
 *  allow (tada-legacy tolerance; the 2026-12-17 live census found zero
 *  kind-less rows — 22 billy/"transaction" vs tada/"task" — so that branch
 *  guards pre-kind tada history, not a live shape). Task pulls are
 *  unaffected: the gate lives here only; entityToItem still maps every
 *  identity-usable row. */
export function entityToTemplate(entity: MgEntity): Item | null {
  const item = entityToItem(entity)
  if (!item) return null
  const kind = entity.data['kind']
  if (kind !== undefined && kind !== null && kind !== 'task' && kind !== 'event') return null
  const rrule = entity.data['rrule']
  return { ...item, recurrenceRule: typeof rrule === 'string' && rrule.length > 0 ? rrule : undefined }
}
