/**
 * Enrollment client (client-platform spec §10.3 `identity=none` RFC-018
 * native flow; wire shapes from memogarden-api `api/platform_enrollments.py`
 * + `api/schemas/enrollment.py`).
 *
 * Flow: discover identity_mode from `/-/health` (clients MUST learn it,
 * never assume — §8.2) → intake `POST /auth/enrollments` (public,
 * target_class "client_app") → poll `GET /auth/enrollments/<id>` until
 * `approved` → claim `POST /auth/enrollments/<id>/claim` with the claim
 * token (shown once at intake) → the returned api key goes straight into
 * the credential adapter — NEVER into plaintext config, NEVER echoed into
 * logs or return values.
 */

import { AppkitError } from './errors.js'
import {
  defaultFetch,
  fetchJson,
  joinUrl,
  postEnvelope,
  type FetchLike,
} from './http.js'
import type { CredentialAdapter } from './credential.js'
import { probeHealth } from './connection.js'
import type {
  ClaimOutcome,
  EnrollmentIntake,
  EnrollmentManifest,
  IdentityMode,
  NativeEnrollmentRequest,
} from './types.js'

export interface EnrollmentClientOptions {
  fetch?: FetchLike
  /** Registry key the claimed api key is stored under in the credential adapter. */
  credentialKey?: string
}

export class EnrollmentClient {
  private readonly fetchImpl: FetchLike
  private readonly credentialKey: string

  constructor(opts: EnrollmentClientOptions = {}) {
    this.fetchImpl = opts.fetch ?? defaultFetch
    this.credentialKey = opts.credentialKey ?? 'memogarden:api-key'
  }

  /**
   * `GET /-/health` → `identity_mode` (§8.2): `"none"` (RFC-018 native
   * enrollment against Core) or `"accounts.memogarden.net"` (device flow).
   */
  async discoverIdentityMode(instanceUrl: string): Promise<IdentityMode> {
    const health = await probeHealth(instanceUrl, this.fetchImpl)
    return health.identity_mode
  }

  /**
   * Intake (public, RFC-018 §6 steps 1–2): `POST /auth/enrollments` with
   * `target_class: "client_app"`. Returns the manifest INCLUDING the
   * claim token — the app holds it and polls until approved; the operator
   * never handles credential material.
   */
  async startNativeEnrollment(
    instanceUrl: string,
    req: NativeEnrollmentRequest,
  ): Promise<EnrollmentIntake> {
    if (!req.appSlug || typeof req.appSlug !== 'string') {
      throw new AppkitError('appSlug is required', 'invalid_app_slug')
    }
    if (!Array.isArray(req.capabilities)) {
      throw new AppkitError('capabilities must be an array', 'invalid_enrollment_request')
    }
    const body = {
      provider_name: req.appSlug,
      display_name: req.displayName,
      device_fingerprint: req.deviceFingerprint ?? '',
      target_class: 'client_app' as const,
      wants: {
        capabilities: req.capabilities,
        scope_grants: req.scopeGrants ?? [],
      },
    }
    const manifest = await fetchJson(
      this.fetchImpl,
      joinUrl(instanceUrl, '/auth/enrollments'),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      },
    )
    return parseIntake(manifest, joinUrl(instanceUrl, '/auth/enrollments'))
  }

  /** Status poll: `GET /auth/enrollments/<id>` — never exposes token hashes or keys. */
  async pollEnrollment(instanceUrl: string, id: string): Promise<EnrollmentManifest> {
    if (!id || typeof id !== 'string') {
      throw new AppkitError('enrollment id is required', 'invalid_enrollment_id')
    }
    const manifest = await fetchJson(
      this.fetchImpl,
      joinUrl(instanceUrl, `/auth/enrollments/${encodeURIComponent(id)}`),
      { method: 'GET', headers: { accept: 'application/json' } },
    )
    if (typeof manifest !== 'object' || manifest === null || !('status' in manifest)) {
      throw new AppkitError(
        `enrollment status response is not a manifest`,
        'invalid_enrollment_response',
      )
    }
    return manifest as EnrollmentManifest
  }

  /**
   * Single-show completion (RFC-018 §6 step 5): trade the claim token for
   * the api key ONCE. The key is stored into `credentialStore`
   * immediately and is NOT part of the returned outcome — it never lands
   * in plaintext config or logs (§2.2).
   */
  async claimEnrollment(
    instanceUrl: string,
    id: string,
    claimToken: string,
    credentialStore: CredentialAdapter,
  ): Promise<ClaimOutcome> {
    if (!claimToken || typeof claimToken !== 'string') {
      throw new AppkitError('claim token is required', 'invalid_claim_token')
    }
    const result = await postEnvelope(
      this.fetchImpl,
      joinUrl(instanceUrl, `/auth/enrollments/${encodeURIComponent(id)}/claim`),
      { claim_token: claimToken },
      { accept: 'application/json' },
    )
    // The claim route returns a bare JSON object (not the {ok} envelope);
    // postEnvelope passes unknown objects through — validate by hand.
    const apiKey = (result as Record<string, unknown>)['api_key']
    const keyId = (result as Record<string, unknown>)['key_id']
    if (typeof apiKey !== 'string' || !apiKey || typeof keyId !== 'string') {
      throw new AppkitError(
        'claim response is missing api_key / key_id',
        'invalid_claim_response',
      )
    }
    await credentialStore.setSecret(this.credentialKey, apiKey)
    const capabilities = (result as Record<string, unknown>)['capabilities']
    const scopeGrants = (result as Record<string, unknown>)['scope_grants']
    const providerName = (result as Record<string, unknown>)['provider_name']
    const agentId = (result as Record<string, unknown>)['agent_id']
    const outcome: ClaimOutcome = {
      key_id: keyId,
      provider_name: typeof providerName === 'string' ? providerName : '',
      capabilities: Array.isArray(capabilities) ? (capabilities as string[]) : [],
      scope_grants: Array.isArray(scopeGrants) ? (scopeGrants as string[]) : [],
    }
    // client_app mints carry agent_id (client-platform spec §10.5).
    if (typeof agentId === 'string' && agentId) outcome.agent_id = agentId
    return outcome
  }
}

function parseIntake(body: unknown, url: string): EnrollmentIntake {
  if (typeof body !== 'object' || body === null) {
    throw new AppkitError(`enrollment intake response from ${url} is not an object`, 'invalid_enrollment_response')
  }
  const obj = body as Record<string, unknown>
  for (const field of ['id', 'status', 'claim_token', 'expires_at']) {
    if (typeof obj[field] !== 'string' || !obj[field]) {
      throw new AppkitError(
        `enrollment intake response is missing ${field} (RFC-018 §6 wire shape)`,
        'invalid_enrollment_response',
      )
    }
  }
  return obj as unknown as EnrollmentIntake
}
