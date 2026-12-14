# tada

A single-user, local-first todo app and journaling calendar. Every item — task
or event — is a calendar-event record; resolved work (done or deliberately
dropped) lands in immutable daily snapshots; not-yet-done work floats along
with you day by day. See [PRD.md](PRD.md) for the full product spec.

**Status: v0.2 — core domain + CLI + serve + web/PWA.** Daily-driven since
2026-10-11 (TickTick import complete, zero drift; the user runs it as an
installed PWA on phone and desktop with web-push reminders). Change history
lives in annotated CalVer tags (`git tag -n`) and the per-tag changelog in
`.notes/CHANGELOG.md` (local-only); PRD §10 is the decision ledger.

## Layout

```
packages/
  core/       @tada/core — pure domain logic: zod schemas, command dispatcher,
              rollover, recurrence (RRULE), search, review, chains. No I/O.
  adapters/   @tada/adapters — FileStore (JSON on disk), the tada CLI, and
              `tada serve` (HTTP bridge + web host).
  web/        @tada/web — Vite + React UI: the vertical timeline, review,
              item detail card, search; design tokens + ui/ primitives
              (PRD §7).
scripts/      sync-ticktick.mjs (manual TickTick sync), backfill-notify.mjs,
              mock-access-edge.mjs (service-worker regression rig).
reference/    TickTick export (private, gitignored) for the migration.
```

All mutations flow through one command dispatcher in core (PRD §9.2): the CLI
parses argv into a `Command`, the web UI POSTs `{op, args}` to `tada serve` —
both render the same `CommandResult`.

## Setup

```sh
npm install
npm run build          # all three workspaces
npm test               # node:test via tsx (core, adapters) + vitest (web)
```

The CLI reads/writes `~/.local/share/tada/` by default; set `TADA_HOME` to
point it anywhere else (tests and experiments use this). Data is plain JSON —
`items/<uid>.json`, `series/<uid>.json`, `snapshots/<date>.json` — written
atomically, never deleted.

Run it via `npm run tada -- <command>`, or put it on PATH once (wrapper
survives rebuilds; no sudo — `npm link` would need it since the global npm
prefix `/usr/lib` is root-owned on this machine):

```sh
install -m 755 /dev/null ~/.local/bin/tada && cat > ~/.local/bin/tada <<'EOF'
#!/bin/sh
exec node /home/kureshii/ngjunsiang/tada/packages/adapters/dist/bin/tada.js "$@"
EOF
```

## A tour

```sh
tada add "Buy milk" --tag errand              # floating: lands in the frame
tada add "Standup" --kind event --start "tomorrow 09:30"
tada add "Water plants" --rrule "FREQ=DAILY;INTERVAL=2" --start "2026-10-09 09:00"
tada add "Book mover" --after <uid>           # follow-on of another item

tada list                                     # frame + today
tada list --floating | --day YYYY-MM-DD | --all [--tag …] [--json]
tada schedule <uid> 2026-10-12 09:00          # out of the frame, onto the day
tada done <uid>                               # task → snapshot entry
tada done <series-uid>@2026-10-11T09:00       # materializes the occurrence
tada cancel <uid>                             # task/event → snapshot entry with the don't-do decision (§10.57); a series template → series ends
tada defer <uid> 2026-11-01                   # hidden until that date
tada focus <uid>                              # pin to top of the frame
tada notify <uid> --on                        # web-push reminder at start
tada tag <uid> add|remove <tag>
tada followon <uid> --after <pred> | --detach # chain-of-events link
tada review [date] [--json]                   # what happened / didn't / floated

tada search "garden north"                    # title+notes+tags, live & history
```

Item refs accept unique uid prefixes (≥4 chars). Series occurrences are
addressed as `<uid>@<YYYY-MM-DDTHH:MM>`. Same-millisecond batches (imports)
can share long prefixes — when a ref is ambiguous, use the full uid.

Every item also has a stable web URL: `/i/<uid>` on the serve origin opens
the web app with that item's detail card (PRD §7.8). The full uuid is the
stable form for shared links; the detail card's **copy link** button
produces it.

## The web UI

```sh
npm run build            # builds core, adapters, and the web bundle
tada serve               # http://127.0.0.1:7427  (--port to change)
```

`tada serve` hosts the built bundle and `POST /cmd {op, args}` on
127.0.0.1 — a dumb bridge over the dispatcher (PRD §9.3). While it runs it is
the single writer: the CLI detects a live server on the same store and proxies
commands through it; with no server (or a different `TADA_HOME`) the CLI
writes directly. Reads are cached in the server process and invalidated on
each write. For live-reload development: `tada serve` + `npm run web:dev`
(Vite proxies `/cmd` to 7427).

