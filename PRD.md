# tada — Product Requirements

**Status:** draft v0.4 · 2026-10-14
**Owner:** kureshii

---

## 1. Summary

tada is a single-user, local-first todo app and journaling calendar. Every item —
task or event — is a calendar-event record. Finished work lands in immutable
daily snapshots; not-yet-done work lives in a **floating frame** that follows the
user day by day instead of being buried under scheduled items. A vertical
timeline — one scroll where position is time — is the primary surface, and a
daily review reconciles what actually happened.

Replaces the user's TickTick (migration source, see §10.15).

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

- Timeline view: one vertical scroll where position is time — done days above,
  the now-line at center, future days below (§7.1).
- Floating frame of undone items, anchored at the timeline's center.
- Defer items until an appear-after date: off the floating frame before it, on
  that day in the future timeline from it (§10.33) — no item is ever fully
  invisible.
- Focus flag: item pinned to the top of the floating frame.
- Daily review: confirm happened / cancel / reschedule events; tasks complete via checkbox.
- Immutable daily snapshots of resolved items — finished, or deliberately not carried out (§10.57).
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
| **Deferred** | Any item with an `appearAfter` date. Hidden from the frame until that date; from it onwards the item renders on that day in the future timeline, distinguished from scheduled items (§10.33), and floats as usual once the date arrives. |
| **Focus** | Flag on floating items; sorts them to the top of the frame. |
| **Series** | A template item carrying a `recurrenceRule`. Rendered as upcoming occurrences. |
| **Review** | Per-day reconciliation pass: confirm, cancel, reschedule, float. |
| **Snapshot** | Append-only per-day record of items resolved that day — completed or cancelled (§10.57). |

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
  "notify": true,              // optional: fire a notification when start is reached (§6.5)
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
  "followedFrom": "0190…",     // set on follow-on items: the item this one is a result of (§10.32)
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
- The series itself is created, edited, and ended through the same dispatcher
  (§10.54): `add --rrule` writes a template; `edit` retitles, re-notes,
  rewrites the rule, or moves the anchor `start` of a **tada-created**
  template — occurrence expansion simply follows the new shape (frozen
  materialized occurrences never move, and the notify sweep's staleness check
  re-arms its toasts, §6.5); `cancel` on a template **ends the series** — a
  cancelled template generates nothing (no occurrence rows, no reminder
  fires, outstanding toasts retract via the staleness machinery) while its
  materialized history stays frozen. TickTick-derived series stay master-owned
  there: `edit`/`tag`/`cancel` on them are conflicts, `notify` (tada-native
  metadata, like on imported items) is not. An existing item can become a
  series' **first occurrence** (§10.55): `add --rrule --adopt <ref>` writes
  the template and stamps the item with `recurrenceOf` — the item keeps its
  identity, slot, and history, and its start suppresses the template's
  virtual twin on that day.

### 5.3 Snapshot record

One file per local day, written when items resolve (complete, or are cancelled —
§10.57); append-only:

```json
{
  "date": "2026-10-10",
  "timeZone": "Asia/Singapore",
  "entries": [
    { "uid": "0192…", "kind": "task", "title": "Draft tada PRD",
      "start": "2026-10-10T09:00", "duration": "PT1H",
      "outcome": "done", "at": "2026-10-10T16:45", "tags": ["writing"] }
  ]
}
```

- Entries embed a **copy** of the item's fields at resolution time, so snapshots
  are self-contained and immune to later edits of the live item.
- Every resolved item gets an entry: `outcome` carries how its story ended —
  `"done"` = carried out, `"cancelled"` = decided not to — and `at` is the
  resolution time (the check-off, or the don't-do decision). Deciding not to
  carry something out is history the same way finishing it is, and the item's
  notes at decision time ride along (the reasoning lives there). One timestamp,
  meaning selected by `outcome` (§10.58 collapsed §10.57's original
  two-timestamp shape while history was one day old; the backfill script
  migrates older files, and a restored pre-collapse backup needs it re-run).
  Entries written before §10.57 carry no `outcome` and are all done. Series
  templates ending (§10.54) are not occurrences — a cancelled template writes
  no entry.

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
   └─defer (appearAfter)─ ▴ off the frame until date, then on that day's rail
                           └─cancel / review: didn't happen (events)──▶ cancelled (enters snapshot, §10.57)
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
  **didn't happen** (`status: cancelled`, snapshot entry with the decision
  notes, §10.57) / **reschedule** (move, append `reschedules` entry).
- For each task: done tasks are already snapshotted at check time; undone ones
  have auto-floated — review shows them for rescheduling or leaving afloat.
- Floating tasks completed or cancelled without ever being scheduled appear in
  the day's "done today" list via their snapshot entry.

### 6.4 Editability

- Live (floating/scheduled) items: fully editable.
- Done/cancelled items: frozen. Snapshots: immutable. Corrections to history are
  explicitly out of scope — the journal stays honest.

### 6.5 Notifications

