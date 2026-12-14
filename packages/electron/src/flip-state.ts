/**
 * The Core-era flip state (slice 5.1c C4; client-platform spec §7.2, rulings
 * 2026-12-14): the flip tooling (`scripts/flip-tada.mjs`, operator-executed)
 * writes `<store root>/app_local/flip.json` after a verified full drain, and
 * the Electron main reads it AT BOOT:
 *
 *   absent  → exactly the pre-flip behavior (§7.2 read-only drained cache,
 *             standalone authority pre-link unchanged);
 *   present → POST-FLIP MODE: §6 demoted to cache + outbox per the §8
 *             ruling 3 — drained-record writes apply optimistically to the
 *             local copy and queue a redrain AMEND (the drain converge);
 *             the post-flip cache-refresh re-pull is authorized.
 *
 * One-way: nothing here ever removes or edits flip.json; un-flipping is a
 * manual operator action (documented, out of scope).
 */

import type { LocalStore } from '@memogarden/appkit'

/** `app_local/flip.json` — written by the flip tooling, read-only here. */
export interface FlipState {
  /** ISO instant of the operator-executed flip. */
  flipped_at: string
  /** The verified gate evidence the tooling recorded (documentation, not re-checked at boot). */
  gate: {
    pending: number
    deferred: number
    snapshot_facts: number
  }
  tool_version: string
}

export const FLIP_FILE = 'flip.json'

/** Read the flip state; null when absent (pre-flip) or malformed (a corrupt
 *  flip file is treated as ABSENT — the tooling owns the file's shape, and a
 *  hand-mangled one must never silently flip the desktop into post-flip
 *  mode; it logs and keeps the safe read-only posture). */
export async function readFlipState(localStore: LocalStore): Promise<FlipState | null> {
  let raw: unknown
  try {
    raw = await localStore.readAppLocalJson<unknown>(FLIP_FILE)
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const flippedAt = r['flipped_at']
  const gate = r['gate']
  const toolVersion = r['tool_version']
  if (
    typeof flippedAt !== 'string' ||
    flippedAt.length === 0 ||
    gate === null ||
    typeof gate !== 'object' ||
    typeof toolVersion !== 'string'
  ) {
    return null
  }
  const g = gate as Record<string, unknown>
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const pending = num(g['pending'])
  const deferred = num(g['deferred'])
  const snapshotFacts = num(g['snapshot_facts'])
  if (pending === null || deferred === null || snapshotFacts === null) return null
  return {
    flipped_at: flippedAt,
    gate: { pending, deferred, snapshot_facts: snapshotFacts },
    tool_version: toolVersion,
  }
}
