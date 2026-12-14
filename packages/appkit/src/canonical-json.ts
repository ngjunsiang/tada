/**
 * Deterministic canonical JSON + SHA-256 (§6.1 journal hashes).
 *
 * Canonical form: object keys sorted lexicographically (recursively),
 * array order preserved, `undefined` properties omitted, no whitespace.
 * The UTF-8 encoding of that string is what every payload hash in the
 * store hashes — the same primitive Slice C's migration verifier imports
 * verbatim, so it is kept dependency-free and byte-stable.
 */

import { createHash } from 'node:crypto'

/**
 * Produce the canonical JSON string of `value`.
 *
 * - Object keys are emitted in lexicographic (UTF-16 code unit) order.
 * - Arrays keep their order (element-wise canonicalized).
 * - Properties whose value is `undefined` are omitted entirely; `null`
 *   is preserved (it is a JSON value).
 * - Non-JSON values (functions, symbols, bigints) throw — payloads must
 *   be JSON round-trippable anyway.
 */
export function canonicalJson(value: unknown): string {
  return canonicalize(value)
}

function canonicalize(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError('canonicalJson: non-finite number is not JSON')
      }
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'object':
      break
    case 'undefined':
      // Only reachable via arrays (holes / explicit undefined elements).
      return 'null'
    default:
      throw new TypeError(
        `canonicalJson: value of type ${typeof value} is not JSON-serializable`,
      )
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalize(item))
    return `[${items.join(',')}]`
  }
  const plain = value as Record<string, unknown>
  const keys = Object.keys(plain).sort()
  const parts: string[] = []
  for (const key of keys) {
    const item = plain[key]
    if (item === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalize(item)}`)
  }
  return `{${parts.join(',')}}`
}

/** Lowercase hex SHA-256 of a UTF-8 string or raw bytes. */
export function sha256Hex(input: string | Uint8Array): string {
  const hash = createHash('sha256')
  if (typeof input === 'string') {
    hash.update(input, 'utf8')
  } else {
    hash.update(Buffer.from(input.buffer, input.byteOffset, input.byteLength))
  }
  return hash.digest('hex')
}
