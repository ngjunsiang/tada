import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DrainTrigger } from '../src/trigger.js'

/**
 * Deterministic harness: the fetch never resolves until `complete()` is
 * called (lets tests hold a drain in-flight), timers are captured for
 * manual ticking, and a fake clock drives the throttle window.
 */
function harness(opts: {
  key?: string
  minIntervalMs?: number
  appId?: string
  status?: number
  failFetch?: boolean
} = {}) {
  const logs: string[] = []
  const timers: { fn: () => void; ms: number }[] = []
  const calls: { url: string; apiKey: string | undefined; appId: string | undefined }[] = []
  let now = 1_000_000
  let status = opts.status ?? 202
  let failFetch = opts.failFetch ?? false
  let release: (() => void) | undefined
  let inFlightCount = 0

  const t = new DrainTrigger(
    "http://mg.test",
    "key" in opts ? opts.key : "sk-test",
    opts.minIntervalMs ?? 30_000,
    opts.appId,
    (line) => logs.push(line),
    {
      fetchImpl: async (url, init) => {
        calls.push({
          url: String(url),
          apiKey: (init?.headers as Record<string, string>)?.["X-API-Key"],
          appId: (init?.headers as Record<string, string>)?.["X-External-App-Id"],
        })
        if (failFetch) throw new Error("mg unreachable")
        inFlightCount++
        await new Promise<void>((r) => {
          release = () => {
            inFlightCount--
            r()
          }
        })
        return new Response(null, { status })
      },
      setTimeoutImpl: (fn, ms) => {
        timers.push({ fn, ms })
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
      now: () => now,
    },
  )

  return {
    t,
    logs,
    timers,
    calls,
    set status(v: number) {
      status = v
    },
    get inFlightCount() {
      return inFlightCount
    },
    tick(ms: number) {
      now += ms
      while (timers.length) timers.shift()!.fn()
    },
    complete() {
      release?.()
      release = undefined
    },
  }
}

const RUN_URL = "http://mg.test/api/v1/providers/tada/run"

test("disabled without a credential: no fetches, one log line", () => {
  const h = harness({ key: undefined })
  h.t.schedule()
  h.t.schedule()
  assert.equal(h.calls.length, 0)
  assert.ok(h.logs.some((l) => l.includes("disabled")))
})

test("first schedule fires immediately with the credential", () => {
  const h = harness()
  h.t.schedule()
  assert.equal(h.inFlightCount, 1)
  assert.equal(h.calls[0].url, RUN_URL)
  assert.equal(h.calls[0].apiKey, "sk-test")
  assert.equal(h.calls[0].appId, "tada") // X-External-App-Id default
  h.complete()
})

test("appId override rides every fired request (issue #1)", async () => {
  const h = harness({ appId: "tada/rollover-sweep" })
  h.t.schedule()
  h.complete()
  await new Promise((r) => setTimeout(r, 0))
  h.t.schedule() // inside the throttle window -> timer
  h.tick(30_000)
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[0].appId, "tada/rollover-sweep")
  assert.equal(h.calls[1].appId, "tada/rollover-sweep")
  h.complete()
})

test("bursts coalesce: one drain + one trailing fire", async () => {
  const h = harness()
  h.t.schedule() // fires; in-flight
  for (let i = 0; i < 5; i++) h.t.schedule() // during the drain: trailing only
  assert.equal(h.calls.length, 1)
  h.complete() // drain finishes
  await new Promise((r) => setTimeout(r, 0)) // let the trailing fire start
  assert.equal(h.calls.length, 2)
  assert.equal(h.inFlightCount, 1)
  h.complete()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(h.calls.length, 2) // no further fires
})

test("min-interval throttles a re-fire after a completed drain", async () => {
  const h = harness()
  h.t.schedule()
  h.complete() // drained at t
  await new Promise((r) => setTimeout(r, 0)) // let fire()'s finally settle
  const before = h.calls.length
  h.t.schedule() // immediately after: throttled into a timer
  assert.equal(h.calls.length, before)
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 30_000)
  h.tick(30_000)
  assert.equal(h.calls.length, before + 1)
  h.complete()
})

test("403 is logged once and retried on later triggers", async () => {
  const h = harness({ status: 403 })
  h.t.schedule()
  h.complete()
  await new Promise((r) => setTimeout(r, 0))
  const warns = h.logs.filter((l) => l.includes("credential rejected"))
  assert.equal(warns.length, 1)
  h.t.schedule() // inside the throttle window -> timer
  assert.equal(h.timers.length, 1)
  h.tick(30_000) // window elapses
  assert.equal(h.calls.length, 2) // retried
  h.complete()
  await new Promise((r) => setTimeout(r, 0))
  const warnsAfter = h.logs.filter((l) => l.includes("credential rejected"))
  assert.equal(warnsAfter.length, 1) // still logged once
})

test("network failure is logged, never thrown, heartbeat covers it", async () => {
  const h = harness({ failFetch: true })
  h.t.schedule()
  // schedule() is sync fire-and-forget; give the rejection a tick
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(h.logs.some((l) => l.includes("heartbeat will cover it")))
})
