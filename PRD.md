# tada — Product Requirements

**Status:** draft v0.3 · 2026-10-10
**Owner:** kureshii

---

## 1. Summary

tada is a single-user, local-first todo app and journaling calendar. Every item —
task or event — is a calendar-event record. Finished work lands in immutable
daily snapshots; not-yet-done work lives in a **floating frame** that follows the
user day by day instead of being buried under scheduled items. A horizontal-day /
vertical-time timeline is the primary surface, and a daily review reconciles what
actually happened.

Replaces the user's current todo app (name TBD, see Open Questions).

## 2. Guiding principles

1. **Local-first, plain files.** All state is JSON on local disk. No account, no
   cloud, no server dependency beyond localhost.
2. **History is an honest journal.** Snapshots are append-only and never
   rewritten. "Didn't happen" is recorded as `cancelled`, not deleted.
3. **Everything is UUID-addressable.** Any item — floating, scheduled, done, or
   historical — can be referenced by UUID, from the UI, the CLI, or another item.
4. **The backlog follows the user.** Undone work returns to the floating frame
   automatically; the past never requires maintenance to stay usable.
5. **Same operations, different modalities.** All mutations flow through one
   command dispatcher in `core`; CLI, web, and (eventually) agents are thin
   shells over it. No business logic lives in any shell.

## 3. Goals and non-goals (v1)

**Goals**

- Timeline view: horizontal scroll through days, vertical scroll through time.
- Floating frame of undone items, visible alongside every day.
- Defer items until an appear-after date (hidden from frame *and* calendar before it).
- Focus flag: item pinned to the top of the floating frame.
- Daily review: confirm happened / cancel / reschedule events; tasks complete via checkbox.
- Immutable daily snapshots of finished items.
- Recurring items (RRULE) with materialized per-occurrence UUIDs.
- Full-text search and tags.
- CLI with JSON output — the scripting and migration surface.

**Non-goals (v1)**

- Notifications/reminders (the optional evening review prompt is an in-UI nudge only).
- .ics import/export as an app feature.
- Multi-device sync, multi-user, auth.
- Blocking/subtask semantics for references, priorities, colors, sharing.

## 4. Concepts

| Term | Meaning |
|---|---|
| **Item** | The atomic unit. A JSCalendar-style (RFC 8984) event record, extended. `kind: task` = event with a checkbox; `kind: event` = plain event. |
| **Floating** | An item with no `start`. Lives in the floating frame until scheduled or done. |
| **Scheduled** | An item with `start` + `duration`. Occupies a slot on the timeline. |
| **Deferred** | Any item with an `appearAfter` date. Hidden from frame and timeline until that date. |
| **Focus** | Flag on floating items; sorts them to the top of the frame. |
| **Series** | A template item carrying a `recurrenceRule`. Rendered as upcoming occurrences. |
| **Review** | Per-day reconciliation pass: confirm, cancel, reschedule, float. |
| **Snapshot** | Append-only per-day record of items completed that day. |

## 5. Data model

### 5.1 Item record

One JSON file per item, shaped after JSCalendar with extensions:

```json
{
  "uid": "0192…",              // UUIDv7; never changes, never reused
  "kind": "task",              // "task" | "event"
  "title": "Draft tada PRD",
  "notes": "…",
  "start": "2026-10-12T09:00", // absent while floating
  "duration": "PT1H",          // ISO-8601 duration; default on scheduling
  "timeZone": "Asia/Singapore",// IANA zone; day boundary = local midnight
  "status": "confirmed",       // confirmed | tentative | cancelled
  "appearAfter": "2026-10-11", // optional visibility gate
  "focus": true,
  "tags": ["writing"],
  "refs": [                    // plain links in v1; rel is advisory only
    { "rel": "relates-to", "uid": "0191…" }
  ],
  "recoveries": [              // appended when auto-floated at rollover
    { "date": "2026-10-10", "scheduledStart": "2026-10-10T14:00" }
  ],
  "reschedules": [             // appended when review/user moves a scheduled item
    { "from": "2026-10-10T14:00", "to": "2026-10-13T09:00", "at": "2026-10-10T21:30" }
  ],
  "recurrenceRule": "FREQ=WEEKLY;BYDAY=MO",  // series templates only
  "recurrenceOf": "0190…",     // set on materialized occurrences
  "completedAt": "2026-10-10T16:45",          // tasks, at check time
  "createdAt": "…", "updatedAt": "…"
}
```

