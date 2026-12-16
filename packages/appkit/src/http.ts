/**
 * Shared HTTP plumbing for the platform-facing clients (drain, connection,
 * auth, core, discovery): URL joining, typed URL validation, and the
 * `PlatformHttpError` envelope parser. Native fetch only — zero
 * dependencies.
 */

import { PlatformHttpError } from './errors.js'
import type { HealthInfo, IdentityMode } from './types.js'

/** Injectable fetch so callers (and tests) can pin transport behavior. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export const defaultFetch: FetchLike = (...args) => globalThis.fetch(...args)

/** Join a base instance URL (trailing slashes tolerated) with an API path. */
export function joinUrl(base: string, path: string): string {
  if (!base || typeof base !== 'string') {
    throw new TypeError('joinUrl: base URL must be a non-empty string')
  }
  if (/\s/.test(base)) {
    throw new TypeError('joinUrl: base URL must not contain whitespace')
  }
  const trimmed = base.replace(/\/+$/, '')
  const suffix = path.startsWith('/') ? path : `/${path}`
  return `${trimmed}${suffix}`
}

/**
 * Typed URL/IP entry validation (§9.2): accepts `http(s)://host[:port]`
 * with an optional missing scheme (bare IP / host defaults to http — the
 * accepted LAN outage posture, §9.4). Returns the URL without a trailing
 * slash. Rejects non-http(s) schemes, embedded credentials, whitespace,
 * and control characters.
 */
export function normalizeInstanceUrl(input: string): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new TypeError('instance URL must be a non-empty string')
  }
  const trimmed = input.trim()
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new TypeError('instance URL must not contain control characters')
  }
  let candidate = trimmed
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new TypeError(`instance URL is not a valid URL: ${input}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(
      `instance URL scheme must be http or https, got ${parsed.protocol}`,
    )
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('instance URL must not embed credentials')
  }
  const pathname = parsed.pathname.replace(/\/+$/, '')
  const search = parsed.search || ''
  return parsed.origin + pathname + search
}

/** Best-effort extraction of the API error envelope fields for `PlatformHttpError`. */
function parseErrorEnvelope(
  body: unknown,
): { errorType?: string; errorCode?: string; details?: unknown } {
  const out: { errorType?: string; errorCode?: string; details?: unknown } = {}
  if (body === null || typeof body !== 'object') return out
  const obj = body as Record<string, unknown>
  // Semantic API envelope: {ok:false, error:{type, message, details}}
  // Generic middleware envelope: {error: {...}} or {error: "string"}
  const err = obj.error ?? obj
  if (typeof err === 'string') {
    out.errorType = err
    return out
  }
  if (err !== null && typeof err === 'object') {
    const e = err as Record<string, unknown>
    if (typeof e.type === 'string') out.errorType = e.type
    if (typeof e.error_type === 'string') out.errorType = e.error_type
    if (typeof e.code === 'string') out.errorCode = e.code
    if (typeof e.error_code === 'string') out.errorCode = e.error_code
    if (e.details !== undefined) out.details = e.details
  }
  if (out.errorType === undefined && typeof obj.error_type === 'string') {
    out.errorType = obj.error_type
  }
  if (out.errorCode === undefined && typeof obj.error_code === 'string') {
    out.errorCode = obj.error_code
  }
  if (out.details === undefined && obj.details !== undefined) {
    out.details = obj.details
  }
  return out
}

/**
 * `fetch` a JSON endpoint. Non-2xx raises `PlatformHttpError` with the
 * parsed envelope fields (error type / code / details when the API
 * provides them). Returns the parsed JSON body on 2xx.
 */
export async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  init?: RequestInit,
): Promise<unknown> {
  let res: Response
  try {
    res = await fetchImpl(url, init)
  } catch (cause) {
    throw new PlatformHttpError(
      `request to ${url} failed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      { status: 0, url },
    )
  }
  let body: unknown = null
  const text = await res.text()
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
  }
  if (!res.ok) {
    const env = parseErrorEnvelope(body)
    const detail =
      typeof body === 'object' && body !== null
        ? JSON.stringify(body)
        : String(text || res.statusText)
    throw new PlatformHttpError(
      `POST ${url} failed with HTTP ${res.status}: ${detail}`,
      { status: res.status, url, ...env },
    )
  }
  if (body === null) {
    throw new PlatformHttpError(`response from ${url} was not valid JSON`, {
      status: res.status,
      url,
    })
  }
  return body
}

/**
 * `POST` a JSON body to a Semantic-API-style endpoint and unwrap the
 * `{ok, result}` / `{ok:false, error}` envelope. Raises
 * `PlatformHttpError` on non-2xx or an `ok: false` envelope. `options.signal`
 * (optional) rides the underlying fetch — the per-page timeout lane passes
 * `AbortSignal.timeout(...)` here.
 */
export async function postEnvelope(
  fetchImpl: FetchLike,
  url: string,
  body: unknown,
  headers: Record<string, string>,
  options?: { signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  const parsed = await fetchJson(fetchImpl, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    ...(options?.signal ? { signal: options.signal } : {}),
  })
  if (typeof parsed !== 'object' || parsed === null) {
    throw new PlatformHttpError(`envelope from ${url} is not an object`, {
      status: 200,
      url,
    })
  }
  const obj = parsed as Record<string, unknown>
  if (obj.ok === false) {
    const env = parseErrorEnvelope(obj)
    throw new PlatformHttpError(
      `${url} returned ok:false (${
        obj.error && typeof obj.error === 'object'
          ? JSON.stringify(obj.error)
          : 'unknown error'
      })`,
      { status: 200, url, ...env },
    )
  }
  return obj
}

/** Validate a `GET /-/health` advertisement (§8.2). */
export function parseHealth(body: unknown, url: string): HealthInfo {
  if (typeof body !== 'object' || body === null) {
    throw new PlatformHttpError(`health response from ${url} is not an object`, {
      status: 200,
      url,
    })
  }
  const obj = body as Record<string, unknown>
  if (obj.status !== 'ok' || typeof obj.instance_id !== 'string' || !obj.instance_id) {
    throw new PlatformHttpError(
      `health response from ${url} is missing status:"ok" / instance_id (§8.2)`,
      { status: 200, url },
    )
  }
  const mode = obj.identity_mode
  if (mode !== 'none' && mode !== 'accounts.memogarden.net') {
    throw new PlatformHttpError(
      `health response from ${url} advertises unknown identity_mode: ${String(mode)}`,
      { status: 200, url },
    )
  }
  return {
    status: obj.status,
    instance_id: obj.instance_id,
    identity_mode: mode as IdentityMode,
    api_version: typeof obj.api_version === 'string' ? obj.api_version : '',
    instance_name: typeof obj.instance_name === 'string' ? obj.instance_name : '',
  }
}
