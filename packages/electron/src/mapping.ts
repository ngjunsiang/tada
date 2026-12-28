/**
 * Lossless Core-schema mapping: legacy tada `Item` ⇄ §6 store entity records
 * (`entities/Task/<uid>.json`, `entities/Recurrence/<uid>.json`).
 *
 * Core field projections follow the importer of record
 * (`providers/tada-importer/tada_importer/translate_entities.py`) and the
 * migration verification recipe (`notes/tada-electron-migration-verification-recipe.md`):
 * full-resource mirrors with explicit nulls for absent optionals (absent keys
 * keep stored values, explicit null clears), `recurrence_of` / `follows_from`
 * also emitted as `payload.relations` entries so the drain's relation remap
 * can rewrite internal → global uids (targets `@memogarden/appkit`
 * `toDrainRecord` already remaps and drops orphans).
 *
 * Losslessness: every legacy item is preserved VERBATIM under the single
 * `app_local` namespace (`app_local.raw` — §6.2), so `entityToItem` is an
 * exact inverse and the verifier's canonical SHA-256 round-trip identity
 * holds byte-for-byte across all legacy shapes (including pre-schema files
 * that omit defaulted keys like `refs`/`tags`). `app_local` is stripped at
 * the drain wire and NEVER includes the drain-owned `drain` / `refs.tada`
 * namespaces (§7.3 collision guard).
 */
import { DateTime } from 'luxon'
import type { StoredEntityRecord } from '@memogarden/appkit'
import { AppkitError } from '@memogarden/appkit'
import type { Item } from '@tada/core'

/** The journal zone tada has always run in (sync-ticktick.mjs JOURNAL_ZONE). */
export const DEFAULT_TADA_ZONE = 'Asia/Singapore'

/**
 * Legacy naive wall-clock minute (`"2026-10-12T09:00"`, read in `zone`) →
 * UTC ISO-8601 instant, the importer's `to_utc_iso` lane. Returns `null`
 * when absent (explicit null clears a stale stored value — full-mirror
 * semantics) or unparsable.
 */
export function naiveToUtcIso(naive: string | undefined | null, zone: string): string | null {
  if (naive === undefined || naive === null || naive === '') return null
  const dt = DateTime.fromISO(naive, { zone })
  if (!dt.isValid) return null
  return dt.toUTC().toISO({ suppressMilliseconds: true })
}

const APP_LOCAL_KEY = 'app_local'

/** The single lossless carrier: the exact original legacy item JSON. */
export interface TadaAppLocal {
  raw: Item
}

function appLocalOf(payload: Record<string, unknown>): TadaAppLocal | null {
  const al = payload[APP_LOCAL_KEY]
  if (al === null || typeof al !== 'object' || Array.isArray(al)) return null
  const raw = (al as Record<string, unknown>)['raw']
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  return { raw: raw as Item }
}

/**
 * The exact legacy item JSON from a payload's `app_local.raw`, or null when
 * the payload carries none (shape-guarded read; the mapping-mismatch throws
 * stay in {@link itemFromEntity}).
 */
export function rawItemOfPayload(payload: Record<string, unknown> | undefined | null): Item | null {
  if (!payload) return null
  return appLocalOf(payload)?.raw ?? null
}

/**
 * True when `item` NEWLY carries a terminal verdict against the previously
 * stored payload — the Task→Event conversion trigger (the retire
 * translation; task.yaml RESOLUTION: a Task never carries a terminal
 * status, it ends by conversion). Two verdicts, mirroring core:
 *   - done: `completedAt` appears (handleDone);
 *   - cancel: `status` flips to 'cancelled' (handleCancel, plain items —
 *     a template's cancel goes through putTemplate and never lands here).
 * The comparison runs against `app_local.raw` (the lossless carrier), so
 * once the terminal item itself is stored — the conversion path's
 * refreshDrainedCache — the same comparison reads "not newly terminal"
 * and the conversion never re-queues: the stored terminal payload IS the
 * applied marker (idempotent re-done / replayed puts queue nothing).
 * A record with NO stored payload is not a conversion: there is nothing
 * to retire (no drained create exists server-side).
 */
export function isTerminalConversion(
  item: Item,
  prevPayload?: Record<string, unknown> | null,
): boolean {
  const prev = rawItemOfPayload(prevPayload ?? undefined)
  if (!prev) return false
  if (item.completedAt && !prev.completedAt) return true
  if (item.status === 'cancelled' && prev.status !== 'cancelled') return true
  return false
}

