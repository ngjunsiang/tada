/** The /mg data lane (slice 5.1b decision 17): Core Task/Recurrence entity
 *  fixtures in the REAL drained shapes (electron mapping.ts projection +
 *  drain overlay; importer translate_entities.py), the adapter's mapping and
 *  degrade paths, and the query client's pagination + csrf retry + 401
 *  semantics. Fixture shapes verified against:
 *  - packages/electron/src/mapping.ts (itemToTaskPayload /
 *    templateToRecurrencePayload) + appkit toDrainRecord (app_local
 *    stripped; data.refs.tada / data.drain overlay from
 *    api/handlers/drain.py)
 *  - providers/tada-importer/tada_importer/translate_entities.py
 *    (task_upsert / recurrence_upsert; metadata.etag = tada naive updatedAt)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setWebappModeForTests } from '../src/lib/base.js'
import { DEFAULT_TADA_ZONE, entityToItem, entityToTemplate, mgQueryAll, MgAuthError, utcIsoToNaive, type MgEntity } from '../src/lib/mg.js'
import { cachedCsrfToken, raiseSessionDead, resetSessionWatch, setSessionExpiredHandler, setCachedCsrfToken } from '../src/lib/session.js'

const UID = 'abcd1234-4d5a-4e6f-8000-000000000001'
const OTHER_UID = 'abcd1234-4d5a-4e6f-8000-000000000002'
const BILLY_UID = 'bd3dc2b3-7843-4dd4-ac0c-3150ef95f2ed' // the live MOM levy series

/** Electron drain lane: full Core-schema projection + the drain overlay. */
function appkitTaskEntity(over: Partial<MgEntity> = {}): MgEntity {
  return {
    uuid: `core_${UID.replaceAll('-', '')}`,
    type: 'Task',
    data: {
      source_id: UID,
      title: 'Water the ferns',
      kind: 'task',
      status: 'confirmed',
      start_at: '2026-12-14T01:00:00Z', // naive 2026-12-14T09:00 in Asia/Singapore
      duration: 'PT1H',
      time_zone: 'Asia/Singapore',
      appear_after: null,
      notify: null,
      focus: true,
      tags: ['garden'],
      recurrence_of: null,
      follows_from: null,
      relations: [{ relation_type: 'follows_from', target: `core_${OTHER_UID.replaceAll('-', '')}` }],
      refs: { tada: UID },
      drain: { client_created_at: '2026-12-01T02:00:00Z', client_updated_at: '2026-12-10T03:24:00Z' },
    },
    metadata: null,
    created_at: '2026-12-13T10:00:00Z',
    updated_at: '2026-12-13T10:00:00Z',
    ...over,
  }
}

/** Importer lane: translate_entities.task_upsert shape (metadata.etag). */
function importerTaskEntity(over: Partial<MgEntity> = {}): MgEntity {
  return {
    uuid: `core_${OTHER_UID.replaceAll('-', '')}`,
    type: 'Task',
    data: {
      source_id: OTHER_UID,
      title: 'Reply to aunt',
      kind: 'task',
      status: 'confirmed',
      start_at: null,
      duration: null,
      time_zone: 'Asia/Singapore',
      appear_after: '2026-12-20',
      notify: null,
      focus: null,
      tags: [],
      recurrence_of: null,
      follows_from: null,
    },
    metadata: { source: 'tada', etag: '2026-11-30T09:12', tada_source: 'ticktick' },
    created_at: '2026-11-30T02:00:00Z',
    updated_at: '2026-11-30T02:00:00Z',
    ...over,
  }
}

/** Electron drain lane: templateToRecurrencePayload shape. */
function recurrenceEntity(over: Partial<MgEntity> = {}): MgEntity {
  return {
    uuid: 'core_rec',
    type: 'Recurrence',
    data: {
      source_id: OTHER_UID,
      title: 'Weekly review',
      kind: 'task',
      rrule: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO',
      start_at: '2026-12-14T01:30:00Z',
      duration: null,
      time_zone: 'Asia/Singapore',
      notify: true,
      tags: [],
    },
    metadata: { source: 'tada', etag: '2026-12-07T08:00' },
    ...over,
  }
}

/** Billy's lane: a finance Recurrence as the live core.db row mints it
 *  (2026-12-17 dump — the MOM maid levy: kind:"transaction" plus the finance
 *  payload amount/currency/account/category and the billy_* carry; billy's
 *  internal uuid-carry fields trimmed — no bearing on tada's mapping). A
 *  foreign kind: tada must skip the row as a template (entityToTemplate →
 *  null, operator-ruled 2026-12-17) while entityToItem stays unmolested. */
