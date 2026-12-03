/** Re-exported error type so test doubles and components can import it from
 *  one place without dragging the network client into local-only modules. */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}
