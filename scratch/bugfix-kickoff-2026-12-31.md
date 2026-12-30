# tada bugfix session kickoff — 2026-12-31

Authored by the 12-31 recon session (sess_6cc514a0, forensics trail = tada#10).
Purpose: fix the open tada bugs in priority order. This file is the
self-contained spec; the issue bodies carry the repro detail.

## Inventory — 10 bugs filed, 4 open

| # | title | fixable now? |
|---|-------|--------------|
| #10 | done inside the composer's unflushed window → retire drains before create → terminal-rejected unmapped → task stuck live, re-done throws `effect_already_settled` | **YES — core of this session** (both halves) |
| #9 | two named test flakes under full-suite load | **YES — small** |
| #8 | desktop (Electron) notes non-durable — mirror the #7 lane | **YES — medium**; prerequisite: appkit clearing-path switch (P2 ratified 12-30, `scratch/specs/notes-carrier-contract.md`) |
| #3 | mobile PWA perf + intermittent no-id/not_found on edits | **PARTIAL** — perf half = diagnose/profile + proposal only; the not_found half likely shares #10's stream family |

Closed: #1, #2 (closed 12-30), #4, #5, #6, #7. Note: #3's suspect map still
lists #2 as open — stale since 12-30.

## Scope + fix designs

1. **#10 — both halves**
   - *tada*: `translateMutation`'s done/cancel path prepends the entity
     effect for minted-never-drained uids → wire batch `[create, pair,
     retire]`, same-batch topo resolves the retire. Sites:
     `packages/web/src/lib/session-lane.ts` (`addressOf` :283, done branch
     ~:383, `enqueueEffects` :595).
   - *api (memogarden-api, api-only change)*: drain.py entity lane — an
     unmapped own-target amend/retire DEFERS instead of terminal-rejecting;
     the memogarden#35 defer-accounting ledger (drain.py ~:286-360)
     already converts never-resolving defers to
     terminal rejects past threshold. Integrate: the new defer's reason
     must key into that ledger (current prefix
     `_DEFER_REASON_PREFIX = "relation target not yet drained: "` — extend
     or generalize the keying; payload-hash fold semantics preserved).
   - *instrument, don't guess*: the create drained 28s late although
     `runWebappLaneMutation` (`sync-engine.ts` :291) translates+enqueues
     EVERY op incl. create — why was it absent from the journal until
     ~12:15:2x? Device-journal-only answer today; add client surfacing for
     enqueue-side failures (suspected family: #3's "no-id/not_found").
   - *verify*: extend the scratch-instance drain E2E (commit `ac08d0f`,
     `scratch/e2e/`) with the capture→done-in-one-window repro: expect
     convergent conversion (Event + retired Task), no dead letter, and the
     re-done of an already-settled pair stays a loud caller error for a
     GENUINE duplicate (guard semantics preserved).
2. **#9** — `drain.test.ts:675` periodic-trigger timer tick after
   `stopPeriodic` (fake timers or settle wait); `electron-bridge.test.ts`
   platform-panel text before paint (render settle). Both must survive the
   full `npm test` chain repeatedly.
3. **#8 (stretch)** — appkit clearing-path switch FIRST (owed per P2
   amendment: relation-removal clearing, fields app-side only, no empty
   successors), then `packages/electron/src/mapping.ts itemToTaskPayload`
   notes field + live-note head read (webapp's decider is the reference;
   `fact-feeder.ts translateSnapshotEntry` already mints pairs). Server
   surface already live (api `38759f5`).
4. **#3 (diagnostic only)** — profile main-thread contention from the
   named commit set (470a7fd, b569cc3, 8b19de2, 20cb496, 5bbfd4b,
   62512b7); deliver a profile + proposal, not a fix, unless the #10 work
   already closes the not_found half.

## Environment pins (semantics + constraints; house style governs mechanics)

- **tada**: `~/ngjunsiang/tada`, npm workspaces, `npm test` chains all
  packages. Deploy = MANUAL (`npm run package:app` → install into
  `~/.local/share/memogarden/apps/tada`) — never auto-deploy; UI changes
  wait for operator lookover.
- **api**: `~/memogarden/memogarden-api` main @ `3a48508` = deployed state,
  clean tree. Branch `feat/<slug>` + mirror-layout worktree per the
  memogarden skill (`~/memogarden/AGENTS.md` → docs/agents.md). Deploy =
  pull main checkouts + `systemctl --user restart memogarden` + `/health`
  200 — **RESTART IS OPERATOR-AUTHORIZED TERRITORY: ask first**.
  ⚠️ Concurrent lane: api#117 provider-retire worktree ACTIVE
  (`~/memogarden/memogarden-api-wt-provider-retire`, awt-claimed) — run
  `awt list` before starting, don't touch that worktree, rebase-check
  drain.py overlap (unlikely) before merge.
- **Working agreements**: commit AND push automatic (explicit paths only —
  never `add -A`); merge gating: api behavior change merges only after
  tests + a live check; tada UI merge+deploy automatic, operator lookover
  gates acceptance. awt: register worktree(s) immediately, heartbeat long
  work. Subagent delegation, if any: hooks are ABSENT in ZCode subagents —
  embed shell discipline (kill in own invocation, absolute-path rm,
  PIPESTATUS checks) in any subagent spec.
- **Estimates**: agent-time norms (`~/sysinfo/sharing/agent-time-norms.md`).

## Entry paths

- tada#10 full forensics: https://github.com/ngjunsiang/tada/issues/10
- memory file: `memogarden-tada10-conversion-halfapply` (project
  memogarden-f40cb8d6f24299e1)
- drain verdicts: `memogarden-api/api/handlers/drain.py` (ref-keyed
  entity resolution ~:1885+, defer ledger ~:286-360)
- outbox guard: `packages/appkit/src/session/outbox.ts:630`
- mutation lane: `packages/web/src/lib/sync-engine.ts:291`
