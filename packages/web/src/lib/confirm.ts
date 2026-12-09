/** Out-of-order done confirmation (PRD §10.74): completing a follow-on whose
 *  predecessor is still open asks first. UI-only gate — core's done stays
 *  permissive (CLI, the SW reminder action and outbox replay bypass it), the
 *  same client-side-only precedent as §10.66's no-past floors.
 *
 *  Module-level handler wired by App (same pattern as lib/detail.ts) so the
 *  dialog renders above the panel stack and App's Escape unwinder can close
 *  it before popping a card. */
export interface BlockedDoneRequest {
  /** the item being completed */
  title: string
  /** its still-open predecessor */
  predecessor: string
}

type ConfirmBlockedHandler = (req: BlockedDoneRequest) => Promise<boolean>

let handler: ConfirmBlockedHandler | null = null

export function setConfirmBlockedHandler(h: ConfirmBlockedHandler | null): void {
  handler = h
}

/** Resolves true = proceed with the done op; false = dismissed. With no shell
 *  wired (bare mounts, old tests) the gate defaults to allowing — it is
 *  advisory, never a lock. */
export function confirmBlockedDone(req: BlockedDoneRequest): Promise<boolean> {
  return handler ? handler(req) : Promise.resolve(true)
}