Rules:

- `uid` is the only identity. Editing anything else preserves it; references and
  history survive all edits.
- A **task** differs from an event only by `kind` and the checkbox it renders.
- Floating tasks are timeless; on first scheduling they get a default 60-minute
  `duration` (configurable) unless set explicitly.

### 5.2 Recurrence

- A series is a template item with `recurrenceRule`. It renders upcoming
  occurrences on the timeline.
- Checking (or reviewing) an occurrence **materializes** it: a new item is
  written with its own `uid`, concrete `start`, and `recurrenceOf` pointing at
  the template. The template keeps serving future occurrences.
- Edits to a materialized occurrence never affect the template, and vice versa.
  Snapshots reference the materialized item.

### 5.3 Snapshot record

One file per local day, written when items complete; append-only:

```json
{
  "date": "2026-10-10",
  "timeZone": "Asia/Singapore",
  "entries": [
    { "uid": "0192…", "kind": "task", "title": "Draft tada PRD",
      "start": "2026-10-10T09:00", "duration": "PT1H",
      "completedAt": "2026-10-10T16:45", "tags": ["writing"] }
  ]
}
```

- Entries embed a **copy** of the item's fields at completion time, so snapshots
  are self-contained and immune to later edits of the live item.
- Cancelled events are deliberately *not* snapshot entries (snapshot = finished
  work only); they remain visible on the day's timeline via their own records.

### 5.4 Storage layout

```
tada/
  data/
    items/<uid>.json        # live + historical items, one per file
    series/<uid>.json       # recurrence templates
    snapshots/<date>.json   # one per day, append-only
```

- Writes are atomic (temp file + rename).
- Plain files, git-friendly if desired. Note: the rclone nightly backs up an
  explicit directory list, not all of `$HOME` — tada's data directory is not
  yet covered; deliberately deferred until the app is stable (§9.5).

## 6. Item lifecycle

### 6.1 States

```
floating ──schedule──▶ scheduled ──done──▶ done (enters snapshot)
   ▲                      │
   │                      ├─rollover, not done──▶ floating (+ recovery marker)
   │                      ├─unschedule (manual, tasks)──▶ floating (slot cleared, no marker)
   │                      ├─review: reschedule──▶ scheduled (new slot + log)
   └─defer (appearAfter)─ ▴ hidden until date
                           └─review: didn't happen (events)──▶ cancelled
```

### 6.2 Rollover (day boundary, local midnight)

Runs on first app/CLI activity after midnight, for the day(s) that passed:

- **Scheduled tasks not done** → auto-float back into the floating frame, with a
  `recoveries` entry appended (visible as a "recovered from schedule" marker).
- **Scheduled events not reviewed** → stay on their past day, untouched, until a
  review happens. Nothing is destroyed or moved automatically.
- Unreviewed days never block anything; reviews are retroactive and optional.

### 6.3 Review

- Openable manually for today or any past day. Optional configurable evening
  prompt (in-UI banner only).
- For each event on the day: **happened** (keep, `status: confirmed`) /
  **didn't happen** (`status: cancelled`, stays in history) / **reschedule**
  (move, append `reschedules` entry).
- For each task: done tasks are already snapshotted at check time; undone ones
  have auto-floated — review shows them for rescheduling or leaving afloat.
- Floating tasks completed without ever being scheduled appear in the day's
  "done today" list via their snapshot entry.

### 6.4 Editability

- Live (floating/scheduled) items: fully editable.
- Done/cancelled items: frozen. Snapshots: immutable. Corrections to history are
  explicitly out of scope — the journal stays honest.

## 7. Views

### 7.1 Timeline (primary)