The product view is the **vertical timeline** (PRD §7.1): one scroller where
position is time — done days receding above the now divider, the **afloat
frame** pinned at center, future days below with a per-day + add form in each
sticky header. The window pills (↑ older / ↓ later, ±35 days) are the
deliberate bound on history; there is no infinite scroll. Click any item
title for the **unified detail card** (side panel on desktop, sheet on
phone) — the single action surface: schedule/defer, tags, notes, notify,
follow-on links, copy link, remove. The topbar carries the 🔔 reminders
toggle, ⟳ manual TickTick sync, the review tab, inline search with
jump-to-day, and the now-pill jump-to-now.

It is an installable PWA (service worker; app-shell caching, network-first
navigation) and reminders arrive as web-push notifications with a **Done**
button; toasts for items that got done, cancelled, or moved retract
themselves on every device within ~20s. Every item is deep-linkable at
`/i/<uid>`, and the launcher shortcut **add floating task** (`/add`) opens
the frame's add form from anywhere (PRD §7.7, §7.8).

## TickTick sync (transitional, until tada is on mobile)

```sh
node scripts/sync-ticktick.mjs        # or the topbar ⟳ ticktick button
TADA_SYNC_DRY_RUN=1 node scripts/...  # print the plan, write nothing
TADA_SYNC_NO_PUSH=1 node scripts/...  # pull-only
```

There is no schedule — the sync runs when triggered: the topbar **⟳
ticktick** button (→ `POST /sync/ticktick`, which spawns the same script and
toasts the counts), or the script directly. TickTick is master. Pull: new
tasks become items/series (same mapping as the import), edits to open tasks
mirror in, remote completions mark the tada item done with a snapshot entry,
and tasks deleted in TickTick are deleted here. Push: checkoffs made in tada
are completed in TickTick first, so the two agree before pulling. Completed
history is append-only and never deleted (the CLI cannot enumerate old
completions anyway); open-task deletion is the one removal path. Idempotent —
state in `~/.local/share/tada/import/ticktick-map.json` (section `sync`), run
log in `import/sync-log.jsonl`. A running `tada serve` gets its read cache
refreshed via `POST /reload` after each run.

### Behaviour worth knowing

- **Rollover** runs on every command: scheduled tasks from earlier days that
  weren't done auto-float back to the frame with a `recoveries` marker; missed
  events stay on their past day until a review says otherwise (PRD §6.2).
