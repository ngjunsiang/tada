/**
 * Discovery adapter (client-platform spec §9.2).
 *
 * Typed URL/IP entry is the primary (and webapp/Android-only) lane: the
 * user types `http://<box-ip>:7400/` once and §8 stores it. mDNS browsing
 * (`_memogarden._tcp.local.`, Electron-only per §9.2) rides an optional
 * injectable `MdnsBrowser` hook — the SDK itself spawns NO daemons,
 * background processes, or listeners (§5.1 service minimalism); with no
 * hook wired, discovery degrades cleanly to typed candidates.
 */

import { AppkitError } from './errors.js'
import {
  defaultFetch,
  joinUrl,
  normalizeInstanceUrl,
  parseHealth,
  type FetchLike,
} from './http.js'
import type { HealthInfo } from './types.js'

export { normalizeInstanceUrl }

export interface DiscoveredInstance {
  url: string
  instance_id?: string
  identity_mode?: string
  api_version?: string
  instance_name?: string
  source: 'typed' | 'mdns'
}

/** One raw mDNS hit before probing (TXT fields per §9.2). */
export interface MdnsHit {
  url: string
  instance?: string
  identity?: string
  version?: string
}

/**
 * Injectable mDNS browse hook (Electron wires e.g. bonjour-service).
 * `browse()` MUST be an on-demand async iterable — the implementation
 * behind it owns any sockets and tears them down when the consumer stops
 * iterating. The SDK never starts one on its own.
 */
export interface MdnsBrowser {
  browse(serviceType?: string): AsyncIterable<MdnsHit>
}

export interface DiscoveryAdapterOptions {
  fetch?: FetchLike
  mdnsBrowser?: MdnsBrowser
}

export interface DiscoverOptions {
  typedUrl?: string
  mdnsTimeoutMs?: number
  mdnsMaxHits?: number
}

export class DiscoveryAdapter {
  private readonly fetchImpl: FetchLike
  private readonly mdnsBrowser?: MdnsBrowser

  constructor(opts: DiscoveryAdapterOptions = {}) {
    this.fetchImpl = opts.fetch ?? defaultFetch
    this.mdnsBrowser = opts.mdnsBrowser
  }

  /**
   * Typed URL/IP validation: normalizes the candidate (bare IP/host
   * defaults to http — the accepted LAN outage posture, §9.4) and throws
   * a `TypeError` on anything that is not a usable http(s) URL.
   */
  normalizeCandidate(input: string): string {
    return normalizeInstanceUrl(input)
  }

  /** Probe one candidate's `GET /-/health` (§8.2) → a discovered instance. */
  async probeCandidate(url: string): Promise<DiscoveredInstance> {
    const normalized = normalizeInstanceUrl(url)
    const healthUrl = joinUrl(normalized, '/-/health')
    let health: HealthInfo
    try {
      const res = await this.fetchImpl(healthUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (!res.ok) {
        throw new AppkitError(
          `health probe at ${healthUrl} returned HTTP ${res.status}`,
          'platform_http_error',
        )
      }
      health = parseHealth(await res.json(), healthUrl)
    } catch (cause) {
      if (cause instanceof AppkitError) throw cause
      throw new AppkitError(
        `health probe at ${healthUrl} failed: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        'platform_http_error',
      )
    }
    return {
      url: normalized,
      instance_id: health.instance_id,
      identity_mode: health.identity_mode,
      api_version: health.api_version,
      instance_name: health.instance_name,
      source: 'typed',
    }
  }

  /**
   * Discover candidate instances: typed URL first, then the mDNS hook
   * (each hit probed; failures skipped — discovery is best-effort). With
   * no mDNS hook this degrades cleanly to typed-only: zero background
   * daemons, §9.2.
   */
  async discover(opts: DiscoverOptions = {}): Promise<DiscoveredInstance[]> {
    const out: DiscoveredInstance[] = []
    const seen = new Set<string>()

    if (opts.typedUrl) {
      const typed = await this.probeCandidate(opts.typedUrl)
      seen.add(typed.url)
      out.push(typed)
    }

    if (this.mdnsBrowser) {
      const deadline = Date.now() + (opts.mdnsTimeoutMs ?? 3000)
      const maxHits = opts.mdnsMaxHits ?? 8
      try {
        for await (const hit of this.mdnsBrowser.browse('_memogarden._tcp.local.')) {
          if (Date.now() > deadline || out.length >= maxHits + 1) break
          let url: string
          try {
            url = normalizeInstanceUrl(hit.url)
          } catch {
            continue // malformed advertisement — skip
          }
          if (seen.has(url)) continue
          seen.add(url)
          try {
            const found = await this.probeCandidate(url)
            found.source = 'mdns'
            if (hit.identity && !found.identity_mode) found.identity_mode = hit.identity
            out.push(found)
          } catch {
            // Advertised but not answering — skip, discovery never fails hard.
          }
        }
      } catch {
        // mDNS lane degraded (no responder, sockets unavailable) — typed result stands.
      }
    }
    return out
  }
}
