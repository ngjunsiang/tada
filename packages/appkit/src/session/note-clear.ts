/**
 * The cleared-notes registry + §6 edge gate (tada#11 clearing switch).
 *
 * `provisional(2026-12-31):` the registry mechanism is anchored in the
 * ratified amended-P2 sentence ("the note FIELD is app-side only" —
 * scratch/specs/notes-carrier-contract.md header); Sunday recon ratifies
 * or amends. It exists because edge removal alone cannot converge the
 * clear (the relation lane is delta-silent — a head row's `relations`
 * refresh only on a full walk) and because import-era v0 heads have no
 * edge to remove at all.
 *
 * Division of labor per surface:
 * - THE CLEARING SURFACE converges IMMEDIATELY via the registry predicate
 *   ({@link noteCleared}): a candidate whose version is ≤ the cleared
 *   entry's version is not the head.
 * - THE OTHER SURFACE converges via the §6 edge gate
 *   ({@link edgeGateDisqualifies}): a DRAINED tada-minted row (v ≥ 1)
 *   whose relations lack the `contained_by → core_<uid>` edge the server
 *   deleted is not a candidate. Optimistic internal-uuid rows (the
 *   mint→read window) and v0 rows (import-era + done-phase) are NEVER
 *   edge-disqualified — they keep resolving via metadata.
 *
 * Persistence is each surface's own store (webapp: a session-idb object
 * store; electron: `app_local/note-clears.json`); this module owns the
 * SEMANTICS (the entry shape, the predicate, the edge gate, and the
 * re-add version rule), generic over a minimal row interface so both
 * surfaces share it unchanged.
 *
 * APP-AGNOSTIC, zero deps, zero `node:` builtins.
 */

/** One registry entry, upserted at clear time: the cleared head's uid,
 *  its `note_version` (0 for import-era version-less heads), and its
 *  read-through-remap ref (`soil_` global when drained, else the pending
 *  internal uuid). Self-expiring: a re-add mints a HIGHER version, which
 *  the predicate never disqualifies, so the entry may stay. */
export interface NoteClearEntry {
  uid: string
  version: number
  headRef: string
}

/** The registry entry for `uid`, or null when none stands. */
export function findNoteClearEntry(
  entries: readonly NoteClearEntry[],
  uid: string,
): NoteClearEntry | null {
  return entries.find((e) => e.uid === uid) ?? null
}

/**
 * The registry predicate: true when a candidate at `version` under `uid`
 * is DISQUALIFIED by a cleared entry — the cleared head's version and
 * everything below it stopped being the head at clear time.
 */
export function noteCleared(
  entries: readonly NoteClearEntry[],
  uid: string,
  version: number,
): boolean {
  const entry = findNoteClearEntry(entries, uid)
  return entry !== null && version <= entry.version
}

/**
 * The re-add version rule (the deterministic-uuid corruption guard):
 * after a clear, a blind v1 re-mint would reuse the original's
 * deterministic internal uuid (`<uid>::note`) and the server would answer
 * `duplicate` forever — the re-add rides ONE PAST the cleared version.
 * Null when no clear stands (a plain first mint → version 1).
 */
export function postClearVersion(
  entries: readonly NoteClearEntry[],
  uid: string,
): number | null {
  const entry = findNoteClearEntry(entries, uid)
  return entry === null ? null : entry.version + 1
}

/** Minimal row shape the §6 edge gate reads — both surfaces' row types
 *  (web ReplicaRecord, electron CachedNoteRow) satisfy it structurally. */
export interface NoteClearRow {
  uuid: string
  relations?: Array<{ relation_type: string; target: string }>
  metadata?: Record<string, unknown> | null
}

/** The row's head-candidate `note_version` (missing/invalid = 0 —
 *  import-era and done-phase rows carry none). */
export function noteVersionOfRow(row: NoteClearRow): number {
  const version = row.metadata?.['note_version']
  return typeof version === 'number' && Number.isFinite(version) ? version : 0
}

/**
 * The §6 edge gate (tada#11 Blocker B read refinement): true when the row
 * is DISQUALIFIED as a head candidate — ALL of:
 * - its uuid is drained (`soil_` prefix — optimistic internal-uuid rows
 *   keep resolving via metadata, the mint→read window),
 * - its `note_version` ≥ 1 (tada-minted edge-bearing chain; v0 rows —
 *   import-era + done-phase — keep resolving via metadata, never
 *   edge-disqualified),
 * - its `relations` array lacks `contained_by → core_<uid>` (the edge
 *   the server deleted).
 */
export function edgeGateDisqualifies(row: NoteClearRow, uid: string): boolean {
  if (!row.uuid.startsWith('soil_')) return false
  if (noteVersionOfRow(row) < 1) return false
  const entityRef = `core_${uid}`
  const hasEdge =
    row.relations?.some((e) => e.relation_type === 'contained_by' && e.target === entityRef) ??
    false
  return !hasEdge
}