/**
 * One open tada item → a Core `Task` entity payload (full-resource mirror).
 * Top-level fields are the `schemas/task.yaml` universe; tada-only fields
 * ride `app_local.raw` verbatim. NEVER sets `drain` or `refs.*` (§7.3 —
 * drain provenance and Core-minted refs are Core-side only).
 */
export function itemToTaskPayload(item: Item, defaultZone?: string): Record<string, unknown> {
  const zone = item.timeZone ?? defaultZone ?? DEFAULT_TADA_ZONE
  const payload: Record<string, unknown> = {
    source_id: item.uid,
    title: item.title,
    kind: item.kind ?? 'task',
    status: item.status ?? 'confirmed',
    start_at: naiveToUtcIso(item.start, zone),
    duration: item.duration ?? null,
    time_zone: zone,
    appear_after: item.appearAfter ?? null,
    notify: item.notify ?? null,
    focus: item.focus ?? null,
    tags: item.tags ?? [],
    recurrence_of: item.recurrenceOf ?? null,
    follows_from: item.followedFrom ?? null,
    [APP_LOCAL_KEY]: { raw: item } satisfies TadaAppLocal,
  }
  const relations: Array<Record<string, unknown>> = []
  if (item.recurrenceOf) {
    relations.push({ relation_type: 'recurrence_of', target: item.recurrenceOf })
  }
  if (item.followedFrom) {
    relations.push({ relation_type: 'follows_from', target: item.followedFrom })
  }
  if (relations.length > 0) payload['relations'] = relations
  return payload
}

/**
 * One series template → a Core `Recurrence` entity payload; `rrule` is the
 * template's `recurrenceRule` verbatim. Lossless fields ride `app_local.raw`.
 */
export function templateToRecurrencePayload(
  template: Item,
  defaultZone?: string,
): Record<string, unknown> {
  const zone = template.timeZone ?? defaultZone ?? DEFAULT_TADA_ZONE
  return {
    source_id: template.uid,
    title: template.title,
    kind: template.kind ?? 'task',
    rrule: template.recurrenceRule,
    start_at: naiveToUtcIso(template.start, zone),
    duration: template.duration ?? null,
    time_zone: zone,
    notify: template.notify ?? null,
    tags: template.tags ?? [],
    [APP_LOCAL_KEY]: { raw: template } satisfies TadaAppLocal,
  }
}

/** Shared inverse: the exact legacy item JSON from `app_local.raw`. */
function itemFromEntity(record: StoredEntityRecord, expectedType: string): Item {
  const payload = record?.payload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AppkitError(
      `entity record ${record?.internal_uuid ?? '?'} has no payload object`,
      'mapping_mismatch',
    )
  }
  if (record.type !== expectedType) {
    throw new AppkitError(
      `entity ${record.internal_uuid} is type ${record.type}, expected ${expectedType}`,
      'mapping_mismatch',
    )
  }
  const al = appLocalOf(payload)
  if (!al) {
    throw new AppkitError(
      `entity ${record.internal_uuid} (${expectedType}) carries no app_local.raw legacy item — not lossless`,
      'mapping_mismatch',
    )
  }
  const item = al.raw
  const sourceId = payload['source_id']
  if (item.uid !== record.internal_uuid || sourceId !== item.uid) {
    throw new AppkitError(
      `entity ${record.internal_uuid} disagrees with its legacy item uid ${String(item.uid)} ` +
        `(source_id ${String(sourceId)})`,
      'mapping_mismatch',
    )
  }
  return item
}

/** `entities/Task/<uid>.json` → the exact legacy item (SHA-256-identical). */
export function entityToItem(record: StoredEntityRecord): Item {
  return itemFromEntity(record, 'Task')
}

/** `entities/Recurrence/<uid>.json` → the exact legacy series template. */
export function entityToTemplate(record: StoredEntityRecord): Item {
  return itemFromEntity(record, 'Recurrence')
}

/** ISO-UTC `client_*_at` from an item's naive timestamps (record header lane). */
export function clientTimestamps(item: Item, defaultZone?: string): {
  client_created_at: string
  client_updated_at: string
} {
  const zone = item.timeZone ?? defaultZone ?? DEFAULT_TADA_ZONE
  const now = new Date().toISOString()
  return {
    client_created_at: naiveToUtcIso(item.createdAt, zone) ?? now,
    client_updated_at: naiveToUtcIso(item.updatedAt, zone) ?? now,
  }
}

/** Strip `app_local` for the drained wire projection (re-exported convenience). */
export function wireProjection(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === APP_LOCAL_KEY) continue
    out[key] = value
  }
  return out
}
