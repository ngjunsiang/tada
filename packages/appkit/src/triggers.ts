/**
 * The trigger-verb payload convention of record (unified notification
 * layer, Slice B half 2) — the ONE TypeScript home for the values every
 * tada surface (desktop electron, companion webapp) sends, so each
 * surface's upsert converges on the same natural-key row
 * ({creator, source_key}) instead of the surfaces re-arming each other.
 * The python importer (tada_importer/triggers.py) mirrors these values;
 * the pinning tests on both sides guard the drift.
 *
 - creator `tada` — bound by the LANE credential (enrolled key →
   enrollment name, session → the /apps/<slug>/ Referer slug, agent
   key → the Agent label); the payload never names a creator (key and
   session lanes cannot choose one — api/notification_lanes.py).
 - source_key `<uid>:start` (one-shot item) / `series-<uid>:slot`
   (recurrence-slot series) — syntax doc v0.2 §7.
 - condition at_time: target_field `start_at` (items) / recurrence_slot
   anchored `start_at` + rrule_ref `recurrence_of` (series — the target
   IS the Recurrence entity, the schema's "rule + anchor"; the api and
   the evaluator treat a Recurrence-typed target as its own rule),
   liveness `while notify=true`, `on_miss: drop`.
 - action notify.create with {target.*} templates; open_path
   app-relative (`tada/i/<ref>`, the `@{slot}` occurrence form for
   series) — trellises compose `<origin>/apps/<first-segment>/` +
   open_path, and tada's resolve tolerates the UTC-suffixed occurrence
   form (core slice B).
 */

export const TRIGGER_CREATOR = 'tada'

export function itemSourceKey(uid: string): string {
  return `${uid}:start`
}

export function seriesSourceKey(uid: string): string {
  return `series-${uid}:slot`
}

/** The one-shot item trigger intent (values of record). */
export function itemTriggerPayload(targetGlobalUuid: string): Record<string, unknown> {
  return {
    target_uuid: `core_${targetGlobalUuid}`,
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
  }
}

/** The recurrence-slot series trigger intent (values of record). */
export function seriesTriggerPayload(targetGlobalUuid: string): Record<string, unknown> {
  return {
    target_uuid: `core_${targetGlobalUuid}`,
    condition: {
      kind: 'at_time',
      at_time: {
        kind: 'recurrence_slot',
        anchor_field: 'start_at',
        rrule_ref: 'recurrence_of',
      },
      while: { field: 'notify', equals: true },
      on_miss: 'drop',
    },
    action: {
      verb: 'notify.create',
      args: {
        title: 'tada — {target.title}',
        open_path: 'tada/i/{target.source_id}@{slot}',
      },
    },
  }
}
