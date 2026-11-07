import { z } from 'zod'

export const Uid = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
)
/** Naive local wall-clock minute, e.g. "2026-10-12T09:00" — always read in the item's timeZone. */
export type Naive = string
/** Local calendar day, e.g. "2026-10-12". */
export type LocalDate = string

export const NaiveDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
export const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
/** ISO-8601 duration, e.g. "PT1H", "PT30M". */
export const IsoDuration = z.string().regex(/^P(?=\d|T\d)(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?$/)

export const Kind = z.enum(['task', 'event'])
export const Status = z.enum(['confirmed', 'tentative', 'cancelled'])

export const Ref = z.object({
  rel: z.string().default('relates-to'),
  uid: Uid,
})

export const Recovery = z.object({
  /** The local day the item was scheduled for and missed. */
  date: LocalDateSchema,
  scheduledStart: NaiveDateTime,
})

export const Reschedule = z.object({
  from: NaiveDateTime,
  to: NaiveDateTime,
  at: NaiveDateTime,
})

export const ItemSchema = z.object({
  uid: Uid,
  kind: Kind,
  title: z.string().min(1),
  notes: z.string().optional(),
  /** Absent while floating. */
  start: NaiveDateTime.optional(),
  duration: IsoDuration.optional(),
  timeZone: z.string().min(1),
  status: Status.default('confirmed'),
  /** Visibility gate: hidden from frame and timeline before this date. */
  appearAfter: LocalDateSchema.optional(),
  /** Fire a notification when `start` is reached (TickTick reminders ≙ TRIGGER:PT0S). */
  notify: z.boolean().optional(),
  focus: z.boolean().optional(),
  tags: z.array(z.string().min(1)).default([]),
  refs: z.array(Ref).default([]),
  recoveries: z.array(Recovery).default([]),
  reschedules: z.array(Reschedule).default([]),
  /** Series templates only (stored under series/). */
  recurrenceRule: z.string().optional(),
  /** Set on materialized occurrences. */
  recurrenceOf: Uid.optional(),
  /** Set on follow-on items: uid of the item this one is a result of (chain
   *  of events, PRD §10.32). Carried by the new item only — the predecessor
   *  is never written, so done/cancelled/imported freeze rules hold; the
   *  reverse direction is computed by scanning. */
  followedFrom: Uid.optional(),
  /** Provenance: 'ticktick' = imported/synced (title/notes are master-owned in
   *  TickTick, so the item is frozen here); absent = created in tada (editable). */
  source: z.enum(['ticktick']).optional(),
  /** Tasks, at check time. */
  completedAt: NaiveDateTime.optional(),
  createdAt: NaiveDateTime,
  updatedAt: NaiveDateTime,
})
export type Item = z.infer<typeof ItemSchema>

export const SnapshotEntrySchema = z
  .object({
    uid: Uid,
    kind: Kind,
    title: z.string(),
    notes: z.string().optional(),
    start: NaiveDateTime.optional(),
    duration: IsoDuration.optional(),
    /** How the item's story ended (§10.57): 'done' = carried out, 'cancelled'
     *  = decided not to carry it out. Default 'done' covers entries written
     *  before §10.57 — those are all done. */
    outcome: z.enum(['done', 'cancelled']).default('done'),
    /** Check-off time (outcome 'done'). */
    completedAt: NaiveDateTime.optional(),
    /** Don't-do decision time (outcome 'cancelled'). */
    cancelledAt: NaiveDateTime.optional(),
    tags: z.array(z.string()).default([]),
  })
  .refine((e) => (e.completedAt !== undefined) !== (e.cancelledAt !== undefined), {
    error: 'snapshot entry carries exactly one of completedAt / cancelledAt',
  })
export type SnapshotEntry = z.infer<typeof SnapshotEntrySchema>

/** The entry's resolution time — completedAt for done, cancelledAt for
 *  cancelled (§10.57); the schema guarantees exactly one exists. Powers every
 *  sort/display so done and cancelled interleave by time honestly. */
export function entryAt(e: SnapshotEntry): string {
  return e.completedAt ?? e.cancelledAt!
}

export const SnapshotSchema = z.object({
  date: LocalDateSchema,
  timeZone: z.string(),
  entries: z.array(SnapshotEntrySchema).default([]),
})
export type Snapshot = z.infer<typeof SnapshotSchema>

/** Virtual occurrence of a series, rendered but not yet materialized. */
export interface Occurrence {
  templateUid: string
  start: string
  title: string
  kind: Item['kind']
  duration?: string
  /** Inherited from the template (PRD §10.26). */
  source?: Item['source']
}

export type ListDayResult = {
  date: string
  scheduled: Item[]
  /** Deferred floating items surfacing on this date (PRD §10.33): open, no
   *  `start`, `appearAfter === date`. A distinct undated rail row — never
   *  inside `scheduled`. */
  deferred: Item[]
  occurrences: Occurrence[]
  done: SnapshotEntry[]
}

export type ReviewOutcome = 'done' | 'cancelled' | 'rescheduled' | 'unreviewed' | 'open'

export interface ReviewEventRow {
  item: Item
  outcome: ReviewOutcome
  /** For rescheduled rows: where the item now sits. */
  rescheduledTo?: string
}

export interface ReviewFloatedRow {
  item: Item
  was: string
}

export interface ReviewReport {
  date: string
  zone: string
  events: ReviewEventRow[]
  done: SnapshotEntry[]
  floated: ReviewFloatedRow[]
}

export type SearchHitSource = 'item' | 'series' | 'snapshot'

export interface SearchHit {
  source: SearchHitSource
  uid: string
  title: string
  /** Snapshot date, when source is 'snapshot'. */
  date?: string
  item?: Item
  entry?: SnapshotEntry
}
