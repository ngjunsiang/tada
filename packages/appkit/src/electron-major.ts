/**
 * `electron_major` launch gate (client-platform spec §4.1 normative, §12).
 *
 * The app manifest declares `electron_major: ">=41 <43"`-style
 * compatible-major ranges; the platform SDK validates it against the
 * running Electron major at launch. On mismatch the shell MUST refuse to
 * start and direct the user to the package manager (§4.1, §12.1) —
 * `validateElectronMajor` throws with the `electron_major_mismatch` code.
 */

import { AppkitError } from './errors.js'

/**
 * Parse the major from an Electron version string (`41.10.7`, `v42.1.0`
 * → 41 / 42). Returns null for unparseable input.
 */
export function parseElectronMajor(version: string): number | null {
  if (typeof version !== 'string') return null
  const match = /^v?(\d+)(?:\.|$)/.exec(version.trim())
  if (!match) return null
  const major = Number.parseInt(match[1], 10)
  return Number.isFinite(major) ? major : null
}

/**
 * Evaluate a comparator-major range against a major. The range is a
 * whitespace-separated AND of clauses (`>=41 <43`, `>=41`, `=42`, `42`).
 * An invalid range expression throws — a typo'd manifest must fail
 * closed at launch, not silently pass.
 */
export function satisfiesMajorRange(major: number | null, range: string): boolean {
  if (typeof range !== 'string' || !range.trim()) {
    throw new AppkitError(
      `electron_major range is empty — the manifest must declare one (§4.1)`,
      'invalid_electron_major_range',
    )
  }
  for (const clause of range.trim().split(/\s+/)) {
    const match = /^(>=|<=|>|<|=)?(\d+)$/.exec(clause)
    if (!match) {
      throw new AppkitError(
        `invalid electron_major clause ${JSON.stringify(clause)} — ` +
          `expected >=N, <=N, >N, <N, =N, or bare N (§4.1)`,
        'invalid_electron_major_range',
      )
    }
    const op = match[1] ?? '='
    const bound = Number.parseInt(match[2], 10)
    if (major === null) return false
    switch (op) {
      case '>=':
        if (!(major >= bound)) return false
        break
      case '<=':
        if (!(major <= bound)) return false
        break
      case '>':
        if (!(major > bound)) return false
        break
      case '<':
        if (!(major < bound)) return false
        break
      case '=':
        if (major !== bound) return false
        break
    }
  }
  return true
}

/**
 * §4.1 normative launch gate: validate the running Electron version
 * against the manifest range. Mismatch throws
 * `AppkitError('electron_major_mismatch')` — the shell catches it,
 * refuses to start, and directs the user to the package manager.
 */
export function validateElectronMajor(runningVersion: string, range: string): void {
  const major = parseElectronMajor(runningVersion)
  if (major === null) {
    throw new AppkitError(
      `cannot parse the running Electron version ${JSON.stringify(runningVersion)} — refusing to start (§4.1)`,
      'electron_major_mismatch',
    )
  }
  if (!satisfiesMajorRange(major, range)) {
    throw new AppkitError(
      `Electron major ${major} does not satisfy the manifest range ` +
        `${JSON.stringify(range)} — install a compatible Electron via your ` +
        `package manager and relaunch (§4.1, §12.1)`,
      'electron_major_mismatch',
    )
  }
}
