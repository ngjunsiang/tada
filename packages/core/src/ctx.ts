/** Command execution context: the store-level timezone and the single "now" for one dispatch. */
export interface Ctx {
  /** IANA zone; day boundary = local midnight here. */
  zone: string
  /** Naive local wall-clock minute, e.g. "2026-10-10T21:30". */
  now: string
}
