/**
 * Core Semantic API client — `POST /mg` over `X-API-Key` (RFC-005; the
 * `mg_api` capability lane). This is the live-read and drained-edit
 * surface: `get` for live reads of drained records, `query` for
 * reconciliation scans, `edit` for the §7.2 "drained data edits through
 * Core" lane whose 200 OK gates `refreshDrainedCache`.
 *
 * Envelope (api/semantic.py): `{ok: true, actor, timestamp, result}` or
 * `{ok: false, error: {type, message, details}}` — non-2xx or
 * `ok:false` raise `PlatformHttpError`.
 */

import { defaultFetch, joinUrl, postEnvelope, type FetchLike } from './http.js'

export interface CoreClientOptions {
  instanceUrl: string | (() => Promise<string> | string)
  getApiKey: () => Promise<string>
  fetch?: FetchLike
}

export interface CoreQueryOptions {
  target_type?: 'entity' | 'fact' | 'relation'
  type?: string | null
  filters?: Record<string, unknown> | null
  count?: number
  start_index?: number
}

export interface CoreEditOptions {
  set?: Record<string, unknown> | null
  unset?: string[] | null
}

export class CoreClient {
  private readonly opts: CoreClientOptions
  private readonly fetchImpl: FetchLike

  constructor(opts: CoreClientOptions) {
    this.opts = opts
    this.fetchImpl = opts.fetch ?? defaultFetch
  }

  private async instanceUrl(): Promise<string> {
    const value =
      typeof this.opts.instanceUrl === 'function'
        ? await this.opts.instanceUrl()
        : this.opts.instanceUrl
    if (typeof value !== 'string' || !value) {
      throw new Error('CoreClient: instance URL is not configured')
    }
    return value.replace(/\/+$/, '')
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = joinUrl(await this.instanceUrl(), '/mg')
    const apiKey = await this.opts.getApiKey()
    const envelope = await postEnvelope(this.fetchImpl, url, body, {
      'x-api-key': apiKey,
      accept: 'application/json',
    })
    return (envelope['result'] ?? null) as Record<string, unknown>
  }

  /** `POST /mg {op:"get", target}` — one entity by global uuid. */
  async get(targetGlobalUuid: string): Promise<Record<string, unknown>> {
    if (!targetGlobalUuid || typeof targetGlobalUuid !== 'string') {
      throw new Error('CoreClient.get: target is required')
    }
    return this.post({ op: 'get', target: targetGlobalUuid })
  }

  /** `POST /mg {op:"query", …}` — filtered entity scan (basic equality, §RFC-005). */
  async query(opts: CoreQueryOptions = {}): Promise<Record<string, unknown>> {
    return this.post({
      op: 'query',
      target_type: opts.target_type ?? 'entity',
      ...(opts.type !== undefined && opts.type !== null ? { type: opts.type } : {}),
      ...(opts.filters ? { filters: opts.filters } : {}),
      count: opts.count ?? 20,
      start_index: opts.start_index ?? 0,
    })
  }

  /**
   * `POST /mg {op:"edit", target, set, unset}` — the drained-record edit
   * lane (§7.2): commit to Core FIRST, refresh the local read-only cache
   * only after this returns 200 OK.
   */
  async edit(
    targetGlobalUuid: string,
    opts: CoreEditOptions = {},
  ): Promise<Record<string, unknown>> {
    if (!targetGlobalUuid || typeof targetGlobalUuid !== 'string') {
      throw new Error('CoreClient.edit: target is required')
    }
    return this.post({
      op: 'edit',
      target: targetGlobalUuid,
      ...(opts.set ? { set: opts.set } : {}),
      ...(opts.unset ? { unset: opts.unset } : {}),
    })
  }
}
