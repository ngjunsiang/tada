/**
 * Phase-2 drain trigger (RFC-013 ingestion register D-2, tada side).
 *
 * After a mutating command commits, poke memogarden's `tada` provider
 * for a near-instant drain instead of waiting for the hourly heartbeat.
 * Best-effort by contract: failures are logged, never surfaced to the
 * command — the heartbeat remains the correctness guarantee; the trigger
 * only buys latency.
 *
 * Coalescing: bursts collapse to one in-flight request plus one trailing
 * fire (mutations that arrived during a drain still drain right after
 * it), and a recently-drained trigger throttles re-fires to
 * `minIntervalMs`. Disabled unless a credential is configured
 * (MEMOGARDEN_TRIGGER_KEY) — minting is operator-gated JWT with the
 * `provider_run` capability (RFC-013 E3 restricted key class).
 *
 * Each fire self-identifies via `X-External-App-Id` (default "tada",
 * MEMOGARDEN_APP_ID override) so memogarden's provider-run history
 * records tada's pushes as external-app, not manual.
 */

const DEFAULT_TIMEOUT_MS = 10_000

export interface DrainTriggerDeps {
  fetchImpl?: typeof fetch
  setTimeoutImpl?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  now?: () => number
}

export class DrainTrigger {
  private inFlight = false
  private trailingPending = false
  private lastFire = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private warned403 = false

  constructor(
    private readonly url: string,
    private readonly key: string | undefined,
    private readonly minIntervalMs: number,
    private readonly appId: string = "tada",
    private readonly log: (line: string) => void,
    private readonly deps: DrainTriggerDeps = {},
  ) {
    if (!this.key) {
      this.log(
        "drain-trigger: disabled (no MEMOGARDEN_TRIGGER_KEY) — hourly heartbeat only",
      )
    }
  }

  get enabled(): boolean {
    return Boolean(this.key)
  }

  /** Called after a mutating command committed. Never throws, never blocks. */
  schedule(): void {
    if (!this.enabled) return
    if (this.inFlight) {
      // The trailing fire after this drain covers the new mutation.
      this.trailingPending = true
      return
    }
    const elapsed = (this.deps.now?.() ?? Date.now()) - this.lastFire
    if (elapsed >= this.minIntervalMs) {
      void this.fire()
      return
    }
    if (this.timer) return
    const wait = this.minIntervalMs - elapsed
    const set = this.deps.setTimeoutImpl ?? setTimeout
    this.timer = set(() => {
      this.timer = undefined
      void this.fire()
    }, wait)
  }

  private async fire(): Promise<void> {
    if (this.inFlight) {
      this.trailingPending = true
      return
    }
    this.inFlight = true
    this.lastFire = this.deps.now?.() ?? Date.now()
    try {
      const res = await (this.deps.fetchImpl ?? fetch)(
        `${this.url}/api/v1/providers/tada/run`,
        {
          method: "POST",
          headers: {
            "X-API-Key": this.key ?? "",
            "X-External-App-Id": this.appId,
          },
          signal: AbortSignal.timeout(10_000),
        },
      )
      if (res.status === 403 && !this.warned403) {
        // Log once per process — the operator may be rotating the
        // credential; every trigger still retries.
        this.warned403 = true
        this.log(
          "drain-trigger: 403 — credential rejected; check MEMOGARDEN_TRIGGER_KEY (needs the provider_run capability)",
        )
        return
      }
      this.log(`drain-trigger: ${res.status}`)
    } catch (e) {
      this.log(
        `drain-trigger: failed (${(e as Error).message}) — the hourly heartbeat will cover it`,
      )
    } finally {
      this.inFlight = false
      if (this.trailingPending) {
        this.trailingPending = false
        void this.fire()
      }
    }
  }
}
