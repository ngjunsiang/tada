export interface PickRequest {
  /** predecessor = the picked item becomes what the fixed item follows on
   *  from; followon = the picked item becomes a follow-on of the fixed item.
   *  Both land as `followon {ref: successor, after: predecessor}`. */
  direction: 'predecessor' | 'followon'
  /** The card that initiated the pick — the already-known end of the link. */
  fixedUid: string
  fixedTitle: string
}

type PickHandler = (req: PickRequest) => void

let handler: PickHandler | null = null

export function setPickHandler(h: PickHandler | null): void {
  handler = h
}

/** Enter timeline pick mode (§10.35): the card closes and the timeline's
 *  title-clicks pick the other end of the link until cancel/Escape/success. */
export function openPick(req: PickRequest): void {
  handler?.(req)
}