- 1–3 days render side by side; time scrolls vertically (calendar week-view
  style). The visible window is controlled per the multi-day rules below.
- **Multi-day view (confirmed 2026-10-13):** 1–3 consecutive days render as
  side-by-side columns sharing one hour gutter and one vertical scroll. The
  count is a manual `1d / 2d / 3d` toggle in the topbar (day tab only, persists
  in `localStorage`, default 1) — no auto-capping; columns just get narrower.
  Below the phone breakpoint (≤720px) the toggle hides and the view is
  single-day. ◀ / ▶ slide the window by one day; the date picker sets the
  leftmost day; the date button shows the window's range and recenters to
  today. Each column gets a weekday header (today highlighted), its own
  now-line, and its own "done this day" list pinned below the timeline.
- Scheduled items render as blocks; overlapping items render side-by-side columns.
- Task blocks carry a checkbox directly on the block.
- Task blocks also carry an **always-visible ↩ unschedule button** (works on
  touch; no hover gating): pulls the task back to the floating frame with the
  slot **silently cleared** — no recovery marker, duration kept (§10 row 16).
  Recurring occurrences and events have no ↩ (occurrences resolve to their
  series; events reconcile in review). Clicking a block opens the item card
  (§7.5).
- Items with `appearAfter` render only from that date onwards, even if their
  `start` is further out.
- The floating frame is pinned alongside whatever day is in view.

### 7.2 Floating frame

- Visible on every day, not just today — it "follows" the user.
- Ordering: focus items first, then the rest newest-first — a new add lands
  right under the input and pushes the stack down.
- Rows are a single line: done ✓, title (drag onto the timeline to schedule),
  ★ focus. Clicking a row opens the item card (§7.5) — the frame holds **no**
  scheduling controls of its own: no overflow menus, no per-row panels
  (confirmed 2026-10-13: the card is the single action surface).
- Deferred items are hidden until their date.

### 7.3 Review screen

- Day picker (defaults to today), grouped list of the day's events and tasks,
  outcome controls per §6.3.

### 7.4 Search

- Full-text across title/notes/tags over live and historical items; results link
  to the item (and its day, if historical).

### 7.5 Item card (unified detail dialog)

- **One card per item, reachable from anywhere** (frame rows, timeline blocks,
  search hits, occurrences): metadata (kind/status chips, scheduled slot,
  created/updated/zone, recoveries, reschedule log, notes) plus all actions.
  There are no other action cards — no overflow menus, no per-row panels
  (confirmed 2026-10-13).
- **Schedule section** (editable, non-series tasks only): time · duration · day
  inputs, prefilled from the item's current slot; the button reads
  "schedule" for floating items and "reschedule" for scheduled ones.
- **Unschedule ↩** (scheduled tasks only): back to the floating frame, slot
  silently cleared, duration kept (§10 row 16).
- **Defer until** (floating tasks only): hide until a date (appear-after).
- **Remove from frame** (bottom of the card, two-step confirm): this is the
  cancel affordance — it marks the item `cancelled`; nothing is deleted and
  the item stays in history & search (§6.3). Done and cancelled items are
  frozen: no actions. Series templates and events are read-only here (events
  reconcile in review).
- The card stays open after a mutate; queries invalidate and the metadata
  live-updates (e.g. schedule → the slot appears, button flips to
  "reschedule", unschedule appears, defer steps aside).

## 8. CLI

Same store, no server required. Machine-readable output via `--json`; stable
exit codes. This is also the agent-assisted migration path (see §10).

```
tada add [--kind task|event] [--start …] [--duration …] [--tag …] [--defer …] "title"
tada list [--floating | --day YYYY-MM-DD | --all] [--tag …] [--json]
tada show <uid> [--json]
tada done <uid>              # completes a task, writes snapshot entry
tada cancel <uid>
tada schedule <uid> <when> [--duration …]
tada unschedule <uid>         # tasks only: back to the frame, slot silently cleared
tada defer <uid> <date>
tada focus <uid> [--on|--off]
tada tag <uid> add|remove <tag>
tada link <uid> <uid>…       # bidirectional plain refs
tada review [date] [--json]
tada search <query> [--json]
```

