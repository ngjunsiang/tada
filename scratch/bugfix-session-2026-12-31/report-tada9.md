# Report — tada#9: the two named test flakes

Spec: `scratch/bugfix-session-2026-12-31/spec-tada9-flakes.md` (worktree copy;
main-checkout original at `~/ngjunsiang/tada/scratch/bugfix-session-2026-12-31/`).
Worktree `/home/kureshii/ngjunsiang/tada-wt-bugfix-core`, branch
`fix/tada9-test-flakes` (off merged main `0fa6fb6`, includes the #10 tada-half
commits). Test files only; no src changes; no push (parent); main checkout
read-only throughout.

## Flake 1 — appkit `drain.test.ts` 'periodic trigger drains on interval;
registration overlap-guarded; stopPeriodic stops' (~:675)

**Root cause.** Real-timer race at the stop boundary. `stopPeriodic()` clears
the interval, but a periodic run already IN FLIGHT at that moment completes
afterwards: its `POST /mg/drain` (server handler increments
`state.drainPostCount` on arrival) and its `onDrainComplete` callback (fired
synchronously at the end of `_drainNow`, src/drain.ts:506, before the run's
promise resolves) both land AFTER the test took its quiescence snapshot
(`postsAtStop` / `completionsAtStop`). The subsequent 'no drains after
stopPeriodic' assertions (`completions === completionsAtStop`,
`drainPostCount === postsAtStop`) then see the in-flight run's own effects and
fail — flaky under load, since whether a tick's run is mid-flight at the stop
depends on scheduler jitter around the 40ms interval / 160ms window.

**Fix** (test file only; settle wait, real timers — node:test, not fake
timers). Added a `waitForDrainSettle` helper to `drain.test.ts` and awaited it
after `stopPeriodic()` (+ idempotent second call) and after the
'periodic run(s) fired' assertion, BEFORE the snapshot. The helper polls until
(a) `client.busy` is false — the client's existing public getter reports no
run in flight; `inFlight` is set/cleared synchronously around each run and
with the timer stopped no new run can start, so `busy === false` is an exact
"all started runs fully settled" signal — AND (b) both counters
(`h.state.drainPostCount`, `completions`) have held steady for ~2 interval
periods (80ms at the test's 40ms), the spec's suggested stability window as
belt-and-braces. Throws after a 5s deadline so a hung settle fails loudly
instead of leaking into the quiescence assertions. The in-flight run's POST +
completion are now included in the baseline snapshot; **assertion strength
unchanged** — the fresh `p-3` putEntity + 140ms wait still must show zero
additional drains and completions.

## Flake 2 — web `electron-bridge.test.ts` PlatformPanel 'renders runtime
info, the connection URL, and the drain counters'

**Root cause.** Text asserted before paint. `findByTestId('platform-panel')`
resolves on the first commit — the panel shell renders synchronously with
`status === null` — while the status-backed content (keyring row 'kwallet',
URL input value, pending/drained counters, agent chip) fills only after the
async `appkit.getStatus` round-trip resolves and React re-renders. The
immediate assertions therefore raced the settled render: `'kwallet'` missing
from `textContent`, the URL input still `''`, counters still `'—'`, or
`getByTestId('platform-agent-id')` throwing (row gated on `status?.enrolled`)
— flaky with scheduler/act interleaving under load. (Only the sync bridge
platform info — 'Electron 41.10.7', 'app://tada' — was guaranteed painted.)

**Fix** (test file only). After `findByTestId('platform-panel')`, the seven
status assertions moved inside a single
`await vi.waitFor(() => { ... })` — the pattern the file's sibling
PlatformPanel tests already use (drain-now, enrollment, mismatch, toggle
tests). The waitFor callback re-queries the panel via
`screen.getByTestId` each retry rather than reusing the first-commit node
reference. **Assertion strength unchanged**: every original matcher and exact
value kept ('Electron 41.10.7', 'app://tada', 'kwallet',
`value === 'https://mg.example'`, counters `'4'` / `'12'`, agent `'agent-1'`).
The close-button gesture assertion is untouched.

## Gates (all from the worktree root, owning package test scripts)

| Gate | Command | Result |
| --- | --- | --- |
| appkit fixed-test suite, 20 consecutive runs | `npm run test -w @memogarden/appkit` ×20 | **20/20 green**, 0 failures; periodic test `✔` in every run (390–406ms, settle wait engaging deterministically) |
| web fixed-test suite, 20 consecutive runs | `npm run test -w @tada/web` ×20 | **20/20 green**, 0 failures; 48/48 files per run, fixed test `✔` in every run |
| full `npm test` chain ×3 | `npm test` ×3 | **3/3 green** (38–40s per chain); chain 3: 6/6 suites, web 606/606 tests, zero FAIL lines |

Run logs: `/tmp/tada9-gate-logs/` (appkit-run-1..20, web-run-1..20,
full-chain-1..3; outside the repo, not committed).

## Deviations

- **None.** Both fixes are confined to the two named test files. No src
  change and no client hook was needed: Fix 1 uses the client's existing
  public `busy` getter (an exact in-flight signal, so the spec's "tiny client
  hook" escape hatch never triggered), Fix 2 uses the file's existing
  `vi.waitFor` harness pattern.
- Environment note (not a deviation of substance): the committed spec names
  branch `feat/done-window-prepend` for the worktree; the task pinned the
  prepared branch `fix/tada9-test-flakes` (base `0fa6fb6` = merged main incl.
  the #10 tada-half commits), which is what was used.
- `awt` claim: the worktree was already registered by the parent session
  ("tada bugfix session"); heartbeat refreshed it at session start. No
  deregister/unlock — parent owns the session lifecycle.