function billyRecurrenceEntity(over: Partial<MgEntity> = {}): MgEntity {
  return {
    uuid: 'core_billy_levy',
    type: 'Recurrence',
    data: {
      source_id: BILLY_UID,
      title: 'MOM maid levy',
      kind: 'transaction',
      rrule: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=19',
      start_at: '2026-01-18T16:00:00+00:00',
      duration: null,
      time_zone: 'Asia/Singapore',
      notify: null,
      tags: [],
      amount: -60,
      currency: 'SGD',
      account: 'Household',
      category: 'Family',
      notes: null,
      billy_frequency: 'monthly',
      billy_weekday_mask: null,
      billy_month_anchor: 19,
      billy_end_of_month: false,
      billy_end_date: null,
      billy_source: 'monefy_bin',
      refs: { billy: BILLY_UID },
      scopes: [],
      source: 'billy',
      etag: '2026-12-02T23:14:54.787Z',
    },
    metadata: { source: 'billy' },
    created_at: '2026-02-18T13:23:42Z',
    updated_at: '2026-12-02T15:14:54Z',
    ...over,
  }
}

beforeEach(() => {
  resetSessionWatch()
  setWebappModeForTests(true) // mg.ts is webapp-lane only
  setCachedCsrfToken(null)
  document.cookie = 'mg_app_csrf=cookie-tok'
})

afterEach(() => {
  vi.unstubAllGlobals()
  setWebappModeForTests(null)
  resetSessionWatch()
})

describe('utcIsoToNaive — the drain inverse', () => {
  it('converts UTC instants to the zone wall clock (Singapore +8)', () => {
    expect(utcIsoToNaive('2026-12-14T01:00:00Z', 'Asia/Singapore')).toBe('2026-12-14T09:00')
    expect(utcIsoToNaive('2026-12-01T02:00:00Z', 'Asia/Singapore')).toBe('2026-12-01T10:00')
  })

  it('handles a western zone and its DST offset', () => {
    expect(utcIsoToNaive('2026-07-01T04:00:00Z', 'America/New_York')).toBe('2026-07-01T00:00') // EDT
    expect(utcIsoToNaive('2026-12-14T05:00:00Z', 'America/New_York')).toBe('2026-12-14T00:00') // EST
  })

  it('absent or unparsable answers null — absence is honest', () => {
    expect(utcIsoToNaive(null, 'Asia/Singapore')).toBeNull()
    expect(utcIsoToNaive(undefined, 'Asia/Singapore')).toBeNull()
    expect(utcIsoToNaive('', 'Asia/Singapore')).toBeNull()
    expect(utcIsoToNaive('not a date', 'Asia/Singapore')).toBeNull()
  })
})

describe('entityToItem — the real entity shapes', () => {
  it('maps the electron-lane Task (start, duration, focus, drain timestamps)', () => {
    const item = entityToItem(appkitTaskEntity())
    expect(item).not.toBeNull()
    expect(item!.uid).toBe(UID)
    expect(item!.title).toBe('Water the ferns')
    expect(item!.kind).toBe('task')
    expect(item!.status).toBe('confirmed')
    expect(item!.timeZone).toBe('Asia/Singapore')
    expect(item!.start).toBe('2026-12-14T09:00') // UTC 01:00 → SG wall clock
    expect(item!.duration).toBe('PT1H')
    expect(item!.focus).toBe(true)
    expect(item!.tags).toEqual(['garden'])
    expect(item!.createdAt).toBe('2026-12-01T10:00') // client_created_at → naive
    expect(item!.updatedAt).toBe('2026-12-10T11:24') // client_updated_at → naive
    // degrade: Core carries no completedAt, notes, recoveries, reschedules
    expect(item!.completedAt).toBeUndefined()
    expect(item!.notes).toBeUndefined()
    expect(item!.recoveries).toEqual([])
    expect(item!.reschedules).toEqual([])
  })

  it('maps the importer-lane Task (etag timestamp chain, ticktick source, deferred)', () => {
    const item = entityToItem(importerTaskEntity())
    expect(item).not.toBeNull()
    expect(item!.uid).toBe(OTHER_UID)
    expect(item!.updatedAt).toBe('2026-11-30T09:12') // metadata.etag wins (the tada naive updatedAt)
    expect(item!.source).toBe('ticktick')
    expect(item!.start).toBeUndefined() // floating — honest absence
    expect(item!.appearAfter).toBe('2026-12-20')
    expect(item!.focus).toBeUndefined() // explicit null → absent, never false-claimed
  })

  it('falls back through the timestamp chain (etag → drain → Core row → sentinel)', () => {
    const noEtagNoDrain = entityToItem(
      appkitTaskEntity({
        data: { ...appkitTaskEntity().data, drain: {} },
        metadata: null,
        updated_at: '2026-12-12T06:00:00Z',
        created_at: '2026-12-11T06:00:00Z',
      }),
    )
    expect(noEtagNoDrain!.updatedAt).toBe('2026-12-12T14:00') // Core row → SG naive
    expect(noEtagNoDrain!.createdAt).toBe('2026-12-11T14:00')
    const bare = entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, drain: {} }, metadata: null, created_at: null, updated_at: null }))
    expect(bare!.updatedAt).toBe('1970-01-01T00:00') // the visible sentinel beats a fabricated recent stamp
    expect(bare!.createdAt).toBe('1970-01-01T00:00')
  })

  it('degrades a missing time_zone to the app default zone (never invents one)', () => {
    const item = entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, time_zone: null } }))
    expect(item!.timeZone).toBe(DEFAULT_TADA_ZONE)
  })

  it('rejects rows with no recoverable identity — skipped, never invented', () => {
    expect(entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, source_id: 'not-a-uuid' } }))).toBeNull()
    expect(entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, title: '' } }))).toBeNull()
    expect(entityToItem(appkitTaskEntity({ data: {} } as MgEntity['data']))).toBeNull()
    expect(entityToItem(null as unknown as MgEntity)).toBeNull()
  })

  it('degrades malformed optionals (duration, tags, links) without dropping the row', () => {
    const item = entityToItem(
      appkitTaskEntity({
        data: {
          ...appkitTaskEntity().data,
          duration: 'banana',
          tags: ['ok', '', 42, null],
          recurrence_of: 'garbage',
          followedFrom: undefined,
        },
      }),
    )
    expect(item).not.toBeNull()
    expect(item!.duration).toBeUndefined()
    expect(item!.tags).toEqual(['ok'])
    expect(item!.recurrenceOf).toBeUndefined()
    expect(item!.followedFrom).toBeUndefined()
  })

  it('maps tentative/cancelled statuses; unknown status degrades to confirmed', () => {
    expect(entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, status: 'tentative' } }))!.status).toBe('tentative')
    expect(entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, status: 'cancelled' } }))!.status).toBe('cancelled')
    expect(entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, status: 'banana' } }))!.status).toBe('confirmed')
  })

  it('maps events too (kind=event renders the dot, not a check)', () => {
    const item = entityToItem(appkitTaskEntity({ data: { ...appkitTaskEntity().data, kind: 'event' } }))
    expect(item!.kind).toBe('event')
  })
})

