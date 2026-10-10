export type CommandErrorCode = 'validation' | 'not_found' | 'conflict'

/** Error raised by command handlers. exitCode 1; CLI usage errors exit 2. */
export class CommandError extends Error {
  readonly code: CommandErrorCode
  readonly exitCode = 1

  constructor(message: string, code: CommandErrorCode = 'validation') {
    super(message)
    this.name = 'CommandError'
    this.code = code
  }
}

export function notFound(message: string): CommandError {
  return new CommandError(message, 'not_found')
}

export function conflict(message: string): CommandError {
  return new CommandError(message, 'conflict')
}