## 9. Implementation architecture

### 9.1 Stack

TypeScript monorepo — chosen because the app is frontend-heavy and React has the
strongest ecosystem for the two hardest UI pieces (drag-and-drop scheduling,
virtualized timeline):

| Package | Role |
|---|---|
| `core` | Pure domain logic: zod schemas, rollover/recovery, snapshot writer, recurrence (`rrule.js`), Luxon timezones. No framework, no I/O. |
| `adapters` | Thin shells over core's command dispatcher: CLI, HTTP bridge (`tada serve`), future stdin/stdout supervised adapter. |
| `web` | Vite + React + TanStack Query; dnd-kit for drag-to-schedule; TanStack Virtual for the infinite day axis. |

Bun (single compiled `tada` executable) is optional polish, decided at
packaging time.

### 9.2 Ports (hexagonal)

Exactly two seams:

- **Command port.** One dispatcher, many shells: `tada add …` (CLI),
  `POST /cmd {op, args}` (HTTP), and later a JSON-lines stdin/stdout protocol
  for supervised operation. All shells call the same dispatcher; the dispatcher
  calls only `core`.
- **Storage port.** A `Store` interface (getItem, putItem, appendSnapshot,
  listDay, …). v1 ships `FileStore` over the §5.4 layout. The web UI never
  learns file paths — it only speaks commands.

### 9.3 Server-lite

`tada serve` is a dumb bridge: static hosting for the built web bundle plus the
generic command endpoint over the dispatcher. No state, no logic, no database.
When no server is running, the CLI writes through `FileStore` directly
(single-writer rule: a live server is detected and mutations proxied through it).

### 9.4 Future backend: MemoGarden

tada is shaped to become a MemoGarden app (RFC 009 app model: supervised
stdin/stdout, capability bundles, app manifest; PRD v0.11: Soil/Core two-layer
store on this machine):

- **Storage swap-in:** `MemoGardenStore` implements the storage port against
  memogarden's HTTP API. Dispatcher, web UI, and CLI are backend-agnostic, so
  this is an adapter addition, not a rewrite.
- **Natural mapping:** items → Core entities; daily snapshots → Soil facts
  (both append-only journals — the models agree by design); item references →
  Relations bundle; review actions → Action facts (audit trail for free).
- **Manifest:** `memogarden-app.yaml` declaring entry points (`cli`, `gui` =
  `tada serve`, `supervised`) and tada's §8 commands as agent toolcalls — the
  CLI surface already reads like a tool list.
- **Language note:** memogarden's SDK is Python, but its backend contract is
  HTTP JSON; tada implements a small TS client rather than switching languages.
  The protocol is the contract, not the SDK.
- **One-time migration:** v1 JSON files import into memogarden via the same CLI
  (`create_entity` / `create_fact` batch).

### 9.5 Ops note — backup

The rclone nightly covers an explicit directory list. tada's data directory
(`~/.local/share/tada/`) is **deliberately not yet covered** by
`backup-hidden.sh`: the user prefers to add it once the app is stable
(decided 2026-10-11). Revisit at v1. Once tada moves onto memogarden, the
gap shifts to memogarden itself (`~/memogarden`, 3.6 GB git repo, currently
uncovered) — track that separately in the sysadmin repo.