describe('entityToTemplate — Recurrence entities', () => {
  it('carries the rrule verbatim as the series template', () => {
    const template = entityToTemplate(recurrenceEntity())
    expect(template).not.toBeNull()
    expect(template!.recurrenceRule).toBe('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO')
    expect(template!.uid).toBe(OTHER_UID)
    expect(template!.notify).toBe(true)
  })

  it('an entity without a usable rrule degrades to a template with no rule', () => {
    const template = entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, rrule: null } }))
    expect(template).not.toBeNull()
    expect(template!.recurrenceRule).toBeUndefined()
  })

  // --- the series-end stamp (the lane-completion slice, B): a Recurrence
  // --- ends by STAMPING source_status: 'ended' — project it to cancelled.

  it('maps source_status: ended to a cancelled template (the series-end stamp projection)', () => {
    const ended = entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, source_status: 'ended' } }))
    expect(ended).not.toBeNull()
    expect(ended!.status).toBe('cancelled')
    // the stamp rides Task rows harmlessly too (they never carry it —
    // Tasks end by conversion and never project at all) — but an ended
    // Task-shaped row, if one ever existed, reads cancelled the same way
    const taskShaped = entityToItem({ ...recurrenceEntity(), type: 'Task', data: { ...recurrenceEntity().data, source_status: 'ended' } })
    expect(taskShaped!.status).toBe('cancelled')
  })

  it('a live template (no stamp, no cancelled status) stays confirmed', () => {
    expect(entityToTemplate(recurrenceEntity())!.status).toBe('confirmed')
    // an explicit live-source_status never exists, but any other value
    // must not flip the status (only the exact 'ended' stamp does)
    expect(entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, source_status: 'live' } }))!.status).toBe('confirmed')
  })

  // --- the kind gate (operator-ruled 2026-12-17): tada renders only its own ---

  it('skips a foreign-kind series — the billy MOM levy shape renders nothing', () => {
    // The whole billy payload rides along (amount/currency/account/category,
    // billy_* carry) and the identity is fully usable — the kind alone gates.
    expect(entityToItem(billyRecurrenceEntity())).not.toBeNull() // the Task lane is untouched
    expect(entityToTemplate(billyRecurrenceEntity())).toBeNull()
  })

  it('the gate is set membership on kind, not a billy blocklist', () => {
    expect(entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, kind: 'banana' } }))).toBeNull()
    expect(entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, kind: 5 } }))).toBeNull()
  })

  it('renders a kind:"event" template (the gcal future-conformer case)', () => {
    const template = entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, kind: 'event' } }))
    expect(template).not.toBeNull()
    expect(template!.kind).toBe('event')
    expect(template!.recurrenceRule).toBe('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO')
  })

  it('renders a kind-less template (tada-legacy tolerance — the census found zero live)', () => {
    const legacy = recurrenceEntity()
    delete (legacy.data as Record<string, unknown>)['kind']
    const template = entityToTemplate(legacy)
    expect(template).not.toBeNull()
    expect(template!.kind).toBe('task') // entityToItem's kind collapse still defaults
  })

  it('a null kind rides the legacy tolerance (null is absence, not a foreign claim)', () => {
    expect(entityToTemplate(recurrenceEntity({ data: { ...recurrenceEntity().data, kind: null } }))).not.toBeNull()
  })
})

