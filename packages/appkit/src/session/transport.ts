/**
 * Shared session-lane plumbing: base-URL resolution, URL joining, CSRF
 * headers. Same-origin by default (`baseUrl: ''` → relative paths — the
 * webapp lane, spec §11.4); cookies ride the injected fetch's jar.
 */

import { joinUrl, type FetchLike } from '../http.js'
import type { CsrfProvider } from './types.js'

export async function resolveBaseUrl(
  baseUrl: string | (() => Promise<string> | string) | undefined,
): Promise<string> {
  const value = typeof baseUrl === 'function' ? await baseUrl() : baseUrl
  if (value === undefined || value === null || value === '') return ''
  return joinUrl(value, '/')
}

export function sessionUrl(base: string, path: string): string {
  return base === '' ? path : joinUrl(base, path)
}

export async function sessionHeaders(getCsrfToken?: CsrfProvider): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  }
  const csrf = await getCsrfToken?.()
  if (csrf) headers['X-MG-CSRF'] = csrf
  return headers
}

export type { FetchLike }