## 10. Confirmed decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Platform | Local web app + CLI over the same store |
| 2 | Schema | JSCalendar-style (RFC 8984) JSON, extended |
| 3 | Storage | Plain JSON files, one directory |
| 4 | Recurrence | In v1, materialized per-occurrence UUIDs |
| 5 | Rollover | Auto-float, marked recovered-from-schedule |
| 6 | Missed events | `status: cancelled`, kept in history |
| 7 | Snapshots | Finished items only, immutable |
| 8 | References | Plain links in v1 |
| 9 | Floating frame | Visible on every day scrolled |
| 10 | Review trigger | Manual, any day + optional configurable evening prompt |
| 11 | v1 extras | Search, tags (no notifications, no .ics feature) |
| 12 | Migration | Agent-assisted, driven through the CLI |
| 13 | Stack | TypeScript monorepo: shared `core`, React web, thin command adapters |
| 14 | Backend path | JSON `FileStore` in v1; `MemoGardenStore` adapter when memogarden is ready |
| 15 | Migration source | TickTick; full export kept at `reference/ticktick-20261010T2233/` (format decoded in its README), import driven through the CLI |
| 16 | Unschedule | Manual pull-back to the frame: tasks only, slot **silently** cleared (no recovery marker), duration kept (confirmed 2026-10-13); web affordance = always-visible ↩ on task blocks, not hover-gated, not in the dialog |
| 17 | Multi-day view | Manual `1d/2d/3d` toggle (persists, default 1), no width auto-cap; ◀/▶ shift one day; date picker sets leftmost day; per-day done lists; single-day ≤720px (confirmed 2026-10-13) |
| 18 | Item actions | Single surface: the item card (§7.5) holds schedule/unschedule/defer/remove; frame rows carry only done/focus; no overflow menus or per-row panels (confirmed 2026-10-13, superseding the same-day row-panel experiment) |

## 11. Defaults assumed (not explicitly confirmed)

- Single user, localhost, no auth.
- Day boundary = local midnight; IANA timezone stored per item.
- Default scheduled duration 60 minutes.
- Focus is uncapped and applies to floating items.
- Frame ordering within groups is newest-first / stack semantics (confirmed
  2026-10-12, supersedes the original creation-order default; manual reorder =
  open question).

## 12. Open questions

- Timing and target version for the `MemoGardenStore` adapter (RFC 009 app
  model is still Draft).
- Manual drag-to-reorder inside the floating frame — v1 or later?
- Should cancelled events show greyed-out on the timeline of their day, or only
  in review? (Current spec: greyed-out on timeline.)

## 13. Implementation status

- **v0.1 (2026-10-10):** npm-workspaces monorepo; `@tada/core` (zod schemas,
  command dispatcher, stateless idempotent rollover, RRULE series with
  `uid@start` materialization, snapshots, search, review) and `@tada/adapters`
  (atomic `FileStore` over the §5.4 layout, `tada` CLI with the full §8
  surface + `--json`). 33 unit tests; data dir `~/.local/share/tada/` with
  `TADA_HOME` override. CLI reachable from anywhere via `~/.local/bin/tada`.
- **2026-10-11:** scale probe at full TickTick volume (10k items) — CLI ≈2s
  per command at that scale, fine for CLI; web phase must include the
  `tada serve` resident-process bridge (§9.3). TickTick import delegated to a
  separate agent session (kicked off 2026-10-11), writing through `FileStore`
  directly (historical `completedTime` backfill is impossible via `tada done`).
  Next milestone: web timeline (`packages/web`) + serve bridge.
- **v0.2 (2026-10-11):** TickTick import completed (10,206 records, zero
  exceptions — §10.15 done). `tada serve` shipped per §9.3: static host +
  `POST /cmd` over the dispatcher on 127.0.0.1:7427, single-writer with CLI
  proxy detection (same-store root check), read cache invalidated on write
  (day view ~8s → instant at 10k scale). `packages/web` shipped per §7: day
  timeline (scheduled blocks, dashed ↻ occurrences, done list, now-line),
  floating frame (complete / focus / defer / cancel / drag-to-schedule via
  dnd-kit), review (didn't-happen / move / floated), search with jump-to-day.
  TanStack Query + dnd-kit; 43 tests green. Remaining v1 polish: horizontal
  multi-day axis (TanStack Virtual), per-minute drag targets.
- **2026-10-13 UI pass:** multi-day columns per §7.1 (1–3 days, manual toggle),
  `unschedule` op across core/CLI/serve (§8, §10.16), unified item card per
  §7.5 (single action surface; frame rows reduced to done/focus), and a
  single-scroller layout fix — the content pane never scrolls; the day view
  and review view own their internal scrolling. Web component tests added
  (vitest + Testing Library, 9 tests; 54 total across the monorepo).
