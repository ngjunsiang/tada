type ToastHandler = (message: string) => void

let handler: ToastHandler | null = null

export function setToastHandler(h: ToastHandler | null): void {
  handler = h
}

/** Global error surface: mutations report here, App renders the toast. */
export function reportError(e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e)
  handler?.(msg)
}

/** Success/notice toast through the same surface. */
export function reportInfo(msg: string): void {
  handler?.(msg)
}
