/**
 * Drain payload collision guards (§7.3 + api/handlers/drain.py) — the pure
 * guard logic shared by the app-key DrainClient and the session-lane outbox
 * (§5.2). Extracted from drain.ts so browser-lane modules (src/session/)
 * can reuse the exact guards without pulling drain.ts's node:crypto import
 * into a browser bundle. drain.ts re-exports these names; its public API is
 * unchanged.
 */

import { DrainCollisionError } from './errors.js'

/**
 * Collision guard (§7.3 + api/handlers/drain.py:132-143): the app may not
 * collide with the drain-owned `drain` provenance key or the
 * `refs.<app_id>` mapping key.
 */
export function assertNoPayloadCollision(
  internalUuid: string,
  payload: Record<string, unknown>,
  appId: string,
): void {
  if ('drain' in payload) {
    throw new DrainCollisionError(internalUuid, 'drain')
  }
  const refs = payload['refs']
  if (refs !== null && typeof refs === 'object' && !Array.isArray(refs)) {
    if (appId in (refs as Record<string, unknown>)) {
      throw new DrainCollisionError(internalUuid, `refs.${appId}`)
    }
  }
}

/**
 * Fact-lane collision guard (slice 5.1b, decision 15): a fact's drain-owned
 * namespaces live under `payload.metadata` — `metadata.drain` and
 * `metadata.refs.<app_id>` are rejected client-side (bug-guard; the server
 * rejects them too). Non-object metadata carries no collision surface.
 */
export function assertNoFactPayloadCollision(
  internalUuid: string,
  payload: Record<string, unknown>,
  appId: string,
): void {
  const metadata = payload['metadata']
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return
  const md = metadata as Record<string, unknown>
  if ('drain' in md) {
    throw new DrainCollisionError(internalUuid, 'metadata.drain')
  }
  const refs = md['refs']
  if (refs !== null && typeof refs === 'object' && !Array.isArray(refs)) {
    if (appId in (refs as Record<string, unknown>)) {
      throw new DrainCollisionError(internalUuid, `metadata.refs.${appId}`)
    }
  }
}
