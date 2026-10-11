type DetailHandler = (uid: string) => void

let handler: DetailHandler | null = null

export function setDetailHandler(h: DetailHandler | null): void {
  handler = h
}

/** Open the read-only item detail dialog (any item, template, or history uid). */
export function openDetail(uid: string): void {
  handler?.(uid)
}