/* --- the query client ----------------------------------------------------- */

function page(results: MgEntity[], total: number, start_index: number) {
  return { ok: true, result: { results, total, start_index, count: results.length } }
}

describe('mgQueryAll — pagination, csrf retry, auth semantics', () => {
  it('pages through the inventory until total is reached', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; csrf: string | undefined }> = []
    const pages = [
      page([appkitTaskEntity(), importerTaskEntity()], 3, 0),
      page([recurrenceEntity()], 3, 2),
    ]
    let n = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body)),
          csrf: (init?.headers as Record<string, string>)?.['X-MG-CSRF'],
        })
        return { status: 200, ok: true, type: 'default', json: async () => pages[n++] } as unknown as Response
      }),
    )
    const rows = await mgQueryAll('Task')
    expect(rows).toHaveLength(3)
    expect(calls.map((c) => c.body.start_index)).toEqual([0, 2])
    expect(calls.map((c) => c.body.op)).toEqual(['query', 'query'])
    expect(calls[0].csrf).toBe('cookie-tok') // the double-submit echo
  })

  it('a stale csrf (403 csrf_failed) refreshes via GET /auth/session and retries ONCE', async () => {
    let posts = 0
    const seenUrls: string[] = []
    const retryCsrf: Array<string | undefined> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seenUrls.push(String(input))
        if (init?.method === 'POST') {
          posts += 1
          retryCsrf.push((init.headers as Record<string, string>)?.['X-MG-CSRF'])
          if (posts === 1) {
            return {
              status: 403,
              ok: false,
              type: 'default',
              json: async () => ({ ok: false, error: { message: 'CSRF token missing or invalid', code: 'csrf_failed' } }),
            } as unknown as Response
          }
          return { status: 200, ok: true, type: 'default', json: async () => page([], 0, 0) } as unknown as Response
        }
        // the real refresh REPLACES the rolled cookie server-side — simulate
        // that by clearing the stale one so the cache fallback answers
        document.cookie = 'mg_app_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT'
        return {
          status: 200,
          ok: true,
          type: 'default',
          json: async () => ({ user: { id: 'usr_1', username: 'operator' }, csrf_token: 'fresh-tok' }),
        } as unknown as Response
      }),
    )
    const rows = await mgQueryAll('Task')
    expect(rows).toEqual([])
    expect(posts).toBe(2) // exactly one retry — a second csrf_failed propagates
    expect(seenUrls).toContain('/auth/session')
    // the retry echoed the FRESH token from the introspect refresh (the live
    // cookie would win whenever present — this stub sets none)
    document.cookie = 'mg_app_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT'
    expect(cachedCsrfToken()).toBe('fresh-tok')
    expect(retryCsrf).toEqual(['cookie-tok', 'fresh-tok'])
  })

  it('an explicit 401 raises the session-dead handler and rejects with MgAuthError', async () => {
    const onExpired = vi.fn()
    setSessionExpiredHandler(onExpired)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 401, ok: false, type: 'default', json: async () => ({}) }) as unknown as Response),
    )
    await expect(mgQueryAll('Task')).rejects.toBeInstanceOf(MgAuthError)
    expect(onExpired).toHaveBeenCalledTimes(1)
  })

  it('a network death routes through the auth probe (outage ≠ death)', async () => {
    const probeUrls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        probeUrls.push(String(input))
        throw new TypeError('network down')
      }),
    )
    await expect(mgQueryAll('Task')).rejects.toBeInstanceOf(TypeError)
    // watchForAuthDeath probed /auth/session; the outage answer kept the
    // handler quiet (an assert on the handler belongs to session.test)
    expect(probeUrls).toContain('/auth/session')
    expect(raiseSessionDead).toBeDefined()
  })

  it('a malformed envelope (2xx but not /mg) is an http ApiError, not a crash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, ok: true, type: 'default', json: async () => ({ hello: true }) }) as unknown as Response),
    )
    await expect(mgQueryAll('Task')).rejects.toMatchObject({ code: 'http' })
  })
})
