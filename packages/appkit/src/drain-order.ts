/**
 * Pure drain-wire helpers shared by the app-key DrainClient and the
 * session-lane outbox (§5.2): the hard batch cap, chunking, and the
 * topological dependency ordering (§7.3). Extracted from drain.ts so
 * browser-lane modules (src/session/) reuse them without drain.ts's
 * node:crypto import. drain.ts re-exports the public names.
 */

import type { DrainRecord } from './types.js'

/** Hard wire cap — `MAX_DRAIN_BATCH_RECORDS`, api/handlers/drain.py:73. */
export const MAX_DRAIN_BATCH_RECORDS = 1000

/** Chunk `items` into consecutive slices of at most `size`. */
export function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

function relationTargets(payload: Record<string, unknown>): string[] {
  const relations = payload['relations']
  if (!Array.isArray(relations)) return []
  const targets: string[] = []
  for (const rel of relations) {
    if (rel !== null && typeof rel === 'object') {
      const target = (rel as Record<string, unknown>)['target']
      if (typeof target === 'string' && target) targets.push(target)
    }
  }
  return targets
}

/** True for the `core_`-prefixed global-uuid form (minted only by Core, §6.2). */
export function isCorePrefixed(uuid: string): boolean {
  return uuid.startsWith('core_')
}

function drainSortKey(rec: DrainRecord): [string, string] {
  return [rec.client_created_at ?? '', rec.internal_uuid]
}

function compareDrainRecords(a: DrainRecord, b: DrainRecord): number {
  const ka = drainSortKey(a)
  const kb = drainSortKey(b)
  if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1
  if (ka[1] !== kb[1]) return ka[1] < kb[1] ? -1 : 1
  return 0
}

/**
 * Kahn's algorithm with a deterministic tie-break by
 * `(client_created_at, internal_uuid)`. Referenced targets come before
 * referencing records. Cycles break deterministically (smallest key
 * first) so Core answers `deferred` for the cycle members instead of the
 * SDK crashing or livelocking.
 */
export function orderRecordsTopologically(records: DrainRecord[]): DrainRecord[] {
  const byUuid = new Map<string, DrainRecord>()
  for (const rec of records) byUuid.set(rec.internal_uuid, rec)

  // edges: target → dependents (target must come first)
  const dependents = new Map<string, Set<string>>()
  const indegree = new Map<string, number>()
  for (const rec of records) {
    if (!indegree.has(rec.internal_uuid)) indegree.set(rec.internal_uuid, 0)
  }
  for (const rec of records) {
    for (const target of relationTargets(rec.payload)) {
      if (target === rec.internal_uuid) continue // self-relation: no ordering edge
      if (!byUuid.has(target) || isCorePrefixed(target)) continue
      const seen = dependents.get(target) ?? new Set<string>()
      if (!seen.has(rec.internal_uuid)) {
        seen.add(rec.internal_uuid)
        dependents.set(target, seen)
        indegree.set(rec.internal_uuid, (indegree.get(rec.internal_uuid) ?? 0) + 1)
      }
    }
  }

  const ready: DrainRecord[] = records.filter((r) => (indegree.get(r.internal_uuid) ?? 0) === 0)
  const out: DrainRecord[] = []
  const emitted = new Set<string>()

  while (ready.length > 0) {
    ready.sort(compareDrainRecords)
    const next = ready.shift()!
    out.push(next)
    emitted.add(next.internal_uuid)
    for (const dep of dependents.get(next.internal_uuid) ?? []) {
      const d = indegree.get(dep) ?? 0
      if (d <= 1) {
        indegree.set(dep, 0)
        const depRec = byUuid.get(dep)
        if (depRec && !emitted.has(dep)) ready.push(depRec)
      } else {
        indegree.set(dep, d - 1)
      }
    }
  }

  if (out.length < records.length) {
    // Cycle: deterministic break — emit the remainder in sort-key order.
    const remaining = records
      .filter((r) => !emitted.has(r.internal_uuid))
      .sort(compareDrainRecords)
    out.push(...remaining)
  }
  return out
}