- `notify: true` on a scheduled item (or series template) means: ping every
  registered device when `start` is reached. Mirrors TickTick's
  `reminders: ["TRIGGER:PT0S"]` (≈6k import records); trigger offsets are not
  modeled — the reminder fires **at** start (all-day tasks start at 09:00,
  which matches TickTick's on-the-day reminders).
- Delivery is **Web Push** (VAPID + `web-push`), so it works with the PWA
  closed. Devices opt in via the topbar 🔔 affordance (permission → push
  subscription → `POST /push/subscribe`) and opt back out through the same
  spot: once subscribed it becomes a 🔕 button that unsubscribes the browser
  (`pushManager.unsubscribe()`) and retires the server copy
  (`POST /push/unsubscribe`); permission stays granted, so re-enabling never
  re-prompts, and if the server ack fails the sweep's 404/410 auto-drop
  cleans up the orphan. Per-item toggle lives in the item card and via
  `tada notify <uid> [--on|--off]`.
- The **reminder sweep** in `tada serve` (20s cadence) fires due slots in a
  15-minute grace window `[start, start+15m)` — later than that stays silent,
  so downtime never dumps stale notifications. Fired slots are recorded in
  `<root>/notify/state.json`, making the sweep restart-proof and at-most-once
  per slot. Series fire per **virtual occurrence** — occurrences materialize
  only on interaction, so waiting for items would silently never fire; a
  materialized start suppresses its virtual twin (done occurrences stay quiet).
- **Auto-retract** (2026-10-17, extended 2026-10-22, delivery retried
  2026-11-01): a fired slot gone stale afterwards is pulled back by a silent
  `{type:'retract'}` push; the service worker closes the matching tray entries
  by tag, so a reminder never outlives the state that made it true. Stale
  means the item **finished** (done, cancelled, or deleted — the TickTick sync
  removes vanished open tasks' files), **moved off the fired time**
  (rescheduled elsewhere, or pulled back afloat — the toast names a time the
  item no longer keeps; a reschedule inside the grace window fires the new
  slot and retracts the old one in the same pass, so the tray never shows two
  entries), or was **deferred out of sight** (`appearAfter` in the future; a
  same-day defer surfaces the item today and keeps its toast). The reminder
  itself is not lost — a rescheduled slot re-arms at the new time (the slot
  key includes `start`). Delivery retries (2026-11-01, §10.49): the original
  one-shot push is exactly what strands a toast when a device defers it past
  delivery — power-saver/doze holds pushes for hours, a background-frozen
  browser context indefinitely (hit live 2026-10-29 and 2026-11-01) — so the
  sweep re-sends finished slots' retracts on doubling backoff (5min → hourly
  ceiling) inside a 24h window; each copy carries TTL 1h (a queued stale copy
  dies of age before the next retry lands) and urgency high (a fresh retract
  closes a toast that is lying right now, worth a device wake). Marks carry
  `retractedAt` (first attempt, window anchor) plus `retractTriedAt` /
  `retractAttempts` (backoff anchor); legacy marks read as one attempt made.
  Beyond the window the mark goes quiet — a context unreachable for a full
  day is one the liveness TTL evicts anyway, and its toast is a manual swipe.
  In-app control of the behavior arrives with app settings.
- **Done action button** (2026-10-23): reminder toasts carry one action
  button, **Done** — `actions` on `showNotification`, rendered by Firefox ≥152
  (Safari never renders actions; the toast degrades to tap-to-open, which
  keeps working, and Chrome-family shows up to 2 but tada ships one). Tapping
  it completes the item **from inside the service worker**: `notificationclick`
  replays the app's own `POST /cmd {"op":"done","args":{ref}}` bridge — the
  same-origin POST carries the session cookie, and the payload's ready-made
  `ref` (serve computes it once per slot: the uid for items, done's
  `<uid>@<start>` materialize form for series occurrences) means the worker
  never parses the tag format. Any definite HTTP answer closes the toast —
  404/409 mean it was already finished or gone, stale in exactly the way the
  auto-retract exists for — while a network-level failure (offline, or the
  §10.36 dead-session 302 surfacing as a TypeError) keeps the toast and falls
  back to opening the app, where the login-redirect recovery can take over.
  The toast is closed after the fetch, not before: a failed tap never
  silently swallows a still-actionable reminder. On success the normal
  machinery takes over — the next sweep retracts the reminder on every other
  device. Defer was considered and deliberately deferred (decide on a live
  case; it needs a server-facing op to be reliable across devices).
- **Liveness TTL** (2026-10-26): a subscription is kept only while its context
  keeps checking in — every app load (and a daily beat while a page stays
  open) POSTs `/push/heartbeat {endpoint}`, stamping `lastLive` on the stored
  subscription; the sweep unsubscribes anything with **zero liveness for 7
  days**. Delivery success deliberately does **not** refresh liveness: a
  context that receives pushes but is never opened (a second browser on one
  phone, an orphaned profile) is exactly the dead weight this evicts — each
  stale context is a duplicate toast on some device and a push sent to
  nobody. Check-ins are minute-precision (repeat beats in the same minute
  don't rewrite the file); pre-liveness rows are stamped, not evicted, on
  first sweep, so a deploy starts every existing clock fresh. If the server
  answers `known:false` (evicted, or pruned as dead), the client
  re-registers the full subscription on the spot — a context that just
  proved it's alive by loading. A context evicted while its tray still holds
  a reminder loses the auto-retract for that toast (accepted: an unused
  context is the user's to reopen, which re-subscribes it).
- **Foreground tray reconciliation** (2026-11-01, §10.50): push delivery is
  best-effort — OEM battery management can hold a retract past its TTL or
  drop it outright, and the §10.49 retry window narrows but cannot close
  that — so the page closes the gap whenever it runs: on load and on every
  return to visibility it enumerates its context's toasts
  (`getNotifications()`), POSTs the tags to `/notify/stale`, and closes
  those the server answers stale — the sweep's own `finished` predicate,
  plus any tag the server holds no fired mark for (never fired here, or
  pruned: a toast the server cannot vouch for is not one it can keep true).
  Stateless by design — the tray is the client-side queue, the server is
  the truth, the op is read-only (the sweep owns every state write), and a
  context the pushes never reached reconciles on its first load like any
  other. Manual swipe stays the final authority beyond that (the tray is
  the user's).
- **A virtual occurrence the series no longer generates is stale** (2026-11-02,
  §10.51): the §10.50 predicate assumed occurrences never move — true for
  materialized ones (frozen on disk), false for virtual ones, which exist only
  while the template's anchor + rule generate them. The TickTick sync moving a
  series anchor past a fired-but-undone time (2026-11-02 Check attendance: the
  anchor jumped a week at 09:27, twenty minutes after the 08:51 reminder
  fired virtual) silently un-generated the slot — no materialized occurrence
  existed to resolve done, the predicate read it as still-live, and neither
  the retract sweep nor the tray reconciliation would ever claim it. The
  series branch now resolves a not-materialized slot against the same
  expansion the reminder firing uses: the template no longer generating the
  fired start makes the slot stale (an anchor shift that still covers that
  start keeps the toast). `/notify/stale` also gained its one journal line —
  the reconciliation lane was invisible in the 2026-11-02 forensics. And the
  line earned its keep at once: the day's first phone open after the deploy
  (17:26 heartbeat) never reached the endpoint at all — the §10.50 page
  skipped the ask whenever enumeration came back empty, silently. The ask
  is now unconditional and carries a diag (registration seen, enumeration
  size, enumeration error) into the same journal line, so the client lane's
  next silent failure names itself.
- **The baked Access login follows Cloudflare's moved login flow** (2026-11-03,
  §10.52): Cloudflare changed the Access login architecture out from under
  sw v3–v8's baked URL. The kid-only team-domain login — verified to render
  since v3 — began answering `302 → https://tada.ngjunsiang.me/`, so the
  dead-session synthetic redirect looped / → login → / → … until Chrome
  gave up (`ERR_TOO_MANY_REDIRECTS`, found live on the desktop, **with v8
  installed** — the v8 pass-through was powerless because the loop lives
  entirely inside the baked redirect target, never in a hop the SW
  intercepts). The meta JWT that still renders the team form is a 5-minute
  token, unbakeable; the completion hop moved with the flow (set_authorized
  now 404s, /cdn-cgi/access/authorized exists — the prefix pass-through
  covers either). The login UI now serves from the APP domain:
  `/cdn-cgi/access/login/<host>` renders 200 credentialless (the edge fills
  meta itself there), so v9 re-bakes ACCESS_LOGIN/ACCESS_LOGIN_URL to that
  same-origin form — it lands as a real page, rides the /cdn-cgi/*
  pass-through, and the round-trip completes natively. The session.test
  regex pins the app-domain shape.
- Server device state (`vapid.json`, `subscriptions.json`, `state.json` under
  `<root>/notify/`) is deliberately **not** item data: it never enters the
  dispatcher or snapshots, and dead subscriptions (404/410) are auto-dropped.

## 7. Views

The primary surface is a **vertical timeline**: one scroller, where scroll
position *is* time. It replaced the earlier day-columns design (§10.19); the
views below describe the shipped UI.

### 7.1 Timeline (primary)

- The rail reads, top to bottom: past days (done entries only) → the **now
  divider** → the floating frame ("afloat", §7.2) → future days (scheduled
  items, occurrences, and deferred items on their date) → the window edge.
  Today renders on **both sides** of the frame: its done entries above, its
  remaining undone schedule below.
- Opening position: the user's last scroll spot for the day (position memory,
  §10.22), else the now-line centered. The now-pill (below) is the only
  jump-to-now control.
- Each day is a group with a left gutter (76px desktop / 58px phone): a sticky
  **day label** — date first, relative names bracketed on the near days
  ("Wed 14 (Today)", "Thu 15 (Tomorrow)", plain "Fri 16" beyond; month appears
  when leaving the month) — and a per-item hh:mm above each card. Clicking the
  label collapses the day; a collapsed day with content shows a count chip.
- Cards are kind-coded: task (blue), event (green, dot marker), occurrence
  (amber dashed ↻, resolves to its series on click; §10.54: task occurrences
  carry a checkbox — checking materializes the occurrence via its done form);
  done renders as a dashed
  ghost with its completion time in the gutter; cancelled items are excluded
  from the below-frame rail (resolved — reachable via review/search). Task
  cards carry a checkbox; scheduled task cards carry an always-visible
  **↩ unschedule** (slot silently cleared, §10.16). Click opens the item card
  (§7.5). Rows also carry muted non-interactive **chain glyphs** (§10.32): ↳
  when the item followed on from another, ⤷n when it has n follow-ons (done
  rows show the count only — snapshot entries carry no link fields).
- Drag-to-schedule: a floating title drags onto any future day (schedules at
  the item's previous time, else 09:00); a scheduled task drags back onto the
  frame to unschedule. Drop targets highlight.
- Items with `appearAfter` render only from that date onwards, even if their
  `start` is further out. A deferred floating item — no `start` — renders on
  its `appearAfter` day as a distinct row, visually separated from scheduled
  items: no time in the gutter, a muted card marked "deferred — surfaces
  today" (checkbox and chain glyphs intact); clicking opens the item card.
  The future timeline is where items live when they should not clutter the
  frame — defer parks an item there without making it invisible (§10.33).
- **Sticky day header:** the label and a per-day **+** pin while the day's
  cards scroll beneath them (scrim + blur keeps them legible). The + opens an
  inline add form **in the header slot itself** — time + title, controls on the
  same 26px grid — so opening it shifts nothing below (§10.20).
- **Window bounds:** opens 7 days back / 10 ahead; `↑ older` / `↓ later` pills
  extend by a week / ten days, hard-capped at ±35 days. This bound is
  deliberate — no infinite scroll (§10.21).
- **Now-pill:** once the now-line is ≥30% of the viewport past an edge, a
  floating "▲ now" / "▼ now" pill appears — **top edge pointing up when
  browsing the future** (on phone, fixed just below the pinned topbar via
  `--topbar-h`), bottom edge when in the past. The boundary it measures
  against is the viewport on phone (the page scrolls — the scroller's rect
  moves with it and could never see the line cross an edge) and the scroller
  box on desktop. Click re-centers; it replaced the topbar ⊙ now button
  (§10.28).
- Phone (≤720px): the page itself scrolls (no nested scroller), tighter gutter,
  card text one step larger.

### 7.2 Floating frame (afloat)

- Rendered once, anchored at the center of the rail between done and future —
  the backlog literally sits at the user's hand.
- Ordering: focus items first, then newest-first — a new add lands right under
  the input and pushes the stack down.
- The frame header carries the name, a count chip, and (while dragging) a
  "drop to pull back afloat" hint. An add form sits at the top — it spans the
  full frame width, and inline `#tag` tokens are lifted out of the typed title
  into real tags (the per-day + form parses them too; §10.29). A hint bar at
  the foot explains the drag semantics.
- Rows are single-line cards: done ✓, title (drag onto a day to schedule),
  notes glyph, ★ focus; tags render under the title. Clicking a row opens the
  item card (§7.5) — the frame holds **no** scheduling controls of its own
  (§10.18: the card is the single action surface).
- Deferred items are hidden from the frame until their date; they render on
  that day in the future timeline instead (§7.1, §10.33).

### 7.3 Review

- On wide screens (≥901px) review opens in the **right side panel**: a small
  stack where review can sit under an item detail card; Escape pops one level.
  Below 901px review becomes a full-screen sheet (the item card stays a modal).
- Content defaults to today: **on this day** (per event: "didn't happen" /
  move-to-time), **floated after midnight** (per auto-floated task: move box),
  **done this day**. Outcomes are words, not just colors; section counts are
  chips.

### 7.4 Search

- Inline topbar field on the single topbar row — it flexes with the window
  (no second row at any width, §10.28); results open in a dropdown **on
  typing** (not on focus), grouped items / series / snapshots with counts,
  capped at 100 hits.
- A hit opens the item card; "view day" jumps the timeline to the hit's day,
  widening the window if needed (toast if beyond the ±35-day cap).

### 7.5 Item card (unified detail dialog)

- **One card per item, reachable from anywhere** (frame rows, timeline cards,
  search hits, occurrences): metadata (kind/status chips, scheduled slot,
  created/updated/zone, recoveries, reschedule log, notes) plus all actions.
  There are no other action cards — no overflow menus, no per-row panels
  (confirmed 2026-10-13).
- Rendered as a modal dialog from anywhere; inside the wide-screen side panel
  it renders with a panel skin (same body, the panel owns the chrome).
- **Schedule section** (editable, non-series tasks only): an unlabeled time ·
  duration row over one **shared day input** with the action buttons side by
  side — no row labels; the pickers' icons and the buttons carry the meaning,
  and the time and date inputs share a width so the two rows read as one grid
  (confirmed 2026-10-23). Prefilled from the item's current slot — a deferred
  item's day input shows its `appearAfter`. A small relative-day caption under
  the input tracks the picked date ("today", "tomorrow", "3 days after"). The
  primary button reads "schedule" for floating items and "reschedule" for
  scheduled ones.
- **Unschedule ↩** (scheduled tasks only): back to the floating frame, slot
  silently cleared, duration kept (§10.16).
- **Defer** (floating tasks only): shares the schedule day input — the defer
  button sits beside schedule and parks the item off the frame until the
  picked date (appear-after); the item shows on that day in the future
  timeline (§10.33). One day input feeding both actions (the button names
  its effect) replaced the separate "defer until" row (confirmed 2026-10-23).
- **Tags row**: tag chips render under the title. On editable items — the
  same freeze as title/notes (§10.26) — each chip carries a remove ×, and a
  compact **+ tag** pill closes the row; opening it swaps in a short input
  with a dropdown of tags already in use (§10.34). Enter picks the
  highlighted suggestion or adds the typed text; ↑/↓ moves the highlight;
  Escape or clicking away collapses back to the pill. Updates land through
  the refetch wave and the chips update in place. Imported items show their
  tags read-only with a "tags sync from ticktick" note (§10.29).
- **Follow-ons section** (§10.32): a "follows" meta row names the item this
  one followed on from (click opens it; a sync-removed predecessor renders a
  muted "(missing item)"), and a follow-ons list rows every item created as a
  result of this one (click opens it). **+ add follow-on** (any item status;
  hidden on series templates) toggles an inline title input — `#tag` tokens
  lift like the add forms, the new item inherits the predecessor's tags, and
  on creation its card opens on top of the stack (Escape unwinds back). The
  link writes to the new item only, so done/cancelled/imported predecessors
  are never touched.
- **Link editing** (§10.35): the "follows" row carries a one-click detach ×
  (reversible by re-linking, so no confirm), an unset link offers "link a
  predecessor…", and the follow-ons section offers "link an existing item…"
  beside the add button. Both attach entries enter **timeline pick mode**:
  the card closes, a persistent banner under the topbar names what to pick
  (with cancel; Escape cancels first), and timeline title-clicks — floating,
  scheduled, deferred, and done rows; occurrence rows excluded (templates) —
  pick the other end. Core validates every attach: self-links, re-links
  (detach first), and circular chains (an ancestor walk) all conflict, and
  the link is tada-native metadata — attach/detach work on successors of any
  status or provenance. Success lands a `linked — X follows Y` toast and
  reopens the initiating card. An undo affordance (inverse-op, 10s window)
  is deferred.
- **Insert between** (§10.53): a linked "follows" row (non-template, live
  predecessor) also carries a quiet "insert between…" button beside the
  detach ×. It swaps the row for the add-follow-on form shape — typed
  `#tag` tokens lift, the created floating item inherits the predecessor's
  tags — and on creation the new item takes over the link: this card's
  follows row re-points to it, and the created card opens on top of the
  stack (Escape unwinds back). Successors of any status qualify; the only
  field written on them is the tada-native `followedFrom`.
- **Remove from frame** (bottom of the card, two-step confirm): this is the
  cancel affordance — it marks the item `cancelled`; nothing is deleted and
  the item stays in history & search (§6.3). Done and cancelled items are
  frozen: no actions. Events are read-only here (they reconcile in review).
  Series templates take the series form of the same rules (§10.54): a
  tada-created template gains **edit** — title/notes plus a **series**
  section (anchor day · time · duration, the rule picker's three presets
  with a live "next occurrences" preview, notify-at-each-occurrence) — and
  **end series**, the template's two-step cancel ("future occurrences stop,
  history stays"). TickTick-derived templates stay read-only with a freeze
  note ("series owned by ticktick — edit it there and sync"); their notify
  Check remains, notify being tada-native metadata.
- The card stays open after a mutate; queries invalidate and the metadata
  live-updates (e.g. schedule → the slot appears, button flips to
  "reschedule", unschedule appears, defer steps aside).

### 7.6 Design language & component library

- `components/ui/tokens.css` documents the design tokens — warm-paper surfaces,
  one amber accent meaning action/scheduling, status colors (good/bad/gold),
  the weekend header iris (`--weekend`, §10.46), kind palettes
  (task/event/occurrence), type & spacing scales, radii, control
  heights (18/26/28), elevation, the floating-overlay family (blur + scrim),
  and the gutter. History recedes via opacity, never new hues.
- **Night theme (§10.45):** tokens.css carries two palettes behind one key —
  `:root` (day paper) and `html[data-theme='night']` (warm charcoal that
  re-points color tokens only; geometry never re-declares, and token mixes
  like the float/scrim washes re-resolve on their own). The language
  survives translation: same hues, banked down; the amber accent lifts to
  stay vivid; saturated fills (accent buttons, done checks, drag ghost) take
  dark ink via `--on-fill`; the toast stays the inverse surface; `color-scheme`
  flips so native controls (date/time pickers, scrollbars) follow. The user
  picks day / night / auto in the topbar (§10.45); auto follows the system's
  `prefers-color-scheme` live. An inline bootstrap in index.html resolves
  the choice BEFORE first paint (no wrong-palette flash); `lib/theme.ts`
  keeps the attribute, the theme-color meta and React current afterwards.
  The choice is device-local (localStorage `tada-theme`) — appearance is not
  item data, so the store never learns it.
- Primitives: `Button` (primary/quiet/danger/ghost × xs/sm/md, square/pill/
  dashed), `Chip` (bordered tones, count bubble, bare tag), `Card` (kind
  variants + done/cancelled/dragging states), `Input`, `Check`, `Tab`.
- **Rule:** views compose primitives; app CSS (`styles.css`) is layout-only —
  no per-feature button/chip/field skins. Extend the library instead
  (confirmed 2026-10-14).

### 7.7 Launcher add view

The PWA's long-press launcher carries one manifest shortcut — **add floating
task** → `/add` (originally `/?add=floating`; moved to a plain path 2026-10-26
during the publishing investigation — the `?add=floating` form still works as
an alias). The app treats that URL as a deep link: the add form opens as a
stackable card (the floating frame's own add form — same `#tag` parsing, same
mutation) over whatever view was current, phone-modal or side-panel by width,
input focused. Adding pops back to the underlying view; cancelling (×) does
the same without posting. Opening when the view is already up is a no-op — no
second card, the draft untouched. The URL is sent back to `/` right after
handling so reload/back never re-triggers the view (built 2026-10-23).

**Publishing postscript (2026-10-26):** getting the shortcut to actually
appear on the Android launcher took a three-day hunt with two stacked root
causes, both fixed. (1) **The WebAPK pipeline fetches credentialless** —
Chrome's installability check, the mint's manifest/icon fetches, and
(evidently) per-shortcut validation all reject anything behind the Access
gate, so `/add` joined `/manifest.webmanifest` + `/icons/*` as a third public
destination on the "tada pwa install assets" Access app (an anonymous `/add`
serves the bare shell, which the §10.36 login-redirect immediately bounces).
(2) **sw.js v3's `cacheFirst` matched caches in creation order**, so the
install-day precache entry kept beating the background-refreshed runtime
copy — the phone's profile had precached the manifest *minutes before the
shortcut existed* and was served that stale manifest for three days, which
starved the WebAPK pipeline of the shortcut. v4 matches the runtime cache
first and bumps VERSION to clear poisoned precaches. Along the way: v1
(`launch_handler` removal) and v2 (query-string removal) were red herrings —
the control PWA ships the same `launch_handler` (restored) — and the shape
convergence (dedicated 96×96 icon, `description`, `short_name` = name) was
kept as harmless alignment with the proven-working control. Verified baked
in the shell (`res/xml/shortcuts.xml` + `shortcut_1_icon.png`, adb-pulled)
and published (`dumpsys shortcut`) 2026-10-26.

**Share target (2026-10-26):** the same add view is also the Android share
target — the manifest `share_target` GETs `/add?text=…` (§10.43), so a share
from any app opens the card with the text prefilled. The §10.39 no-op rule
keeps holding for bare launcher re-taps (draft untouched); a share landing
while the card is open swaps the draft to the shared text.

### 7.8 Item URLs

Every item has carried a UUIDv7 uid since v0.1; since 2026-10-26 that uid is
also its address. The canonical path **`/i/<uid>`** — relative, or absolute
as origin + path (e.g. `https://tada.ngjunsiang.me/i/<uid>`) — opens the app
with that item's detail card over whatever view was current. Any item is
addressable: floating, scheduled, deferred, done, cancelled, or a series
template. The ref slot resolves exactly like the `show` op (full uid,
unambiguous prefix, or a `<uid>@<start>` occurrence form, which lands on the
template), so a resolution failure surfaces inside the card, never as a
broken app. Handling rides the §7.7 deep-link machinery at startup: the URL
is read once, the card opens, and the address is sent back to `/` — the URL
is a *reference* (paste it into notes, share it, open it on another device),
not app state, so reload/back never re-trigger. The detail card's uid row
carries **copy link**: one tap puts the absolute URL on the clipboard with a
"link copied" toast; a missing or denied clipboard says so instead of failing
silently. Serving needed nothing — serve's extension-less SPA fallback and
the service worker's network-first navigation already answer `/i/<uid>`. The
CLI keeps referencing items by uid.

## 8. CLI

> **RETIRED 2026-12-17** — the CLI was removed with the tada backend;
> MemoGarden Core is the write-truth. This section is kept as history.

Same store, no server required. Machine-readable output via `--json`; stable
exit codes. This is also the agent-assisted migration path (see §10).

```
tada add [--kind task|event] [--start …] [--duration …] [--tag …] [--defer …] [--notify] [--after <uid>] [--rrule <rule>] [--adopt <uid>] "title"
                            # --after: create as a follow-on of the item (§10.32)
                            # --rrule: create a series template instead (§5.2/§10.54)
                            # --adopt (with --rrule): the item becomes the series' first occurrence (§10.55)
tada list [--floating | --day YYYY-MM-DD | --all] [--tag …] [--json]
tada show <uid> [--json]
tada done <uid>              # completes a task, writes snapshot entry
tada done <uid>@<start>      # materializes + completes a series occurrence (§5.2)
tada edit <uid> [--title …] [--notes …] [--rrule <rule>] [--start …] [--duration …]
                            # items: title/notes only; tada-created series: all fields (§10.54)
tada cancel <uid>            # items leave a snapshot entry with the decision (§10.57); on a tada-created series template it ends the series (§10.54)
tada schedule <uid> <when> [--duration …]
tada unschedule <uid>         # tasks only: back to the frame, slot silently cleared
tada defer <uid> <date>
tada focus <uid> [--on|--off]
tada notify <uid> [--on|--off]  # toggle the start-time notification (scheduled items and series, §10.54)
tada tag <uid> add|remove <tag>
tada link <uid> <uid>…       # bidirectional plain refs
tada followon <uid> --after <pred> | --insert <title> | --detach   # attach/insert/detach the chain-of-events link (§10.35/§10.53)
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
| `web` | Vite + React + TanStack Query; dnd-kit for drag-to-schedule. |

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
generic command endpoint over the dispatcher. No state, no logic, no database —
except two deliberate pieces: the §6.5 reminder sweep and its `/push/*`
device routes (`GET /push/vapid`, `POST /push/subscribe`, `POST
/push/unsubscribe`), which keep their own state under `<root>/notify/`;
and `POST /sync/ticktick`, a manual trigger that spawns
`scripts/sync-ticktick.mjs` — the same script as the scheduled run, one sync
implementation (in-flight runs answer 409; 120s ceiling; counts/warnings come
back as JSON; the script refreshes the read cache itself via `POST /reload`;
each run journals one line — `ticktick-sync <status> <ms>` plus its non-zero
counts — the manual lane's only trace of when a pull landed, §10 row 25,
built 2026-11-07); and `GET /events` (§10.68, 2026-11-29), the SSE live-sync
stream — revision lines broadcast on real store writes (`CachedStore.writes`),
one 30s comment ping per stream, no payloads and no state beyond the open
responses.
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
| 7 | Snapshots | Resolved items only — done + cancelled (cancelled since §10.57), immutable |
| 8 | References | Plain links in v1 |
| 9 | Floating frame | Always visible, anchored at the timeline's center (§7.2) |
| 10 | Review trigger | Manual, any day + optional configurable evening prompt |
| 11 | v1 extras | Search, tags. ~~No notifications~~ — **superseded by 24** |
| 12 | Migration | Agent-assisted, driven through the CLI |
| 13 | Stack | TypeScript monorepo: shared `core`, React web, thin command adapters |
| 14 | Backend path | JSON `FileStore` in v1; `MemoGardenStore` adapter when memogarden is ready |
| 15 | Migration source | TickTick; full export kept at `reference/ticktick-20261010T2233/` (format decoded in its README), import driven through the CLI |
| 16 | Unschedule | Manual pull-back to the frame: tasks only, slot **silently** cleared (no recovery marker), duration kept (confirmed 2026-10-13); web affordance = always-visible ↩ on task blocks, not hover-gated, not in the dialog |
| 17 | ~~Multi-day view~~ | **Superseded by 19** — the day-columns view (1–3 columns, `1d/2d/3d` toggle) was removed with the vertical-timeline adoption; the timeline is single-column |
| 18 | Item actions | Single surface: the item card (§7.5) holds schedule/unschedule/defer/remove; frame rows carry only done/focus; no overflow menus or per-row panels (confirmed 2026-10-13, superseding the same-day row-panel experiment) |
| 19 | Primary view | **Vertical timeline** — one scroll where position is time: done days above the now divider, the floating frame anchored at center, future days below; replaces the day-columns view (confirmed 2026-10-13 exploration, user: "I like this UX much more"; merged to main 2026-10-14) |
| 20 | Sticky header add | Each future day carries a **+** in its sticky header; the add form opens **in the header slot itself** (time + title on the same 26px control grid) — opening it shifts nothing below, measured 0px (confirmed 2026-10-13) |
| 21 | Timeline window | Deliberate rendering bound: `↑ older` / `↓ later` pills extend the window, hard cap ±35 days; **no infinite scroll** (ruled 2026-10-13) |
| 22 | Opening position | Restore the user's last scroll position for the day (localStorage, stale after midnight); no saved spot or a stale one → center the now-line (confirmed 2026-10-14) |
| 23 | Day labels | Date first, relative name bracketed on near days — "Wed 14 (Today)", "Thu 15 (Tomorrow)", "Tue 13 (Yesterday)"; plain "Fri 16" beyond (confirmed 2026-10-14) |
| 24 | Notifications | Start-time only (`notify: true` ≙ TickTick `TRIGGER:PT0S`; no offsets). Web Push via VAPID, sweep in serve (20s cadence, 15m grace, at-most-once per slot via `notify/state.json`); series fire per virtual occurrence; device state server-side under `<root>/notify/`, not in the dispatcher (built 2026-10-14; requested as the TickTick-replacement milestone) |
| 25 | Manual TickTick sync | Topbar **⟳ ticktick** button → `POST /sync/ticktick` (§9.3) spawns `scripts/sync-ticktick.mjs` — the same script as the scheduled run, never a reimplementation; toast reports counts + first warning (built 2026-10-14; replaces the by-hand `node scripts/…` invocation). Each run journals one line — `ticktick-sync <status> <ms>` plus non-zero counts (`(no changes)` when the pull was a no-op, `(no summary line)` when counts couldn't be parsed; failures log the reason) — until 2026-11-07 the manual lane was the only journal-blind write and forensics could pin a landing only via the item's `updatedAt` (the 11-07 NTUC case) |
| 26 | Provenance & editability | `ItemSchema.source: 'ticktick'` (absent = created in tada). Imported items + occurrences of imported series are frozen: no title/notes edits (TickTick is master; the sync mirror would overwrite tada-side edits anyway) — the card shows a "from ticktick" chip instead of an edit button. Tada-created open items get an **edit** button → inline title/notes form (dispatcher `edit` op, empty notes clears). Done/cancelled items stay frozen outright (confirmed 2026-10-16; backfilled via `scripts/backfill-source.mjs`). Timeline rows mark imported items with a muted ⟳ ("synced from ticktick") on afloat + scheduled cards; virtual occurrence rows lean on their ↻ (all series are TickTick-derived today) and done rows stay unmarked — snapshot history carries no `source` and is ~all imported |
| 27 | Series completion reconciliation | The sync pull matches an unmapped completion (TickTick mints a per-instance id) to a mapped series template by exact title, then to tada's own record of that day: already-done → map only (`deduped` count); open occurrence → completed with master's timestamp; virtual occurrence that day (±1d, exact day preferred) → materialized as done; nothing → standalone archive. Fixes the 2026-10-13 double-filed occurrences (built 2026-10-16) |
| 28 | One-row topbar & now-pill direction | The topbar is a single row at every width — brand · ⟳ ticktick | search (flexes via `minmax(0,1fr)`, capped 480px) | review — the search never wraps to a second row, and the topbar ⊙ now button is gone (the now-pill supersedes it: it exists exactly while now is off-screen, and opening centers on it anyway). Pill fix (2026-10-16): on phone the show/hide decision measured the now-line against the scroller's rect, which moves *with* the page — scroll-invariant, so the pill froze on "▼ now" at the bottom; it now measures against the viewport top, and the future state pins fixed just below the pinned topbar (▲), past state at the bottom (▼). Guarded by stand-in tests — `nowPillFor` unit tests + source/CSS invariants — while browser e2e still owns real sticky geometry (confirmed 2026-10-16). Phone amendment (§10.47): below 720px search leaves the row for the ☰ sheet — there the row is button-only (brand · buttons | review · ☰) |
| 29 | Tag editing in the web | Tags were v0.1 core/CLI-only (the web only displayed them). Now: inline `#tag` tokens on **both add forms** (afloat + per-day +) are lifted out of the typed title into real tags — a `#` counts at a word boundary only, case is kept as typed, duplicates collapse, and a tags-only input keeps the add button disabled. The item card edits tags via the dispatcher `tag` op: remove × per chip + "add tag…" input, feedback via the refetch wave (no toast). The freeze extends to tags: the core `tag` op conflicts on `source: 'ticktick'` — imported items' tags are master-owned there (the sync re-stamps them on every run), same rule as title/notes (§10.26); the card shows imported tags read-only with a "tags sync from ticktick" note (confirmed 2026-10-17) |
| 30 | Auto-retract notifications | Reminder pushes were fire-and-forget — an item completed after its reminder fired (usually via a TickTick sync) left the tray entry until manual dismissal. The §6.5 sweep now also retracts: a fired slot whose item has since finished (done/cancelled, or the file vanished) gets one silent `{type:'retract'}` push (TTL 24h) and the service worker closes matching tray entries by tag — no visible flash. Series slots resolve against their materialized occurrence; a deleted template retracts outright. Same state.json (`retractedAt` marks), same at-most-once posture; legacy plain-string marks normalize on read. Scope is done/cancelled/deleted only (a rescheduled item's old slot stays); in-app control comes with app settings (confirmed 2026-10-17) |
| 31 | Notes: interpret markdown escapes pull-side | TickTick note fields are Markdown **source** — its app renders `\(` as `(`, so a WhatsApp paste carrying LaTeX-style `\(…\)` delimiters displays clean in TickTick but showed the raw backslashes in tada's plain-text notes (exactly 2 of 10,237 store items, both synced 2026-10-17 — see the issue archive). The sync now unescapes markdown punctuation escapes in `desc`/`content`/checklist bullets on pull (`notesOf`), so the store holds what TickTick displays. **Going forward only** — existing rows stay as imported (user decision; both affected items are done history). tada never writes notes back, so no master-wins conflict |
| 32 | Follow-on items (chain of events) | An item can be created **as the result of another item** — a semantic chain-of-events link, deliberately not parent-child and not a blocking dependency. Model: `ItemSchema.followedFrom: Uid` carried by the new item only (the `recurrenceOf` pattern, §5.2) — the predecessor is never written, so done/cancelled/imported freeze rules hold untouched, and the reverse direction ("its follow-ons") is computed by scanning, never stored. Creation: from any item's card (**+ add follow-on**, hidden on series templates — they never "happen"; any status accepted) or `tada add --after <uid>`; the new item starts afloat and **inherits the predecessor's tags** (typed `#tags` merge in, deduped); on creation its card opens on top of the stack (Escape unwinds back). Browsing: the card gains a "follows" meta row (click opens the predecessor; sync-removed links render a muted "(missing item)") + a follow-ons list, and timeline rows carry muted chain glyphs (↳ / ⤷n; done rows count-only) backed by the `chains` op — one scan returning uid→count, one shared query. Single predecessor per follow-on (fan-out allowed, no fan-in); links are set at creation only — no attach/detach (confirmed 2026-10-20) |
| 33 | Deferred items render on the timeline | **All items must be accessible.** The future timeline is where items live when they should not clutter the floating frame — so `defer` parks an item on its `appearAfter` day in the timeline instead of making it invisible: the item renders in that day's group as a distinct undated row (no time in the gutter, muted card marked "deferred — surfaces today"), never inside the scheduled list; from the date onwards it floats as usual. Search and the item card reach any item regardless of defer state. Supersedes the earlier "hidden from frame *and* timeline" semantics, which left deferred items fully invisible until their date (reported 2026-10-21: an item deferred to 5 Nov was nowhere in the UI; spec corrected same day, build pending) |
| 34 | Tag affordances: pill + picker | The item card's always-visible full-width "add tag…" input took more room than a tag ever needs and gave no hint where typed tags would land — replaced by a compact **+ tag** pill at the end of the tags row (1Password's tags pattern); opening it swaps in a short input plus a dropdown of tags already in use, backed by a new dispatcher `tags` op (one scan over live items + templates → tag→count, like `chains`; snapshots skipped). Suggestions exclude the item's own tags, rank exact > prefix > substring then most-used first, cap at 8; Enter picks the highlighted suggestion or adds free text (a "no tags match — enter adds it" hint covers the miss case), ↑/↓ moves, Escape/click-away collapses. The scan is fetched only while a picker is open; every mutation's refetch wave keeps it current (reported 2026-10-21, built same day) |
| 35 | Link editing: attach/detach after creation | Follow-on links stopped being create-time-only. A dedicated `followon` op (core, CLI `tada followon <uid> --after <pred> | --detach`, `/cmd`) writes **the successor only** and is deliberately looser than `resolveEditable`: the chain link is tada-native metadata TickTick doesn't have, so done/cancelled/imported successors are linkable — templates are not, on either end. Validation: self-links and re-links (`already follows X — detach first`) conflict, same-link attach and linkless detach are idempotent no-ops, and **circular chains are impossible** — an ancestor walk from the candidate predecessor conflicts if it reaches the successor (the walk that creation made unnecessary). In the card: a one-click detach × on the "follows" row (also the dangling-link cleanup; no confirm — re-linking is cheap), "link a predecessor…" when unset, and "link an existing item…" in the follow-ons section. Both attach entries enter **timeline pick mode** (user-directed design): the card closes, a persistent banner under the topbar names what to pick (cancel button + Escape-first), and title-clicks on floating/scheduled/deferred/done rows pick the link's other end — occurrence rows excluded (templates); and the mode is **read-only** (built same day after the user misclicked a checkbox mid-pick): check, ★ focus, unschedule ↩, and drag all go inert on pickable cards — only title-clicks act. Success: `linked — X follows Y` toast, the initiating card reopens. Undo (inverse-op attach/detach with a 10s actionable toast — no audit trail needed, the toast component is the real work) deliberately deferred (confirmed 2026-10-21) |
| 36 | Dead Access session: detect + reach the login | The PWA lives behind Cloudflare Access, and an expired session was invisible and inescapable: every same-origin fetch 302s to the cross-origin login host and dies as `TypeError: Failed to fetch` (CORS), while the service worker's network-first navigation caught the same redirect and served the **cached shell** — a fully drawn, data-less app with red error lines and no path to re-authenticate (user had to re-auth in a browser tab; cookies are shared, but the trap cost a support round-trip). Two-sided fix (2026-10-21). **App:** when a fetch dies at the network level, the API layer probes `/health` with `redirect:'manual'` — an opaqueredirect (status 0) is the auth signature, a thrown probe means genuinely offline and keeps the plain error. Dead ⇒ a persistent red **session expired — log in** banner + one loop-guarded auto-redirect **straight to the Access login URL** (60s sessionStorage guard; a second detection inside the window shows only the banner, so no reload loop). **Service worker (v1→v3):** the navigation handler probes with `redirect:'manual'` and, on the auth signature, answers with a **synthetic redirect** — `respondWith(Response.redirect(ACCESS_LOGIN, 302))` — which the browser follows natively to the login page. (v2's design — throw + `passThroughOnException()` — proved a no-op in Chromium: the rejected `respondWith` shows a bare `net::ERR_FAILED` page instead of navigating; verified against a mock Access edge 2026-10-22, and the synthetic redirect verified in the same rig.) The login URL (`<team>.cloudflareaccess.com/cdn-cgi/access/login/<host>?kid=…&redirect_url=…`) is stable per Access application and baked into both `sw.js` and `session.ts` (keep in sync; the opaque redirect's Location header is unreadable from JS, but `curl -sI https://tada.ngjunsiang.me/health` reveals it). Localhost/dev (no Access) probes return 200 ⇒ behavior unchanged. A device already trapped on an old SW can fetch nothing while the session is dead — `sw.js` itself is behind the gate — so the one-time unblock is re-authing in a normal browser tab (cookies shared), after which every load converges on the newest code. `scripts/mock-access-edge.mjs` stands in for the Access edge when e2e-testing future SW changes. **v8 (2026-10-30, first natural expiry under v3+):** a completed login does not land on `/` — Access first bounces to the app-domain `/cdn-cgi/access/set_authorized` (Set-Cookie + 302), a navigation inside the SW's scope; intercepting it made the completion redirect indistinguishable from the dead-session signature, so the worker re-bounced to the login in a loop (live: Chrome `ERR_TOO_MANY_REDIRECTS`), and the fresh cookie could never stick anyway (Set-Cookie on a SW-intercepted opaqueredirect is dropped — the same mechanism the 2026-10-24 Firefox redirect loop likely hit, then misattributed to cookie state; clearing site data worked because it also removed the worker). v8: `/cdn-cgi/*` falls through the fetch handler before any `respondWith` — Access's own endpoints are never app content, the auth round-trip runs natively. Rig gained the `set_authorized` hop + `TADA_ORIGIN` so the full round-trip is e2e-able (red: v7 double-probes the hop and re-bounces; green: v8 lets it land, cookie sticks); `session.test` pins v8 and asserts the pass-through's ordering before the navigate branch. Devices must load the app once per expiry cycle to carry the newest worker — a context still on an old SW that sits past an expiry loops on its next open (unblock: unregister the SW or clear site data, reload) |
| 37 | Auto-retract extended: reschedule / defer / unschedule | The §6.5 auto-retract deliberately stopped at finished items (row 30: "a rescheduled item's old slot stays") — the user then hit exactly that: a deferred item's fired toast lingered on the tray. The sweep's stale test now also retracts a fired slot when the item **moved off the fired time** — rescheduled elsewhere (`start` differs) or pulled back afloat (unschedule clears `start`) — or was **deferred out of sight** (`appearAfter` in the future; a same-day defer surfaces the item today and keeps its toast). Semantics: a tray toast must name a time the item still keeps, on an item currently on screen — retract means "this state is stale", not "this work is gone". The reminder is not lost: the slot key includes `start`, so a rescheduled item re-arms fresh at the new time, and a reschedule inside the 15-minute grace window fires the new slot and retracts the old one in the same pass (no double tray entry). Series slots untouched (occurrences are frozen and never move). Same state.json `retractedAt` marks, same at-most-once posture, no service-worker change (tags close as before). Supersedes row 30's scope note (confirmed 2026-10-22) |
| 38 | Done action button on reminders | Reminder toasts carry one action button — **Done** (TickTick's Complete; Defer considered and deferred, decide on a live case — it needs a server-facing op to be reliable across devices). `sw.js` renders `actions` when the push payload carries a `ref` (serve computes it once per slot: the uid for items, done's `<uid>@<start>` materialize form for series occurrences — the payload uid alone is the template, which done rejects), and `notificationclick` **replays the app's own `/cmd` bridge from inside the worker**: same-origin POST, session cookie rides along. Any definite HTTP answer closes the toast — 404/409 mean already finished/gone, stale in exactly the way the auto-retract (§6.5) exists for, and success lets the next sweep retract the reminder on every other device; only a network-level failure (offline, or the row-36 dead-session 302 as TypeError) keeps the toast and falls back to opening the app, where the login-redirect recovery takes over — closed after the fetch, never before, so a failed tap can't swallow an actionable reminder. Platform: Firefox ≥152 renders actions (first ship mid-2026 — this landed the month before it mattered); Safari never does and the toast degrades to tap-to-open; Chrome caps at 2 buttons. Source-level guards in `sw-done-action.test.ts` stand in for the browser (web tests can't run a real SW handler); live e2e 2026-10-23 proved the render + the done→retract loop against a temp store (confirmed 2026-10-23) |
| 39 | Launcher shortcut: add floating task (§7.7) | The PWA long-press menu gains **add floating task** — a manifest `shortcuts` entry → `/?add=floating` — opening the frame's add form as a stackable card over the current view (modal on phone, side panel on desktop), input focused, `#tag` parsing and the add mutation shared with the inline form; add/cancel pops back, and a second launcher tap while it's open keeps the draft (no second card, no clear). Warm launches ride `launchQueue` with `launch_handler` client-mode `focus-existing` (no reload — the draft survives the tap); cold/navigated launches read the URL directly, and the query is stripped after handling so reload/back never re-triggers. Chromium-only surface (Firefox Android renders no launcher shortcuts; iOS Safari neither). Prerequisite fix same day: Cloudflare Access **bypassed `/manifest.webmanifest` + `/icons/*`** (second Access app, Bypass/Everyone) — Chrome's installability check and Google's WebAPK minting fetch those credentialless, and behind the gate Chrome refused to install tada at all; recorded in `~/sysinfo/SECURITY-INVENTORY.md`. Web tests 112→118; browser e2e on a throwaway store proved open → type → add → pop-back and that plain `/` stays view-free (built 2026-10-23). **Publishing saga follow-up (2026-10-23→26):** the shortcut never surfaced on the user's Chrome WebAPK long-press — install itself was unblocked by the Access fix above, a control PWA (whatpwacando.today) published its shortcuts at install on the same phone/launcher, and a full WebAPK update cycle passed — isolating the fault to tada's manifest. A/B against the one deltas vs the control: variant 1 removed `launch_handler` (inert — member dropped from the manifest), variant 2 moved the shortcut URL to the plain path **`/add`** (serve's SPA fallback answers it; `launchAction` matches the pathname, and the `?add=floating` form remains an alias). Firefox's tab session also broke the same week with a cookie-state redirect loop, unrelated to config (issue archive 2026-10-24). **RESOLVED 2026-10-26 — two stacked root causes, both found by adb-level recon (pulled shell APKs + `dumpsys shortcut` vs a working control):** (1) the WebAPK pipeline fetches **credentialless** and evidently per-shortcut validation failed on the gated `/add` target → `/add` became the **third public destination** on the "tada pwa install assets" Access app (anonymous `/add` serves the bare shell, §10.36-bounced to login; sysinfo inventory amended; a 7-day scoped Cloudflare API token lives at `~/.cloudflared/access-api-token` for such edits); (2) **sw.js v3's `cacheFirst` served the install-day precached manifest forever** (creation-order match beat the refreshed runtime copy) — the phone's profile had precached the pre-shortcut manifest minutes before the shortcut shipped and starved the pipeline for three days; **sw v4** matches the runtime cache first + VERSION bump clears poisoned precaches. Manifest deltas probed along the way (launch_handler removal, query-string removal, icon/description convergence) were red herrings except the convergence, which was kept. Verified baked in the shell and published (`dumpsys shortcut`) on-device 2026-10-26 |
| 40 | Unsubscribe affordance: turn reminders off per device (§6.5) | Until now notifications were enable-only — the 🔔 button vanished once subscribed, so the only off switch was platform-level site-permission blocking, which leaves the server-side subscription orphaned until a sweep prune. The topbar affordance becomes a two-state toggle: subscribed devices show a quiet **🔕** button ("turn off reminders on this device") whose click runs `pushManager.unsubscribe()` then `POST /push/unsubscribe {endpoint}` — browser unsubscribe is the source of truth, a failed server ack is swallowed (the endpoint is dead; the sweep's 404/410 auto-drop cleans it up), and permission stays granted so re-enabling never re-prompts. No confirm dialog: an accidental tap is one tap to undo (the 🔔 button reappears in place). Server side needed nothing — `POST /push/unsubscribe` existed from day one, just unexercised by any client. Context: the 2026-10-24 double-toast report (two browser contexts on one phone each held a subscription; see `.notes/issues/2026-10-24-double-notification-two-contexts.md`) is the platform shape this lets the user prune by context. Web tests 118→128 (+ component states ×6, disablePush lib ×4); live e2e on localhost proved the full enable→🔔→🔕→disable round trip with the subscription leaving `subscriptions.json` (built 2026-10-24) |
| 41 | Item URLs: every item addressable at `/i/<uid>` (§7.8) | The requirement "every item has a uuid and can be referenced by a relative/absolute URL path": the uuid half was already true (uids are UUIDv7 end to end — verified across all 10,301 items + 11 templates in the live store), so the build is addressability. `/i/<uid>` — relative path, or absolute as origin + path — opens the app with that item's detail card over whatever view was current; the ref resolves exactly like `show` (full uuid, unambiguous prefix, `<uid>@<start>` occurrence → its template), and an unresolvable ref surfaces inside the card rather than breaking the app. Startup handling extends the §7.7 launch machinery (`launchAction` gained an item view; item links always arrive as navigations — launchQueue never sees them), and the URL strips back to `/` after handling: same reference-not-state contract as the launcher shortcut. Discoverability rides the card — the uid row gains **copy link** → absolute URL onto the clipboard, "link copied" toast, explicit failure toast when the clipboard is missing or denied. No server or SW change: serve's extension-less SPA fallback and the SW's network-first navigation already answer `/i/<uid>`. Web tests 130→138 (path/alias parsing ×4, `itemPath`/`itemHref` ×1, cold-navigation App test ×1, direct `wireLaunches` wiring test ×1, copy-link ×2); browser verification on the live app (built 2026-10-26) |
| 42 | Subscription liveness TTL: unused contexts age out (§6.5) | Stale subscriptions are silent waste with a loud symptom — every one is a push sent to nobody, and on a shared device a forgotten second context is a duplicate toast (the 2026-10-24 double-notification report). The sweep now runs a **liveness pass** before firing: a subscription lives only while its context keeps checking in (`lastLive` on the stored entry), and zero liveness for **7 days** unsubscribes it (`expired=` in the sweep's journal line). Liveness is **client check-in only** — each app load and a daily beat per open page POST `/push/heartbeat {endpoint}` — because delivery success must not count as life: a context that receives pushes but is never opened is precisely the dead weight this evicts. Deliberate corners: pre-liveness rows are stamped on first sweep (the deploy starts every clock fresh — nobody is evicted on upgrade); check-ins are minute-precision so repeat beats don't churn the file; a `known:false` answer (evicted or pruned) makes the client re-register its full subscription immediately, since a context that just loaded is demonstrably alive; a context evicted while its tray holds a toast loses that toast's auto-retract (accepted — reopening the context re-subscribes it). Consequence worth knowing: a device not opened for a week goes quiet, and its next app load shows the 🔔 button again — one tap, no permission prompt. Adapters tests 39→42 (heartbeat stamp/known/unknown ×1, sweep stamp+evict-before-fire ×1, send-doesn't-refresh ×1); web tests 138→143 (heartbeatPush paths ×4, mount check-in ×1); live e2e: fake-endpoint subscription with a week-old `lastLive` evicted by the deployed sweep, heartbeat stamping verified on a real endpoint (built 2026-10-26) |
| 43 | Android share target: text lands in the add card | tada appears in the Android share sheet: the manifest gains `share_target` — GET `action: /add`, `params: { text: 'text' }` — landing a share on the same deep link the launcher shortcut uses (§7.7), with the shared text prefilled into the add card. **Text-only by decision**: the platform model is three independent optional fields (`{title, text, url}`) with no title-vs-body flag — most Android apps send only `EXTRA_TEXT` (so "title-only" shares don't exist as such; short content arrives as text), `EXTRA_SUBJECT`-derived `title` appears only from well-behaved apps like browsers, and Chrome's own docs warn that URLs ride inside `text` or even `title`. tada items are title-only anyway, so `text` is the payload and `title`/`url` are not declared in the manifest at all. `#tag` parsing applies to shared text as if typed. While the card is open, a share **swaps the draft** in (an explicit new intent beats the old draft); a bare launcher re-tap still preserves it — the seed rides the panel entry and an undefined seed never clobbers (§10.39 idempotence intact). The URL strips back to `/` after handling, same reference-not-state contract. Chromium-only surface (Firefox has no `share_target`; the Firefox install is untouched). Ship mechanics per the §7.7 postscript rules: sw `VERSION` v4→v5 (Rule 2 — the manifest is SW-cached and the WebAPK pipeline consumes the SW-served copy), and the ACTION_SEND intent filter is baked at mint time, so the phone gains the feature on the ~daily WebAPK re-mint (or one `chrome://webapks` Update click); `/add` was already a public Access destination, so no gate change. In-app there is no way to inspect the baked share filter — device truth stays in `chrome://webapks` + `adb shell dumpsys package <webapk-pkg>` (the share-target analog of `dumpsys shortcut`) (built 2026-10-26) |
| 44 | Update banner: "new version deployed" with a reload tap | The one staleness window left in the update story: a deploy landing while the app is **open** leaves the running page on old JS with no signal — ordinary deploys never change `sw.js`, so the worker swaps nothing, and auto-skipWaiting made even worker swaps silent. The app now self-checks, two triggers: on **focus/visibility** it fetches `/` (`cache: 'no-store'`; the SW's fall-through keeps it network-only) and compares the served shell's hashed `/assets/` refs against the running document's — a difference means a newer build is live; and a service-worker **controllerchange** on a page that already had a controller (the first claim is not an update) catches shell-strategy deploys. The notice is the quietest member of the pick-banner family (muted border, z under pick and auth) with **reload** — the user's tap, never automatic, because drafts live in open panels — and a dismiss ×; dismissal is **per build**: a different served build re-notifies (`notifiedBuild` guard), the same one never nags. No polling timers — focus/visibility only; offline fetches and non-shell answers (the dead-session login HTML carries no asset refs) stay silent. Auto-skipWaiting stays (gating activation behind consent would delay SW-level incident fixes on a trapped device, §10.36); `updateViaCache` unnecessary — serve's `no-cache` already revalidates `sw.js` every check. Tests 149→159 (fingerprint compare ×6, controllerchange guard ×2, banner mount/dismiss/reload/per-build-re-notify ×2); browser e2e: live page under a simulated redeploy → focus raised the banner → reload switched to the new bundle → re-focus stayed silent (built 2026-10-26) |

| 45 | Night mode: day / night / auto themes | The design language ships a second palette behind the same tokens (§7.6): `tokens.css` holds the day paper in `:root` and a **night bank** on `html[data-theme='night']` that re-points color tokens only — warm charcoal surfaces (the paper darkens, it doesn't cool), warm off-white ink, the amber accent lifted to stay vivid on charcoal, kind palettes banked down a step, the toast still the inverse surface, shadows read stronger; geometry never re-declares and token mixes (`--float-bg`, `--scrim`, `--ring`) re-resolve on their own. Three hardcoded colors that predated the split became tokens so night could retune them: `--on-fill` (white ink on accent/check fills in day, dark ink in night) and `--overlay` (the modal scrim). `color-scheme` flips with the palette so native controls (date/time pickers, scrollbars) follow. The user's choice — **day / night / auto** — lives in one quiet topbar button that cycles with the current state as its glyph (☀ / ☾ / ◐); auto follows the system's `prefers-color-scheme` **live** (matchMedia change listener re-resolves; explicit picks hold against system flips). The choice persists per device in localStorage (`tada-theme`) — appearance is not item data, the store never learns it. index.html carries a byte-tight inline bootstrap that makes the same resolution **before first paint**, so no wrong-palette flash on load; `lib/theme.ts` owns everything afterwards (React via a `useSyncExternalStore` store lazily seeded from storage, DOM via `data-theme`, OS chrome via the theme-color meta: amber in day unchanged, panel-charcoal in night). Ship mechanics per the §7.7 rules: the shell HTML changed, so sw `VERSION` v5→v6 (Rule 2 — precache is shell content even though navigations are network-first). Web tests 159→168 (resolution/auto-flip/explicit-hold/corrupt-fallback/denied-storage ×5, toggle cycle + write-through ×2, bootstrap source guards ×2); browser e2e on the deployed build: day→night→auto cycling, palette swap verified in-page, auto follows emulated system flips, no-flash bootstrap present in the served shell (built 2026-10-29) |

| 46 | Weekend day headers: a distinct hue, not red | Day headers were one muted ink with amber reserved for today; the user asked for weekends to read at a glance **in a different colour, explicitly not red** — red already means cancel/now in tada's language (§7.6), and it's the classic calendar "Sunday" on top of that. A new token `--weekend` — iris `#6d55b0` on the day paper, lifted lavender `#b7a6ec` in the night bank (§10.45's two palettes behind one key) — is the palette's one decorative hue and collides with no existing meaning (amber=action/today, green=done, gold=focus; the blues/teals live in kind washes). It colours the **day name only**: `isWeekend` (Sat/Sun by the same UTC parse the label's `weekday()` uses) puts `is-weekend` on the day section, the caret stays muted (hover still flips it, same as today's header), and the `.is-today` rule sits **after** the weekend rule in the cascade so a weekend today still anchors in accent. Pure presentation — label text, collapse, count chips, per-day add all untouched; no server or SW change (hashed assets + network-first navigations carry the deploy; §10.44's banner tells open tabs). Ride-along: the month-boundary `dayLabel` test failure noted at §10.45 was a stale regex (the far day's month is legitimate) — fixed, suite green. Web tests 168→170 (`isWeekend` Sat/Sun/Fri/Mon ×1, every rendered section's class cross-checked against raw `Date` dow ×1); browser e2e on the deployed build (built 2026-10-29) |

| 47 | Phone hamburger menu: search leaves the topbar below 720px | The phone topbar had grown crowded — brand + 🔔 reminders + ⟳ ticktick + theme + search + review pinch into one row, and the search column (the only shrinker, §10.28's `minmax(0,1fr)`) collapses to a stub ("searc…") whose dropdown is a sliver. Below 720px (the phone breakpoint, the same one as the CSS block) search now lives in a **☰ hamburger sheet**: a square button after the review tab opens a full-width panel pinned just below the bar (`position: fixed; top: var(--topbar-h)` — the App ResizeObserver's number — scrollable within `100dvh`), holding the same `SearchBar` in a new `sheet` skin: field focused on open, results flow in place under it (no nested dropdown — `search-drop--sheet` is static), the hit **title takes a full line** with source/when/"view day" wrapping beneath (the bar skin's one-line rows starve a title to a few characters at 412px), and long unbreakable tokens (order numbers) wrap via `overflow-wrap: anywhere` on the shared `.hit-title` (a latent bar-skin overflow, fixed at the source). Closing: committing to a hit (detail opens / "view day" jumps the timeline through the existing `goDay` nonce), click-outside, a second ☰ tap, or Escape (two-step, like the bar skin: empties the field first). Above 720px nothing changes — §10.28's one-row shape stays the desktop truth; the sheet renders only under App's 720px `matchMedia`, and crossing the breakpoint unmounts it. The bar-skin selectors moved to direct-child scope (`.topbar > .searchbar`) because the sheet is a DOM descendant of `.topbar` and must not inherit the bar track sizing. No server, SW or manifest change (hashed assets + network-first navigations carry the deploy; §10.44's banner tells open tabs). Web tests 170→178 (behavior: phone/wide rendering, open/close paths incl. breakpoint-crossing unmount, live results + commit-to-hit, two-step Escape; CSS invariants: pinned-below-bar via `--topbar-h`, static sheet results, bar dropdown kept); browser e2e on the dev build at 412px, day + night (built 2026-10-29) |
| 48 | Reminder body-tap opens the item | Tapping a reminder toast outside the Done button ran `openOrFocusApp` — focus an open window, else open the timeline at `/` — so with tada already foreground (the common case: check the tray while using the app) the tap was a visible no-op, and even cold it landed on the timeline, not the item. Every reminder payload already carries `ref` (uid, or the `<uid>@<start>` materialize form the server computes for the Done action, §6.5) — the SW's `notificationclick` now turns it into `/i/<ref>` and lands there: an open window navigates in place (`client.focus()` then `client.navigate()`, first window client, same selection order as before), no window opens cold straight at the item; the ref slot stays raw so the occurrence form survives the round-trip, and `launch.ts` resolves it into the item card unchanged. Focus-only remains the fallback for a toast without a ref and for a rejected in-place navigate (rare platform refusal) — and the Done button path is untouched. Trade-off accepted on live: the in-place navigate remounts the app, so an uncommitted AddFloating draft on screen is lost to the tapped toast's item — the toast names one thing and the tap should go to it. SW-only change (§10.48 sw v7, VERSION bump per Rule 2 — installed profiles drop the old tap behavior on the browser's next SW update check); no serve or manifest change. Web tests 179→182 (source-assert invariants in the `sw-done-action` file: tap routes to `openItem` when the toast carries a ref, `/i/<ref>` built with the ref unencoded, focus→navigate ordering with catch-fallback and cold `openWindow(url)`); real-tap e2e owned by the device (the tap is the user's) |
| 49 | Retract delivery retries: a stranded toast heals itself | Second live hit of the same corner (2026-10-29, then 2026-11-01 on "Check Stashaway returns": done via the TickTick sync at 19:47, retract pushed to all 5 subscriptions with zero send errors, the phone's Firefox context — background-frozen, no page check-in since 10-26 — never processed it, and the toast sat in the tray all evening): the retract pass was at-most-once like firing — `state.json` stamped `retractedAt` after one push and never re-sent, so any device that deferred the push past its TTL (power-saver/doze, a frozen browser context) kept the stale toast forever. Delivery now retries: a finished slot's retract re-sends on later sweeps with doubling backoff — 5min, 10min, 20min, 40min, then hourly — inside a 24h window from the first attempt, so a device that wakes (saver exit, doze maintenance window, app unfrozen) catches a copy and the toast closes itself. Each copy carries TTL 1h (a queued stale copy dies of age before the next retry lands — no burst on reconnect) and urgency high (a fresh retract closes a toast that is lying right now, worth a device wake — unlike the day-old copy the old 24h TTL implied; reminders keep unpinned options and at-most-once firing). Marks gained `retractTriedAt`/`retractAttempts` — `retractedAt` stays the window anchor, pre-retry marks read as one attempt made, so the stranded 11-01 toast healed on deploy with no migration. Beyond the window the mark goes quiet for good: a context unreachable for a full day is one the §6.5 liveness TTL evicts anyway, and its toast is a manual swipe. The SW is untouched (retract payloads close by tag, idempotent under re-delivery); a side effect of the window is that an old slot's retract re-sends alongside fresh fires in the same pass (firing runs first) — asserted in tests. Adapters tests 43: the "exactly once" posture test retired for a full cadence test (first retry at 5min, gap doubling, deep-window retry, post-window silence, TTL/urgency pinned on retract sends only); the settled-state assertions in neighboring tests moved past the window |
| 50 | Foreground tray reconciliation: the page closes what push cannot | The §10.49 retry window healed the *delivery* gap, but the day's final live result still proved the ceiling: three server-verified retract sends (one forced after the user flipped battery saver off), both push services accepting, and the toast survived until a manual swipe — background push is best-effort, and no server-side machinery can act on a frozen process. The fallback moved to the one moment code reliably runs: the foreground. On load and on every return to visibility the page enumerates its context's toasts (`registration.getNotifications()`), POSTs the tags to a new read-only `POST /notify/stale`, and closes those the server answers stale — the sweep's own `finished` predicate (done/cancelled/deleted, moved off the fired time, deferred out of sight; series slots resolve via their occurrence), plus any tag the server holds no fired mark for (never fired here or pruned after 7 days — a toast the server cannot vouch for is not one it can keep true). Stateless by design: the tray itself is the client-side queue, so there is no per-device queue to rot the way endpoints demonstrably rot (Chrome rotated one mid-incident, Mozilla 410'd another) — a re-subscribed context reconciles on its first load with zero inherited state, which also closes the flagged catch-up corner. The op writes nothing; the sweep owns every state mark, and push retries continue unchanged for the background lane. Non-strings and empties are filtered server-side (100-tag cap); the client asks nothing when the tray is empty, tolerates offline/dead-session failures silently, and retries at the next visible moment. Page-side only — hashed assets carry it, no SW VERSION bump, no manifest change. Adapters tests 43→46 (predicate: live slot stays, done item stale, unknown tag stale, non-strings dropped; done series occurrence resolves via its template; route round-trip + 400 on bad JSON) and web 183→188 (lib: stale closed / live kept / tagless never sent, empty-tray and no-registration no-ops, non-ok and failed-fetch silence, load+visibility triggers with cleanup detachment, hidden transitions skip); real-device proof owned by the next stranded toast |
| 53 | Insert-between: splice a new item into an existing chain link | The linked "follows" row offered only the blunt ends — detach × or pick mode — so turning "A → B" into "A → something → B" meant detach, create, and re-link by hand, with the chain broken at every intermediate step. The `followon` op gained a third mode, `insert <title> [+tags]`: on a successor that already follows a live predecessor it creates a floating task through the add op — predecessor tag inheritance and typed `#tag` tokens behave exactly like "+ add follow-on" — whose `followedFrom` takes over the old link, then re-points the successor at the new item; the created item is the returned result, so the card can open it on top of the stack. Validation mirrors the rest of the op: exactly one mode per call; the ref must be a non-template with a live predecessor (none → conflict pointing at add follow-on; dangling → conflict pointing at detach-first); done/cancelled/imported successors stay insertable — the only field ever written on them is the tada-native `followedFrom`; and no cycle walk is needed, since a brand-new node between successor and predecessor closes a loop only if the store already had one. Web: the linked follows row gains a quiet "insert between…" button beside the detach × (accent hover marks it as creating; the × keeps its removal red; hidden on templates, unset links, and dangling links), swapping the row for the same inline form shape as add follow-on (input + add/cancel); the created card auto-opens on top — Escape unwinds back to a card whose follows row now names the new item. CLI: `tada followon <uid> --insert <title> [--tag …]` (exactly one of --after/--insert/--detach). Tests 57/48/195 — core: splice shape, tag merge + dedupe, done-successor re-point, template/no-predecessor/dangling conflicts, mode validation; serve: insert round-trip; web: form open/submit/created-card-open plus the no-affordance cases |

| 54 | Recurring items in the UI: create, complete, edit, end a series | Series support existed end-to-end in the backend and CLI (`add --rrule` templates, `done <uid>@<start>` materialization, per-day occurrence rows, virtual-occurrence reminders) but the web could not create one — `api.add` never passed `rrule` — and, the bigger gap, **no op anywhere** could edit or cancel a series template: `resolveEditable` rejected templates on every mutation, so a typo'd rule or anchor was permanent (file surgery only). Core: `edit` and `cancel` gained template branches (tada-created templates only — TickTick-derived series are master-owned there per §10.26, same as imported items; cancelled templates are frozen against edit), `tag` and `notify` followed (tags are content, notify is tada-native metadata — so a TickTick series can toggle notify like imported items always could), and the single choke point for "the series generates nothing anymore" is `expandOccurrences` returning `[]` for a cancelled template — day rows, reminder firing, materialization validation, and the §10.51 staleness predicate all flow through it, so ending a series empties its future days **and** retracts its outstanding toasts with no extra machinery. Hardening ride-along: recurrence rules now parse-validate at write time (`validateRule`) — previously any `FREQ=`-prefixed garbage stored fine and then 500'd every later day-query expansion (a live CLI footgun). Web: a recurrence **rule picker** (three presets — every N days / N weeks with weekday chips / N months on the anchor's date — serialized to plain RRULE strings, reverse-parsed for editing; anything unexpressible renders read-only rather than misrepresented; the "next occurrences" preview is local date math matching the generated rule, so the rrule lib stays out of the web bundle), mounted as a `↻ repeats` toggle on the **day ＋ quick-add form** (the anchor day and time come free there — the natural gesture for "this happens weekly on Fridays"; the launcher add card stays floating-only) with the picker opening as its own row under the sticky header; **occurrence rows gained the checkbox** (materializes via done, §5.2 — until now a virtual occurrence could only be completed from a notification); the **detail card** opens tada-created templates for editing (title/notes + series section: anchor day/time/duration, the picker, notify) and offers **end series** as the two-step twin of remove-from-frame. CLI parity: a real `tada edit` command (--title/--notes/--rrule/--start/--duration — none existed before; `cancel`/`notify`/`tag`/`done` resolve templates through the same op branches). Provenance lines hold everywhere: frozen TickTick templates show the freeze note, keep their notify Check, and reject edit/tag/cancel. No serve change (ops were already in `KNOWN_OPS`), no SW or manifest change (hashed assets carry the deploy). Tests 57→67 core (template edit round-trip + re-expansion, field-scoped keeps, notify toggle, ticktick/cancelled/empty/bad-rule rejections, add-time rule validation, cancel→occurrences vanish + completion 404 + history intact + idempotent, tag/notify branches) and 195→213 web (picker lib: weekday codes, round-trips, unexpressible→null, daily/weekly-block/monthly-skip previews; picker component: cadence emit, anchor-weekday surfacing, custom fallback; day form: toggle reveals picker, submit posts rrule, toggle-off unchanged; occurrence check → done uid@start + detail still opens; detail: seeded series form saves every field, ticktick frozen note, end-series two-step, cancelled inert); live e2e on the deployed build (create → occurrences appear → edit anchor → occurrence check materializes → end series → days empty) |
| 55 | Make recurring: an item becomes its series' first occurrence | §10.54 left the natural gesture missing — you could only create a series fresh from the day ＋ form, so an already-created item ("Eat grapes") had no path to becoming recurring. The `add` op gained `adopt <ref>` (with `--rrule`, never with follow-ons): the template is written from the op's args as usual, anchored at the adopted item's slot when no explicit start is given, and the item itself is stamped `recurrenceOf` — it keeps its identity, slot, tags, and history, stays fully editable, and its start suppresses the template's virtual twin on that day via the existing `materializedStarts` dedupe (no duplicate row, nothing rewritten, no cancelled husk). A floating adopted item gains the anchor slot so the suppression applies. Guard lines mirror the edit op's freeze rules plus one: templates are not adoptable (already a series), and an item already carrying `recurrenceOf` conflicts — the link is one-way for now (un-adoption = decide-on-live). Web: the detail card of any open tada-created, unlinked item gains **↻ make recurring…** — a form that **shares the schedule section's slot** (anchor day · time · duration are that section's inputs — no duplicate row; events, which have no schedule section, carry the anchor row inside the form) plus the rule picker with preview and `make it repeat`, posting the single adopt op; the toast reads "recurring — this card is now its first occurrence" and the refetch wave lights up the `occurrence of` meta on the same card. CLI: `tada add "title" --rrule … --adopt <ref>`. Tests 67→70 core (adopt happy path with anchor defaulting + no-duplicate-day, floating item gains the slot, ticktick/done/cancelled/linked/template/missing-rrule guards with the plain item untouched) and 213→218 web (affordance + seeded form + full posted args, floating anchor defaults to today, ticktick/linked/done exclusions); live e2e on the deployed build (scheduled item → make recurring weekly → item renders as first occurrence with no duplicate, later days generate, template edit follows) |

| 56 | The item log folds at the card foot | The detail card spent two prime mid-card slots on history the card is almost never opened for — always-open sections between follow-ons and notes: MOVED (every `from → to (moved <timestamp>)` reschedule row) and FLOATED AFTER MIDNIGHT (every `↩ was <missed slot>` recovery row). Both now fold into one collapsed `<details>` at the **foot of the card** — the last section before the uid/copy-link line, below every actionable section — summarized as **`ITEM LOG (N)`** (N = recoveries + reschedules) in the section-heading style with the fold marker as the only affordance, the count keeping the log discoverable without spending the space; the name says what the section is: a log of what happened to the item, not its current state (the schedule section above already shows the current slot). Inside, the two trails merge into one **chronological log, oldest first** — a recovery's timestamp is the missed slot it floated out of, a reschedule's is the move's `at` — and rows keep their exact prior renderings (`↩ was` / `→ … (moved …)`). Native `<details>`/`<summary>`, no state, no render cost when absent (no history of either kind → no fold at all). Shipped as `v2026.11.06` (moved only), same-day `v2026.11.06.1` folded recoveries in and renamed the section. Tests 219→222 web (fold closed by default + opens on summary click + sits at the foot before the uid line + merged rows in chronological order + lone-reschedule fold; no fold without history). |

| 57 | Cancelled items enter the snapshot | Snapshots were "finished work only" — the v0.1 rule (§5.3) left a don't-do decision with no day-anchored record: the cancelled item file kept `status: 'cancelled'` (and stayed reachable via review rows and search's item lane) but nothing appeared in the day's done rail, the review done-section, or search's snapshot lane, so "why did I decide not to do this" lived only in an item file found by explicit lookup. Reversed (user decision 2026-11-07): `cancel` now appends the item's snapshot entry on the decision day, exactly like `done` — `SnapshotEntrySchema` gains `outcome: 'done'|'cancelled'` (default `done` covers every pre-existing entry; no backfill) and the required `completedAt` becomes an exactly-one invariant over `completedAt` (check-off time) / `cancelledAt` (decision time), so a cancelled entry honestly says *when I decided not to*, never *when I completed*; notes ride along either way, since the decision's reasoning lives there. Scope lines: templates ending a series (§10.54) are not occurrences and write no entry; the freeze rules and append-only immutability are untouched (cancel stays frozen-after, so an item can only ever contribute one entry, and `appendSnapshotEntries`' uid dedupe makes a repeat append a no-op); the TickTick sync never cancels tada-side, so `handleCancel` remains the single write path. Consumers gained outcome awareness rather than blind rows: the web day rail and the review done-section render cancelled entries struck-through under the ✗ mark (done keep ✓), the CLI entry line reads `cancelled <time>` instead of `done <time>`, search snapshot hits mark cancelled, and all time sort/display goes through a shared `entryAt` helper (`completedAt ?? cancelledAt`) so done and cancelled interleave by time honestly. (The two-timestamp shape was collapsed one day later → §10.58.) |
| 58 | The entry timestamps collapse: `outcome` + `at` | §10.57 shipped a two-timestamp entry (`completedAt` XOR `cancelledAt`, plus `outcome`) — with one day of cancelled-entry history, the user called the relook early on purpose: "collapse now, while the backfill is still cheap; with a long history the decision becomes expensive." Both timestamps named the same fact (when the item resolved) with `outcome` already selecting the meaning, so the entry now carries a single required `at` — check-off time for done, don't-do decision time for cancelled — and the exactly-one invariant dissolved with the fields it guarded; the `entryAt()` bridge helper went with them (consumers read `e.at` directly; a future outcome kind is an enum value, not a schema change). The rename is a one-time data migration: `scripts/backfill-snapshot-at.mjs` rewrites every snapshot file in place (idempotent — entries already carrying `at` are validated and skipped; entries carrying no timestamp fail loudly), run with serve stopped, then serve restarted on the new binary. A pre-collapse backup restored onto the new binary needs the script re-run for those days. Item-level `completedAt` is untouched: a cancelled item's frozen `updatedAt` remains its decision time, and no code path queries an item-level cancel timestamp. |
| 59 | The weekdays preset: one-tap Mon–Fri recurrence | "Repeat every day" and "repeat weekly on chosen days" bracketed the most common cadence without expressing it: a Mon–Fri series took the weekly preset plus five chip taps, and nothing advertised the shape. The cadence row gained a fourth preset — **weekdays**, between daily and weekly — writing the plain `FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR` shape: no new rule language, since the core's expansion, reminder firing, sync reconciliation and the picker's preview math already handled weekly+BYDAY end-to-end. The preset lights whenever the picked rule is exactly that shape — including rules written via `tada edit --rrule` — and degrades to plain weekly the moment anything drifts (a chip toggled on or off, the interval bumped), keeping the rule valid in every state; the weekday chips stay visible under it so Sa/Su are one tap away, and tapping **weekly** while weekdays is lit collapses to the anchor's single weekday. Same picker rides all three surfaces (day ＋ form, make-recurring form, series-edit form). Tests 223→231 web (shape pinning, weekend-hopping preview, write/lit/drift/collapse behavior); deployed `v2026.11.09`. |
| 60 | The conveniences slot into their cadences: weekdays becomes a weekly fill, monthly gains last-day | Same-day rework of §10.59 after live use: a fourth button in the cadence row mis-sold the feature — "weekdays" isn't a cadence, it's a chip set, and parking it between daily and weekly made the row louder without making weekly discoverable. The cadence row is back to daily/weekly/monthly; **weekdays** now lives where it belongs, leading the weekly chip row (visible only with weekly selected) as a one-tap fill that writes `BYDAY=MO,TU,WE,TH,FR` and lights whenever the chips are exactly that set — interval is the chips' business, not the fill's, so "every 2 weeks on weekdays" still reads as a weekdays fill, and any chip drift un-lights it. New in the same stroke: monthly gains **last day of month** (§10.60's second half, user request "add 'last day of month' when monthly is selected") — `FREQ=MONTHLY;INTERVAL=N;BYMONTHDAY=-1`, expressible end-to-end: parsePickedRule accepts only the `-1` form (any other BYMONTHDAY still renders read-only custom), the preview takes each month's final day (leap months included), and it rounds-trips through the template editor. Both conveniences are fills, not modes — switching cadence resets them — and no core/serve change: the rrule lib already expanded both shapes. Tests web 231→238 (fill visibility/scoping, interval-keeping writes, chip-not-interval active state, BYMONTHDAY round-trip + null cases, month-end previews incl. 2028-02-29, cadence-switch reset); deployed `v2026.11.09.1`. |
| 61 | Taps tell the truth: hover exists only where hover does; lit fills toggle off | Same-day follow-up to the ghost-active fix (`v2026.11.09.2`), user report from the phone: taps on the picker's options appeared to do nothing until the NEXT press. Two stacked causes. (1) Touch devices apply `:hover` on an element's first tap and keep it until the next tap; the ghost hover paint is identical to the active fill, so every chip/cadence/fill toggle looked one press behind. All `:hover` styling in `ui.css` and `styles.css` now lives inside `@media (hover: hover)` — desktop keeps its hover affordances, touch only ever paints true state, keyboard keeps `:focus-visible`; a source-level test forbids `:hover` outside a media block. (2) Tapping an already-lit fill was a dead idempotent tap (§10.60 made weekdays a one-way fill). A lit tap must do something visible: the **weekdays** fill collapses to the anchor's single weekday (§10.59's collapse semantics restored), and **last day of month** returns monthly to the anchor's day-of-month. Tests web 239→242 (lit-tap collapses ×2, hover-guard source scan); deployed `v2026.11.09.3`. |
| 62 | Occurrence history: a series template's `show` lists what it instantiated | Every materialized occurrence has carried `recurrenceOf → template` since §5.2, but no op read it back — the only collector (`materializedStarts`) is a private twin-suppression helper, `show` enriched only the follow-on chain, and "what has this series actually done" needed a `list --all` + jq scan (or title search). An occurrence→occurrence follow-chain was considered and rejected: `followedFrom` means user-curated next-steps (§10.32), so mechanical history would tax insert-between/detach/glyphs with guards, order by check time rather than start time, and need backfill + stamps on every materializer — while `recurrenceOf` already encodes everything, on all paths, surviving template deletion. Instead the `show` op enriches its template branch (same single `listItems()` scan as the followons beside it): `occurrences` = the items carrying `recurrenceOf` → this template, in **start order** (created order breaks ties), done rows still live items with `completedAt` so no snapshot walk is needed; absent on plain items. CLI `tada show <template>` prints `↻ <day> <time> ✓ <check-off>` lines oldest-first beside the chain (cancelled marked); web: the template detail card gains an **occurrences (N)** fold at the card foot beside the item log (§10.56) — collapsed count, opens to date+time rows oldest-first, done carrying the check-off time, cancelled marked, hidden while N = 0 (upcoming occurrences stay on the day views). Reference, not action — rows mirror the item log's static shape; orphaned occurrences (deleted template, §10.54 corner) stay findable by the same scan and remain a parked decision. No serve/SW/manifest change. Tests 73→76 core (start-order regardless of check order, adopted open first occurrence rides the same history, plain items carry no field) and 50→52 adapters (render lines oldest-first with ✓ check-off, the start-less corner renders bare) and 242→245 web (collapsed count → open shows start-ordered rows, no fold at N = 0, plain items never grow one); deployed same day |
| 63 | Read-only inventory op: the memogarden drain surface (§10.63) | The memogarden integration needs tada's state without scraping day views: a new read-only `/cmd` op **`inventory {resolvedWithin?}`** → `{ items, templates }` — every open item, plus items resolved within a trailing window (default 2 days, bounds 1–365), plus every series template. The window re-observes completions so the memogarden-side conversion lane lands them **same-day**; the importer's snapshot day-walk stays the outage backstop (a window misses resolutions from outages longer than itself). Read-only by design — memogarden drains tada, never the reverse; no auth, no new state, one dispatcher case. Grounded in the live store: 113 open items + 17 templates ride the walk instead of `list {all:true}`'s 10,461 (10k of them imported-done). Consumed by the memogarden `tada` provider's entity lane (Task/Recurrence entity upserts + Task→Event conversion; the fact lane flipped to Event facts same day). Core tests 76→80 (window bounds, template-vs-item split, read-only idempotence); adapters KNOWN_OPS +1; built + deployed + live-verified 2026-11-19 (`inventory {resolvedWithin:1}` → 117 items / 17 templates on the real store) |
| 64 | The reminder toast stops wearing a blank white box (§10.64) | Every tada reminder on the phone showed a featureless white rounded square where the app's small notification icon belongs: Android renders the small icon through its **alpha channel only** (tinted white), and the manifest's icons are opaque color squares — an opaque rounded square's alpha silhouette is just that square. Fix: the manifest gains **`purpose: "monochrome"` icons** (`icons/monochrome-192.png` + `-512.png`, generated from `icon-monochrome.svg` — the same check glyph, white-on-transparent, scaled to fill the canvas the way status-bar artwork does; Chrome 104+ has the mint bake the monochrome icon as the WebAPK's notification/status-bar small icon). The push **`badge`** now points at the monochrome glyph (spec-intended use; the color large `icon` on the toast's right side unchanged). `/icons/*` already answers the mint credentiallessly (Access bypass), so no Cloudflare change. sw **v10** + Rule 2: monochrome icons in the precache, manifest re-read on activate. Tests web 245→249 (manifest declares both sizes, files exist on disk — a mint 404 is a silent white box again — badge wiring, precache entries; VERSION pin v10). Phone-side completion is the WebAPK re-mint (`chrome://webapks` → Update), not a deploy. |
| 65 | The detail card can complete its own item (§10.65) | The check-off affordance lived only on the list rows, which the follow-on stack made costly: adding a follow-on (§10.32) or insert-between (§10.53) opens the created card ON TOP, and popping it lands on the predecessor's card with no way to complete that item except popping the whole stack back to the rows. The card's titleline gains the row check itself, **left of the title** — the same `Check` primitive and look as the timeline rows (interactive while completable, a filled inert decoration once done; the foot's ✓ done button of the original ship was re-homed hours later by user direction, 2026-11-29) — one tap, no confirm, the same optimistic op the row check uses (`useDoneMutation`); the done chip lights in place and the card STAYS open (unlike cancel's auto-close — done is not leaving the item, you can keep acting on the card). Gates mirror the row check + the core op exactly: open non-template **tasks** only (events reconcile in review; a template never "happens", its occurrences complete individually — imported series templates keep their full freeze, neither done nor end series); **no source gate** — imported tasks complete like any other and keep remove beside it. **Starring deliberately stays row-only** (user decision 2026-11-29). No core/serve/SW/manifest change. Tests web 249→254 (one-tap call + card-stays-open, event/template/imported-template gates, imported task keeps both buttons, done item loses the button); deployed same day |
| 66 | The detail card refuses to schedule or defer into the past (§10.66) | The card's one shared day input (§7.5) fed both schedule and defer with no past guard — an unfinished item could be parked further into history. Two layers, both client-side: the native pickers carry **`min` floors** — the day input floors at the card's reactive today (`dates[0]`, the 30s midnight-tick) and the time input floors at the clock's current minute **only while the picked day IS today** (a static floor would wrongly bind to future days) — and the buttons **re-check on click** (min only guards the picker surface; typed/out-of-range/stale-picker paths slip through): schedule string-compares the built `YYYY-MM-DDTHH:MM` start against card-today + clock minutes, defer compares the day against today; a past target blocks the op and lands a toast ("can't schedule/defer into the past — pick today or later" / "— pick a time later today" for the same-day case). The current minute itself is never past, and defer-to-today is legal (the item surfaces today). Prefilled slots that already sit in the past (unfinished yesterday item, surfaced `appearAfter`) still render — value sanitization never clamps to `min` — and rescheduling/deferring one as-is is refused, forcing the move forward. Series anchors (template edit, make-recurring) deliberately stay permissive — backfilling a series that began earlier is legitimate. Client-side only by decision: core/serve stay permissive so CLI/agent backfills of historical slots keep working; corners get decided on live. No serve/SW/manifest change. Tests web 254→265 (pure guards in time.test — minute floor, midnight/month cross, today-never-past; card — day floor + conditional time floor, past-day/today-early/prefilled-past blocked with exact toast + no op, floor-minute and defer-to-today and future-day-early-time legal); deployed 2026-11-29 |
| 67 | https:// URLs in the card's title and notes become links (§10.67) | User request (2026-11-29): "detect and convert URLs to links (must begin with https://)". Scope decided with the user: the DETAIL CARD only — the title h2 and the notes body run through `linkify` (lib/links.ts), a pure splitter turning each `https://…` run into an anchor (`target=_blank`, `rel=noopener noreferrer`, accent color + underline; no hover rule per §10.61). Trailing sentence punctuation (`. , ; : ! ? )`) stays outside the link so a link before a period doesn't swallow it. **`http://` and bare domains deliberately stay plain text** — the https-only rule is the user's trust boundary, and `http://` staying inert is the visible consequence. Rows (timeline/afloat/done/search) stay plain ON PURPOSE: their tap opens this card, where the link is tappable — an anchor inside a row title would fight the click-for-detail gesture. Tests web 267→275 (pure splitter: lone/trailing-punct/multi/http-ignored/mid-word/round-trip; card: title anchor + trailing period outside, notes anchor + http inert); deployed 2026-11-29 |
| 68 | Live background sync over SSE (§10.68) — "do we need SSE?" — yes | User request (2026-11-29): "background sync so app state doesn't get stale (do we need SSE?)" — the staleness in question is multi-device/tabs (phone done ≠ desktop display) and out-of-band writes (CLI ops riding serve, sync runs, direct file surgery) that no refetch wave ever saw; the user picked SSE over a polled `/rev` (instant freshness, no permanent 30s poll per device). Mechanics: **serve `GET /events`** — a text/event-stream carrying bare revision lines (`data: <n>`), no payloads; the page answers each bump with its own invalidate-all refetch. The rev is `CachedStore.writes`, a monotonic counter over putItem/putTemplate/appendSnapshotEntries (+ invalidateAll, because /reload stands in for out-of-band writes — sync runs and CLI file surgery land through it); serve compares before/after each `/cmd` + `/reload` and broadcasts only real bumps — reads never fire events. Connect bytes anchor the subscriber at the current rev; EventSource's native 3s retry reconnects, and a RE-open invalidates once (covers serve restarts where the counter resets, and tunnel drops where events were missed). A 30s `: ping` comment keeps Cloudflare's ~100s idle timeout from killing streams; client bursts (a sync run, a batch of ops) coalesce through a 400ms debounce into one refetch wave. sw **v11**: `/events` joins the network-only PASS_THROUGH (a stale worker must never swallow or buffer the stream). Deliberately not web-push (silent-push throttling makes it a false friend) and not per-op payloads (the refetch wave is already the app's consistency model). No core change. Tests: adapters 60→62 (`writes` counter — mutations bump, reads don't, invalidateAll bumps; `/events` anchors + broadcast on /cmd write + broadcast on /reload), web 275→277 (client: burst coalesces, first-open skipped, reconnect invalidates, close; no-EventSource hosts degrade to a no-op); deployed 2026-11-29 |
| 69 | Dev-friction heals — tests bootstrap themselves, dev-serve scripts, the dayLabel month-boundary red (§10.69) | Chore batch (2026-11-29, user-approved) from a day's measured friction, no app-behavior change: (1) root **`pretest` runs `scripts/ensure-built.mjs`** — builds @tada/core+adapters only when `core/dist/index.js` is absent, so a fresh clone or agent worktree's `npm test` works after `npm ci` alone (the #1 recurring gotcha: adapters suites all ERR_MODULE_NOT_FOUND until a manual build); a present dist is left alone so green-path runs stay fast. (2) **`scripts/dev-serve <port>` / `dev-serve-stop <port>`** — pidfile-per-port (`/tmp/tada-dev-<port>.pid`, exec keeps the pid honest): refuses double-binds with a pointer to the stop script, refuses unbuilt adapters, kills the recorded pid only. Ends the `pkill -f`/`pgrep -f` self-match footgun that killed two command chains today (2026-10-13 lesson re-hit twice in one day). (3) **`renderDetail` awaits the card's × close button** instead of `findByText(item.title)` — any future rich-in-title rendering (§10.67 linkify did it hours after ship) splits the plain-text match; the close button exists on every card every state; the §10.67 test returned to the shared helper. (4) **`dayLabel(date, today = todayLocal())`** (the `relDay` injection idiom) + boundary-tolerant near-day regexes + explicit pins: a near day in another month gains the month token ("Mon 30 Nov (Yesterday)" on Dec 1), same-month near days don't — the known fails-on-the-1st-of-every-month red is dead, not just avoided. Tests web 277→278 (boundary pins). No served-code change: no rebuild, no deploy, no sw bump |
| 70 | Quick-add speed: the launcher card stops waiting on the network and the whole bundle (§10.70) | User report (2026-11-30): the /add shortcut took 1-2s to show the entry bar, and should the keyboard rise on arrival? A measured launch-path map showed the card itself waits on NOTHING — the time was (a) WebAPK process spawn (outside the app's control), (b) the SW's network-first navigation paying a full tunnel round trip (+Access validation) before any HTML — §10.36's policy predates the page-level dead-session flow — (c) one 375 KB bundle parsing the entire app to show a 19-line form, (d) the card landing on the second commit. Fixes: **sw v12 races navigations against the cached shell** — inside `NAV_RACE_MS` (300ms) it is exactly network-first (fresh served + cached, dead sessions still classify to the synthetic login redirect in-window); past the window the cached shell paints immediately while the fresh fetch maintains the cache, and a dead session that classified too late is owned by the page's `watchForAuthDeath` (§10.52's baked login) — §10.44's no-store update check never rode the navigation branch and is untouched. **The timeline (+ its dnd-kit drag machinery, moved wholesale out of App) and ItemDetail are lazy chunks** — /add parses a 297 KB entry (was 375 KB) and streams the timeline in behind the card; the frame's droppable moved into a child `FrameSection` because a component cannot consume the DndContext it renders itself. **The launch is consumed before the first render** — main.tsx reads the URL, App seeds its initial stack from it (card in the first commit), `wireLaunches(preConsumed)` only registers launchQueue + rewrites the URL. **Keyboard**: Android suppresses the IME for load-time `focus()` by design (no in-page user activation at launch; the launcher tap's activation does not carry into a fresh navigation — autofocus positions the caret only), so the modal card focuses the input inside the FIRST TAP ANYWHERE on the page (the first touch becomes the keyboard gesture; panel variant excluded — a click-to-focus would steal focus from the desktop timeline), and warm launches get the full auto-raise for free once Chrome 160 ships its focus-existing activation grant (chromestatus 5191118584320; tada's manifest already uses that mode). The **add draft now survives a reload** (localStorage `tada-add-draft`; a share seed still wins, an explicit close discards, a successful add consumes) — a session-expiry bounce mid-capture no longer eats the text, closing the SWR lane's one new corner. Tests: adapters unchanged; web 278→283 (pre-consumed launch, tap-anywhere focus, draft persist/discard, tripwire → v12); browser-verified on a worktree dev-serve (card at load, entry-chunk-only critical path, tap-focus, draft lanes, sw v12 registered, server killed → cached shell still paints the app). Phone-side keyboard raise needs the operator's device (WebAPK not on adb today); deployed 2026-11-30 |
| 71 | Monthly recurrences on the last <weekday> of the month (§10.71) | User request (2026-12-01): enable scheduling monthly recurrences on "last ___day of the month", e.g. "last Thursday of the month". Core needed NOTHING — the rrule lib already parses+expands the ordinal-weekday form `BYDAY=-1TH` (bynweekday back-counts from month end) and `validateRule` passes anything the lib parses; the work is all picker-layer. The monthly row becomes one shared-lead group — `last [Mo][Tu][We][Th][Fr][Sa][Su] [day of month]` (operator-chosen layout) — where the re-labeled **day of month** button is §10.60's `BYMONTHDAY=-1` fill under the lead, and the chips write `FREQ=MONTHLY;INTERVAL=N;BYDAY=-1TH` (multi-chip = `BYDAY=-1MO,-1SU`, last-Monday AND last-Sunday; weekly-chip parity). Chips are a fill: mutually exclusive with day-of-month, tapping the only lit chip collapses to the anchor's day-of-month (§10.61), cadence re-click resets both. `parsePickedRule` speaks monthly BYDAY only in strict `-1<WD>` ordinal form — `2MO`, plain `TH`, `BYSETPOS` forms, and BYMONTHDAY+BYDAY together still render as the read-only custom rule (decide-on-live). The preview's last-weekday path sorts a month's dates chronologically (canonical chip order isn't date order — a month ending Monday puts its last Sunday before its last Monday) and skips an anchor already past its month's slot, matching the server expansion exactly. TS gotcha: `WEEKDAYS.indexOf` needs the literal-union cast on `string` codes (vitest doesn't typecheck; `tsc` in build caught it). Tests: web 283→292 (round-trips, parse strictness, previews incl. anchor-past-slot + chronological sort, chip write/lit/collapse/exclusive/reset) + one core expansion pin for `BYDAY=-1TH` (node:test); rode along: search-menu live-search test now awaits the rendered row, not just the api call (debounce/render flake under a cold cache). Live-verified on an isolated worktree serve (form → Th → preview `Thu 31 · Thu 28 · Thu 25` → TEST series stored with the rule → occurrences Dec 31 + Jan 28, none on Dec 24 → card edit re-lights Th → end series); deployed 2026-12-01. Same-day follow-up (v2026.12.01.1, operator prod review): the shared-lead `last` adopts the chip label metrics (identical box + 11px/line-height 1 → baseline-exact) and carries the `--sp-2` fill-lead gap (`last [Mo]` 6px vs `[Mo] [Tu]` 2px) — one CSS rule `.series-weekdays .series-rule-lead`, pixel-measured on prod |
| 72 | Occurrence card links to its parent series template (§10.72) | User request (2026-12-01): "Don't just show the recurrence id, link to it" — the detail card's `occurrence of` meta row rendered the raw `recurrenceOf` UUID in `<code>` instead of linking to the series. Mirrors `predecessor` (§10.32) end-to-end: `handleShow` resolves `store.getTemplate(item.recurrenceOf)` into `series?: Item | null` on the `item` `CommandResult` (absent on plain items and templates; `null` when dangling, e.g. a sync-removed template). The detail card's `occurrence of` row renders `↻ <series.title>` as a `.meta-link` button that pushes the template onto the detail stack via `openDetail` (clicking `×` or Escape pops straight back to the occurrence); ended templates (`status: 'cancelled'`) stay clickable with a muted `ended` label; dangling links (`series: null`) render `(missing series)` with the raw id in `title` and no dead click; unenriched payloads fall back to a clickable id button. CLI `renderResult` prints `series: <title>[(ended)]  <uid8>` or `series: (missing series)`. Tests: core 81→83 (active, ended, orphan `null`, plain-item absent), adapters 62→63 (CLI render active/ended/missing), web 292→296 (resolved click, ended state + click, dangling inert, fallback click); live-verified in headless browser against isolated worktree dev-serve (active + ended occurrence → template card → pop back). |
| 74 | Blocked follow-on rows: grey-out + confirm before an out-of-order done (§10.74) | User report (2026-12-04): "Renew road tax" follows an unfinished predecessor but the list gives no hint — make it obvious (grey-out), and confirm intent when checking such an item off. One core scan extension: `chains` gains `blocked` (successor uid → open predecessor's title) beside `counts`. A predecessor blocks while it exists and is neither done (`completedAt`) nor `cancelled` — dangling links, series templates, and cancelled (dead-chain) predecessors never block; a deferred predecessor still blocks (the wait is real — the live case: the predecessor sat deferred to Dec 12 while the successor looked actionable today). Timeline rows (floating/scheduled/deferred cards) take `is-blocked`: the title greys to `--muted` (deliberately distinct from done's strike-through and deferred's whole-card dim), the check dims, and a full-width line under the card names the wait — `↳ waiting on "<predecessor>"`. Checking a blocked row — or the detail card's done check — routes through a confirm: an App-level overlay dialog (`"X" follows "Y", which isn't done yet. / Mark it done anyway?` with `mark done anyway` / `cancel`), rendered above every panel and overlay (`.overlay--confirm`, z-index over the detail card's scrim) so it also works from a stacked card; Escape and backdrop dismiss as cancel, and App's Escape unwinder closes the confirm BEFORE popping the panel stack (consumed press). Wiring follows the lib handler pattern (`lib/confirm.ts`, like detail.ts/pick.ts): rows and the card call `confirmBlockedDone()`, App owns the dialog and resolves the awaiting mutation. The detail card's `follows` meta also marks an open predecessor with a `not done` chip. Deliberately a UI-only gate: core `done` stays permissive (CLI, the SW reminder's Done action, and outbox replay bypass the dialog), same client-side precedent as §10.66's no-past floors; no "don't ask again" memory — the ask is cheap and the point. Un-grey rides the existing invalidate waves (local ops + §10.68 SSE pull), no new reactivity. Tests: core 87→88 (`blocked` map: open/done/cancelled/dangling), web 333→340 (row greys + hint while clear rows stay normal; gate ask→dismiss queues nothing, ask→confirm queues done; clear chain never asks; full-App dialog: appears over the stack, Escape dismisses as cancel, button queues the op; card gate + follows `not done` marker; Card `is-blocked` class). Live-verified in browser against an isolated worktree dev-serve (grey + hint; row gate confirm → done row on today; Escape dismiss; card gate over the stacked detail card). Operator-approved merge+deploy 2026-12-09 — testing in prod. |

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
- Cancelled events are currently excluded from the below-frame rail and shown
  struck-through in review/search only — is that the right visibility, or
  should they grey-out on their day too?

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
- **v0.4 (2026-10-14): vertical timeline + design system, replaces §7.** The
  day-columns view was replaced by the vertical timeline (§7.1, §10.19),
  built on an explore branch through four rounds of daily-driver feedback and
  merged to main; `DayView`/`Frame` deleted. Shipped with it: the design
  language — documented tokens + `Button/Chip/Card/Input/Check/Tab` primitives
  in `components/ui/`, app CSS layout-only (§7.6); the sticky-header per-day +
  add form (§10.20); the ±35-day window pills (§10.21); scroll-position
  memory (§10.22); date-first day labels (§10.23); a midnight-rollover refresh
  (`useToday`, so day windows/labels never go stale); phone fixes — the
  now-pill pins to the viewport (phone scrolls the page, not the scroller) and
  listens to window scroll. Item card gained modal/panel skins; review gained
  the `embedded` mode for the side panel. 24 web tests (position memory,
  ui primitives, timeline rail, item card, app shell). Deployed via
  `tada.service`; deployment runbook at `.notes/deployment.md` (local,
  gitignored).
- **2026-10-14 (later): notifications (§6.5, §10.24) + PWA service worker.**
  The web bundle gained a service worker (app-shell caching; required for
  Firefox installability — Chromium installs without one) and Web Push
  handling. `notify` field + `notify` op shipped across core/CLI/serve/web;
  reminder sweep in serve fires Web Push per §6.5. TickTick's dropped
  `reminders` field backfilled onto the live open set via
  `scripts/backfill-notify.mjs` (23 items/templates flagged 2026-10-14).
  End-to-end verified: subscribe → due item → sweep fired → notification
  displayed. Monorepo tests: 34 core + 19 adapters + 24 web.
- **2026-10-14 (evening): manual TickTick sync (§10.25).** The topbar gained
  a **⟳ ticktick** button → `POST /sync/ticktick` in serve spawns
  `scripts/sync-ticktick.mjs` (same script as the scheduled run; §9.3).
  Counts + warnings return as JSON and surface as a toast; concurrent runs
  answer 409; 120s ceiling. The script's end-of-run `/reload` cache refresh
  is pinned to the server's bound port via `TADA_SERVER_URL`.
- **2026-10-15 → 2026-10-26:** this milestone log is superseded for these
  days by the §10 ledger (rows 26–41), the annotated CalVer tags
  (`git tag -n`), and the per-tag changelog (`.notes/CHANGELOG.md`,
  local-only) — the record of what shipped per change-day. Highlights:
  provenance/editability (`source: 'ticktick'`, §10.26), tag editing
  (§10.29), optimistic focus, notification auto-retract + Done action
  (§6.5), follow-on chains (§10.32), deferred rows (§10.33), timeline pick
  mode (§10.35), dead-Access-session detection (§10.36), the §7.5 card
  polish run, the launcher shortcut (§7.7), and item deep links (§7.8).
  Later entries will not be added here; §10 + tags + changelog are the
  ongoing record.