- **Snapshots are append-only.** `done` and `cancel` (§10.57) each embed a
  copy of the item into the day's snapshot — `outcome: 'done'|'cancelled'`
  with `at` (the check-off, or the don't-do decision) and the notes carrying
  the decision's reasoning; done/cancelled items are frozen.
- **Imported items (`source: 'ticktick'`) are master-owned** for
  title/notes/tags: the CLI `tag` op conflicts on them, there is no `edit`
  command, and the card shows them with a "from ticktick" chip (PRD §10.26).
  `done`, `schedule`, `defer`, `focus`, `notify` still work.
- **`when` parsing**: `2026-10-12` (→ 09:00 default), `2026-10-12 14:30`,
  `today` / `tomorrow` / `yesterday`, bare `HH:MM`. Durations: ISO-8601
  (`PT1H`) or shorthand (`90`, `45m`, `1h30m`, `2d`).
- Exit codes: 0 ok · 1 command error · 2 usage.

## Electron desktop app (MemoGarden client platform)

tada also runs as a local-first Electron desktop app built on the MemoGarden
client platform (`memogarden.app.yaml`, `app://tada` origin, zero open loopback
TCP ports, OS-keyring credential storage, and one-way Core drain).

### Additional layout

```
memogarden.app.yaml                  App manifest (slug: tada, modes: [electron, webapp],
                                     electron_major: ">=41 <43")
packages/
  appkit/                            @memogarden/appkit — §6 local JSON store, §7 drain
                                     (entities + snapshot facts), §8 connection registry,
                                     §10.3 RFC-018 enrollment, OS-keyring credential adapter,
                                     §5.2 session adapter (CoreReplicaClient + outbox replay
                                     client, browser-clean `@memogarden/appkit/session` subpath).
  electron-shell-template/           @memogarden/electron-shell-template — §12.3 shell
                                     scaffold, Appendix-A memory levers, electron_major gate.
  electron/                          @tada/electron — main process, TadaAppkitStore,
                                     snapshot fact feeder (app_local/snapshots → Event/Note
                                     fact records + drain-facts cursor), 20 s desktop
                                     notification sweep, in-app TickTick sync, §7.2 flip
                                     state + post-flip mode (cache + redrain outbox +
                                     cache-refresh re-pull), and legacy-store
                                     migration/verifier.
  web/                               @tada/web — dual build: `dist/` (root-anchored,
                                     Electron runtime + legacy PWA) and `dist-webapp/`
                                     (`/apps/tada/`-anchored companion, built with
                                     `npm run build:webapp -w @tada/web`); the webapp write
                                     lane (flip flag, IDB session storage, translated-
                                     effect outbox, session-drain replay) activates only
                                     when the instance advertises it.
scripts/
  migrate-tada-store.mjs             One-time legacy store → §6 store migration CLI.
  verify-tada-migration.mjs          Read-only migration verifier (Document 2).
  package-app.mjs                    Package dist-webapp/ + manifest → apps-root `tada/`.
  flip-tada.mjs                      §7.2 Core-era flip tooling (operator): full-drain
                                     gate (--verify) + one-way flip (--flip) + printed
                                     manual steps. Scratch-safe by construction (--store).
  e2e-electron.mjs                   Full Playwright E2E (S1–S13 electron; S14–S16 fact
                                     drain, adopt/replay, companion hosting + login;
                                     S17–S19 session-lane write path, flip gate + desktop
                                     post-flip, viewer-before-flip regression).
  e2e-scratch/                       Scratch MemoGarden platform harness (ports 17400/18600).
```

### Running & migrating

- **Requirement**: system `electron41` package (`/usr/lib/electron41/electron`,
  manifest `electron_major: ">=41 <43"`).
- **Launch**: `npm run build && npm run electron` (reads/writes
  `~/.local/share/memogarden/tada/` by default; override with
  `TADA_ELECTRON_STORE_DIR`).
- **One-time store migration** (see
  `notes/tada-electron-migration-verification-recipe.md` in the MemoGarden
  workspace for the full verification recipe; legacy `~/.local/share/tada/` is
  kept untouched on disk until you confirm cutover):

```sh
npm run migrate -- --source ~/.local/share/tada --target ~/.local/share/memogarden/tada
npm run verify-migration -- --source ~/.local/share/tada --target ~/.local/share/memogarden/tada
```

- **Full E2E** (boots a scratch MemoGarden platform on `127.0.0.1:17400`/`18600`
  with all state under `~/.cache/memogarden-tada-e2e`; never touches live data or
  production ports; the flip tooling runs in scratch-fixture mode only). Steps
  S14–S19 (slices 5.1b/5.1c) need the platform fact-drain + session-drain
  lanes, which live on the slices' api/system worktrees — point the harness at
  them via the boot harness' env pass-throughs:

```sh
npm run e2e:electron   # S1–S13 run against any MemoGarden platform
TADA_E2E_API_REPO=/path/to/api-worktree \
TADA_E2E_PYTHONPATH=/path/to/api-worktree:/path/to/system-worktree \
  npm run e2e:electron # full S1–S19 (fact + session lanes live; S14/S17 assert
                       # positively on metadata.refs.tada/metadata.drain and
                       # data.drain.lane/actor, which only worktree code writes)
```

The three 5.1c steps: **S17** flips the scratch config (`[apps.tada]
write_lane = true`), then drives the companion's session-lane write path end
to end in headless Chromium (create/edit/complete → `POST /mg/drain` with
`data.drain.lane: "session"` + actor stamps → the Event/Note fact pair → a
lost-response outbox replay that must stay duplicate-free → logout/login
persistence). **S18** mirrors that completion into the desktop snapshot
journal, seeds a pending entity, and walks the flip tooling: `--verify` FAILS
on pending>0 → drain → `--verify` PASSES → refusal checks (unacked-drain
fixture, one-way second run) → `--flip` writes `app_local/flip.json` on the
scratch store → the desktop boots POST-FLIP (banner + cache-refresh re-pull
adopting a Core-side reset) → an optimistic edit queues a redrain amend that
`drainNow` lands in Core. **S19** strips the config line and proves the
viewer-before-flip regression: health omits `apps`, capture surfaces hidden,
detail mutations inert, ZERO `POST /mg/drain`.

`tada serve` and the web/PWA mode remain in place and unchanged until operator
cutover.

### Snapshot fact feeder (slice 5.1b)

On every drain trigger (launch / periodic / manual), the Electron main feeds
the app-local snapshot journal into the platform drain as **facts**:
completed/cancelled snapshot entries become immutable `Event` facts (+
`Note` facts when the entry carries notes, related `contained_by` to their
Event), shaped exactly like the tada importer's translation — Event
`data.source_id` is the RAW item uid, `metadata.day` the snapshot date,
`metadata.status` the outcome, `canonical_at` the resolved time (completed)
or the slot start (cancelled). Deterministic internal uuids (`<uid>::<day>`,
`<uid>::<day>::note`) make rebuilds identical, so a crash replays
duplicate-safely. Progress is tracked by
`app_local/drain-facts-cursor.json` (`{last_day, boundary}` — days before
`last_day` are fully drained), advanced only after a batch is acknowledged.
Before minting, the platform ADOPTS any importer-lane fact with the same
`(source, source_id, day)` identity — both lanes can run during the
transition window without double-minting; adopted facts land in `remap.json`
with their existing `soil_` uuid exactly like minted ones.

### Companion webapp (MemoGarden platform, slice 5.1b + 5.1c)

The same React UI also builds as a platform-hosted **webapp**:
`npm run build:webapp -w @tada/web` produces `dist-webapp/` anchored at
`/apps/tada/` (single `APP_BASE` source anchors the vite base, the
path-scoped service worker, and the webapp manifest), and
`node scripts/package-app.mjs` packages it with `memogarden.app.yaml`
(`modes: [electron, webapp]`, `entry.webapp: dist-webapp/`) into an
apps-root install. Login is the platform BFF cookie lane (`POST
/auth/session`).

Until the instance flips tada, the webapp is the **5.1b read-only viewer**,
bit for bit: data reads over `POST /mg` queries of the drained
Task/Recurrence entities, cached offline in the replica's IndexedDB; no
writes, no push, no capture surfaces. After the flip (below) the **write
lane** activates: capture surfaces (quick-add forms, done/focus/unschedule,
drags, detail-card edits) go live and every mutation takes the
§5.2 session path. Facts render as a v1 wireframe in both postures: the
Event/Note journal projects onto snapshot days (done rails reflect completed
history); they are not a full fidelity view.

### Webapp write lane (slice 5.1c)

The flip flag: `GET /-/health` (origin root, unauthenticated) is probed at
boot + on every comeback (online / visibility / focus). The lane is active
ONLY when the instance advertises `apps.tada.write_lane === true` (the
operator's `config.toml` line — see the flip tooling); absent = the viewer
posture. When active, mutations run entirely client-side first
(optimistic local apply), translate into §7.3 drain records (entity creates
under client-minted uuids, full-mirror amends, Event/Note fact pairs with
deterministic `<uid>::<day>` keys), persist in an IndexedDB outbox journal
(persist-at-enqueue, mark-`sent`-before-POST, settle-after-ack), and replay
through `POST /mg/drain` on the session lane (same-origin Referer binding,
cookie + CSRF). Core is truth: after every flush the replica re-pulls
(global-uuid keyed; `data.refs.tada` recovered as `client_ref` so later
edits address the refs-replay form). Auth death pauses the outbox with the
login banner; rejected effects surface in a non-blocking banner and are
never replayed. `POST /cmd` and `sync.pull` are hard-gated dead on platform
pages.

### Desktop post-flip mode + flip tooling (slice 5.1c)

`node scripts/flip-tada.mjs --verify --store <store root> --core-url <instance>
[--api-key …|MG_API_KEY]` runs the §7.2 full-drain gate (pending == 0,
deferred == 0, feeder cursor past the newest snapshot day, Core fact set ==
the expected deterministic set) and prints PASS/FAIL evidence;
`--flip` re-verifies in the same run and writes `app_local/flip.json`
(one-way; refuses twice, refuses on an unacked drain batch, refuses a
missing/corrupt store). Operator cutover mechanics live in the MemoGarden
workspace runbook (`notes/tada-flip-runbook.md`).

With `flip.json` present the desktop boots POST-FLIP (banner in the main log):
the §6 store demotes to a cache + outbox. A drained-record edit applies
optimistically and queues a full-mirror amend (`app_local/redrain-amends.json`)
that the next drain redrains through the existing app-key lane; a
cache-refresh re-pull (`POST /mg` reads, paged ≤100) runs at launch + after
drains and adopts Core-side changes into the local copy — remapped records
only (foreign/cross-device records are skipped and counted; adopting them
needs the §15 multi-device design). Un-flipping is a manual operator action;
malformed flip files read as absent (fail-safe).

## Known limitations

- uid prefixes can be ambiguous for items created within the same
  millisecond (batch imports share 8–13 char prefixes) — use longer prefixes
  or full uids there, and full uids in durable web links.
- No recurring-task editing: the series template is view-only (the card
  renders templates read-only, PRD §7.5); recurrence changes are not a CLI
  op.
- Direct file edits (or store surgery like the TickTick import) are invisible
  to a running `tada serve` until `POST /reload` (or a restart) — the server
  caches reads.
- Default scheduled duration is a fixed 60 min; no config file yet.
