# Mobile perf static sweep — tada#3 (no code changes)

Static code sweep of main @ `9a62d7e` (the deployed phone build) against
[tada#3](https://github.com/ngjunsiang/tada/issues/3): (a) delayed input
events, (b) quick-add keystroke lag, (c) intermittent no-id/not_found
errors on edits. The phone runs the **platform webapp build**
(`/apps/tada/`, `isWebappMode() === true` — `packages/web/src/lib/base.ts:25,45-48`),
so every path below is the **webapp lane**: session-lane writes
(`/mg/drain`), companion pulls (`/mg` + delta walks), the P6 SSE push
lane, and the path-scoped service worker. The PWA `/cmd` lane is cited
only where it shares code with the webapp lane.

Read-only sweep; every claim carries a `file:line` ref and a confidence
mark. Repo-relative paths are under `packages/` unless absolute.

---

## Q1 — quick-add typing path

**Verdict: the per-keystroke path itself is mostly clean (small local
state, controlled input, no IDB on the input path) — EXCEPT one
synchronous `localStorage` write per keystroke, and the fact that every
keystroke's render competes with whatever sync work is on the main
thread at that moment (see Q2/Q4).**

Per-keystroke work, by surface:

1. **AddFloating** (launcher/share card, `packages/web/src/components/AddFloating.tsx`):
   - Controlled input, state is local to the component (`title`/`setTitle`,
     AddFloating.tsx:32, 88-89) — a keystroke re-renders only AddFloating,
     not the timeline.
   - **A synchronous `localStorage.setItem` runs on EVERY keystroke** via
     the draft-persistence effect (`AddFloating.tsx:36-38`,
     `DRAFT_KEY = 'tada-add-draft'` at :9; §10.70 reload-survival
     contract at :6-8). `localStorage` writes are main-thread synchronous
     and hit disk on Android Chrome. Cheap in isolation (~0.1–1 ms), but
     it is per-keystroke sync I/O that stacks under contention —
     **certain** (the write exists), **likely** contributor to (b) under
     load.
   - `parseTagTokens(title)` runs per render (AddFloating.tsx:39) and again
     in the submit button's `disabled` (:91) — a small string scan,
     negligible (**certain**, cost trivial).
   - No IndexedDB, no serialization on the input path (**certain** — the
     only effect writes are the localStorage draft and the one-shot focus
     listener, AddFloating.tsx:33-38, 49-54).

2. **FrameSection inline add form** (`TimelineView.tsx:692, 719-729`):
   `newTitle` state lives INSIDE `FrameSection`, so each keystroke
   re-renders FrameSection — **which re-renders every `FloatingCard` in
   the afloat frame** (`items.map` at TimelineView.tsx:735-737; cards are
   plain functions, no `React.memo`). Each FloatingCard re-render runs
   `useDoneMutation` + `useFocusMutation` + `useBlockedBy→useChains` +
   `useViewerReadOnly` + **dnd-kit `useDraggable`** (TimelineView.tsx:153-166).
   With a few hundred afloat items this is a real per-keystroke cost —
   **likely** contributor to (b) when the frame is large.

3. **DayGroup per-day add form** (`TimelineView.tsx:488, 590-600`): same
   shape — keystrokes re-render that one DayGroup and all its cards
   (:519-554 build fresh row arrays + `<ScheduledCard/>` elements per
   render). Bounded by one day's rows; minor.

4. **ItemDetail edit/tag forms** (`ItemDetail.tsx:371, 466-470, 699-701`):
   plain local controlled state; re-renders only the detail card.
   `suggestTags` runs per keystroke while the tag picker is open
   (ItemDetail.tsx:325) over the tags-counts map — small.

5. **No persistence fires per keystroke anywhere else**: IndexedDB
   writes (`lib/offline-db.ts`) happen only in `dispatchLocal`'s
   `persistDirty` (1–2 rows, `lib/sync-store.ts:540-561`) — i.e. on
   SUBMIT, not typing (**certain**). `lib/session-idb.ts` is only touched
   by the lane (enqueue/flush/walk). `lib/sync-store.ts` has no input-path
   writes.

The dominant typing-lag risk is therefore **not** the input path but
main-thread contention: any of the Q2 sync waves (chunk applies,
invalidation refetch storms, walk-progress re-renders) that starts while
the user is typing queues behind — or interleaves with — the keystroke's
render. Contribution ranking for (b): sync-wave contention (see Q2) >
FrameSection full-frame re-render > localStorage-per-keystroke.

---

## Q2 — sync on the main thread (webapp lane)

**Verdict: yes, substantial sync work runs on the main thread, and yes,
it can run WHILE the user is typing. The walk pipeline emits + invalidates
per chunk with no batching, and the push lane refires per SSE event with
no debounce or backoff beyond single-flight.**

### What a trigger actually runs

Every pull trigger routes through `pullCompanion`
(`packages/web/src/lib/companion.ts:155-206`) → `webappPull`
(`packages/web/src/lib/session-lane.ts:1351-1357`) →
`refreshWriteLaneFlag` (**an HTTP fetch of `/-/health` on every pull**,
`lib/write-lane.ts:128-140`) → `flushSessionLane`
(`session-lane.ts:1208-1280`) → `outbox.flush()` (journal IDB read even
when empty, `packages/appkit/src/session/outbox.ts:594-597`) →
`sessionPull()` (`session-lane.ts:669-1118`) → probes/walk → status
flips (`'syncing'` → `'idle'`, two `emit()`s) → `flushTriggerQueue`.

A **quiet** push tick is therefore ~5 HTTP round-trips (health, drain-less
flush, 3 per-type delta probes — `packages/appkit/src/session/replica.ts:665-680`)
plus ~6 IndexedDB transactions plus 2–3 store emits, all on the main
thread — **certain** from code.

### Per-chunk UI apply (the 470a7fd pipeline) — the big one

`sessionPull` walks deltas with `onChunk`
(`session-lane.ts:806-807`); each chunk costs:

- `applyEntityChunk` (`session-lane.ts:700-734`): `applySyncPull` (an
  IndexedDB write + `emit()`, `lib/sync-store.ts:439-507`) **then
  `invalidateReadQueries()`** (`session-lane.ts:733`) — **per chunk**.
- `applyFactChunk` (`session-lane.ts:800-804`) → `projectAndApplyFacts`
  (`session-lane.ts:736-798`): in delta mode this **re-reads the ENTIRE
  replica journal from IndexedDB** (`replica.all()` → `listReplicaRecords()`
  getAll, `replica.ts:999-1001`, `session-idb.ts:159-163`), re-projects
  ALL facts into snapshot days (`snapshotsFromFacts`, session-lane.ts:423-470),
  and `JSON.stringify`s every projected day's entries for the signature
  diff (session-lane.ts:750-756) — **per fact chunk**. Cost is
  O(total facts) per chunk ⇒ O(chunks × facts) per walk — **certain**
  (code shape), **likely** the single heaviest main-thread block during a
  changed walk.
- Delta chip: `raiseDeltaChip` per chunk (`session-lane.ts:696-698,
  712-717, 763-764`) → `setWalkProgress` → another `emit()`
  (`lib/sync-store.ts:238-241`).

### Who re-renders per emit / per invalidation

- `App.tsx` Shell subscribes to the store revision
  (`useLocalStoreVersion()`, `App.tsx:105`; `hooks.ts:233-240`) —
  **the whole Shell tree re-renders on EVERY emit**, including
  TimelineView and the open AddFloating/detail cards. Two emits per
  chunk ⇒ two full-tree renders per chunk (**certain**).
- `invalidateReadQueries()` invalidates ALL queries
  (`lib/sync-engine.ts:579-581`); every mounted query refetches from the
  replica: `floating` (full item scan, `packages/core/src/commands/queries.ts:76-81`),
  **~18 mounted `day` queries** (7 past + today + 10 future initially —
  `TimelineView.tsx:30-31, 944-957`), each `dayView` = full item scan +
  **RRULE expansion of EVERY series template for that day**
  (`queries.ts:48-68`; `occurrencesOnDay` → `new RRule(...).between(...)`
  per template, `packages/core/src/recurrence.ts:73-77, 21-43`; rule
  objects are re-parsed per call). So per invalidation wave: ~18 × (items
  scan + templates × RRule). Per walk: × chunks. **Certain** code shape;
  phone-side wall time not statically measurable.

### Can a pull run while typing?

Yes — triggers are asynchronous to typing: the 60 s gated interval
(`companion.ts:218, 306`), SSE push events (`companion.ts:290-295`), SW
wake messages (`companion.ts:307-320`), and focus/visibility comebacks
(`companion.ts:299-305`). None check for user input activity. Only the
`interval` reason is gated (SaveData/2g/low battery,
`companion.ts:124-140`); **push, focus, and background-sync pulls are
ungated** (**certain**).

### Event-storm refire behavior (what re-arms, what's missing)

- Each well-formed `entity_changed`/`fact_changed` SSE frame fires
  `onChange → pullCompanion({reason:'push'})`
  (`companion.ts:290-295`; `packages/appkit/src/session/events.ts:181-186`).
  Coalescing is **single-flight only** (`companion.ts:166`): events
  arriving DURING a pull join it, but an event arriving after a pull
  completes starts a new one — **a burst longer than one pull's duration
  becomes back-to-back full cycles** (health fetch + flush + probes +
  any walk), with no minimum inter-pull gap and no backoff — **certain**
  (absence in code).
- Re-arm paths: EventSource native retry (transport blips,
  events.ts:16-19), `revive()` on every completed pull and on every
  online/visibility/focus comeback (`companion.ts:39-41, 299-305`) — one
  attempt each, never a busy loop (**certain**).
- JSON.parse volume: SSE frames are small notification lists, parsed
  defensively (events.ts:109-141) — negligible (**certain**). The heavy
  parse is the walk pages themselves (100-row `/mg` pages, parsed by
  `res.json()` in `postEnvelope`, `replica.ts:894-927`) — unavoidable
  but bounded per page.
- Unbatched setState in loops: the per-chunk `emit`/`invalidate` pair
  above is the loop-shaped offender (**certain**). A walk that lands
  while the user types delivers N/2 full-tree renders + N/2 invalidation
  refetch storms, interleaved with keystroke renders.
- Minor: `onComeback` fires on EVERY `visibilitychange` — including
  →hidden — because it never checks `visibilityState`
  (`companion.ts:299-305`; contrast `sync-engine.ts:634-636` which does).
  Extra pulls on tab-hide; harmless to typing, wasteful — **certain**.

---

## Q3 — not_found on edits (existing item)

**Verdict: six concrete paths can produce a no-id/not_found-style
failure on an edit of an existing task; the two most plausible share one
root — the tada replica and the appkit replica / server disagree about
the row's existence during sync convergence.**

The edit path: `ItemDetail.tsx:177-183` (`edit.mutate`) →
`useTadaMutation` (`hooks.ts:178-192`) → `queueMutation` →
`runWebappLaneMutation` (`lib/sync-engine.ts:232-254`) →
`localStore.dispatchLocal({op:'edit'})` (`lib/sync-store.ts:540-546`) →
core `resolveAny` → **`no item matches "<ref>"` (CommandError not_found,
`packages/core/src/resolve.ts:39`; codes at `packages/core/src/errors.ts:1-17`)**
→ hook `onError` → `reportError` toast (`lib/toast.ts:10-13`). The
failure surfaces at LOCAL DISPATCH time, before any enqueue (translation
runs after the apply, sync-engine.ts:240).

Ways an edit of an EXISTING item errors:

1. **Full-replace empty window (mid-walk).** `applySyncPull(full:true)`
   clears `memory.items/series` SYNCHRONOUSLY, then `await`s three IDB
   delete transactions BEFORE repopulating (`lib/sync-store.ts:444-451`).
   Any `dispatchLocal` resolving a ref in that window scans an EMPTY map
   → not_found (resolve.ts:39). The window lasts as long as the IDB
   deletes (potentially seconds on a phone-sized replica; the M2 comment
   at sync-store.ts:126 mentions 12k-row replicas). Full replaces run on:
   build-change walks (`session-lane.ts:1018-1029` + `finishFullWalk`
   :851), delta safety-valve fallbacks (`replica.ts:876-879, 428-439`),
   and viewer `loadOnce` pulls on a failed flip probe
   (`companion.ts:79-92`). The deployed build landed 12-26 21:30 → the
   phone force-walked ONCE on its next sessionPull (build gate,
   session-lane.ts:1011-1029). **Likely** — mechanism certain, timing
   ("was the user editing during the window?") not statically
   determinable.
2. **Delta deleted the row under an open card.** A delta's `vanished`
   list is applied as `deletedItems/deletedSeries`
   (`session-lane.ts:911-935`) and retires leave the replica
   (outbox.ts:514-524 optimistic delete; the retire effect is enqueued by
   `done`/`cancel`, session-lane.ts:319-334). If the task was retired
   elsewhere (done on desktop / series-end stamp from another device)
   and this device's tick hasn't converged yet, the card still shows the
   item — but once the walk lands, the row is gone and a save (or a
   submit raced with the walk) throws not_found. Related: the dead-letter
   chip copy "the item it edited no longer exists"
   (`session-lane.ts:1157-1162`) is the SAME race seen server-side. Also
   note tada#2's stale-window class is FIXED at this HEAD (per-type
   probes, `replica.ts:665-680`, commits 5bbfd4b+62512b7 in the deployed
   build) — but the window between a server-side retirement and this
   device's NEXT tick always exists. **Likely.**
3. **Ghost-draft teardown (8288510).** `discardDeadLetters`
   (`session-lane.ts:1332-1345`) deletes the tada-replica draft rows of
   rejected entity-creates, and `OutboxClient.discardRejected` deletes
   the session-storage twins (`outbox.ts:857-877`). Editing a just-created
   item whose create was REJECTED (e.g. validation) → within the 15 s
   dead-letter auto-retire window the row vanishes → the next edit/save
   throws not_found. Narrow (requires a rejected create + user edits that
   item), but real. **Plausible / narrower.**
4. **Stale outbox entry replayed → server reject (not a toast, but the
   chip's not_found-style error).** `addressOf`
   (`session-lane.ts:272-282`) falls back to `{clientRef: uid}`
   (amend-by-internal-uuid) when NEITHER the appkit replica's ref map NOR
   the `source_id` scan matches; if the target's create never landed
   (rejected/quarantined upstream) or the entity was already retired in
   Core, the drain answers `amend for unknown internal/global uuid` →
   dead letter → chip: "a queued change was dropped — the item it edited
   no longer exists" (`session-lane.ts:1150-1171, 1223-1233`). This is
   symptom (c) as the OPERATOR sees it, but it is a chip, not an edit
   toast. **Plausible.**
5. **Drain reaching a server that lacks the row** — same as (4) with the
   create applied but the entity since superseded (a done elsewhere
   converted the Task; a later amend targets a superseded/deleted
   entity) → dead-target reject family. **Plausible.**
6. **Not it:** the legacy PWA `/cmd` quarantine path
   (`sync-engine.ts:113-118, 414-419`) — dead in webapp mode
   (`WebappLaneViolationError`, sync-engine.ts:354). The comment in
   `outbox.discardPending` (outbox.ts:794-797) describing
   "enqueues BEFORE its local apply" is stale — the webapp lane applies
   first (`runWebappLaneMutation`, sync-engine.ts:239-241); a locally
   rejected edit never enters the journal at all (**certain**).

**Most plausible for "edit of an existing task SOMETIMES errors": (1)
and (2)** — both are intermittent by construction (they need the edit to
straddle a convergence moment), both produce exactly the local
`no item matches "…"` toast, and both become frequent precisely when the
Q2 sync waves are heavy (walks running while the user edits) — which the
same report's Q2 says is often. If the operator's failing edits show a
TOAST, bet (1)/(2); if they show the sync CHIP, bet (4)/(5).

---

## Q4 — render scale (TimelineView)

**Verdict: no virtualization anywhere; every entity change re-renders
the whole timeline, and every invalidation recomputes ~18 day views over
the full replica.**

- **No windowing**: all `pastDates` (7 → up to 35) + today + `futureDates`
  (10 → up to 35) `DayGroup`s render unconditionally
  (`TimelineView.tsx:27-31, 938-963`; the `↑ older / ↓ later` buttons
  grow the window, :939, :960). No react-window/virtualization anywhere
  in `packages/web` (**certain** — no such import in the repo).
- **Per-entity-change path**: SSE → pull → chunk → `emit` (Shell
  re-render via `useLocalStoreVersion`, App.tsx:105) + `invalidate` →
  ~18 `dayView` recomputes (full scans + all-template RRule expansion,
  Q2) → all DayGroups re-render. Neither `TimelineView`, `DayGroup`,
  nor any card is `React.memo`d (**certain**), so the Shell re-render
  alone re-renders every group and card even when a group's data didn't
  change; the invalidation then swaps in fresh result objects for every
  query, so no reconciler bailout helps.
- **Per-card hook load**: every Floating/Scheduled/Deferred/Done row
  subscribes to `useChains` (shared cache entry, one full scan per
  refetch — `queries.ts:153-169`) and `useViewerReadOnly`
  (hooks.ts:165-168, riding `useWriteLaneActive`'s `useSyncExternalStore`
  at hooks.ts:158-161),
  and dragging cards run dnd-kit `useDraggable`/`useDroppable`
  (TimelineView.tsx:162-166, 236-240, 492, 688). ~1 card × items+rows
  per group; each re-render is individually small but the count
  multiplies per chunk.
- **Per-keystroke cost path**: AddFloating keystrokes → AddFloating only
  (cheap). FrameSection keystrokes → whole afloat frame re-render
  (Q1.2). All keystrokes contend with whatever chunk waves are in
  flight (Q2).
- Scroll handlers: `updateNowPill` runs `getBoundingClientRect` ×2 +
  `setState` on EVERY scroll event (`TimelineView.tsx:869-896`) —
  bail-out on equal pill state keeps it cheap; `writeSavedPos`
  (localStorage) is debounced to 300 ms (:872-877). Minor.

Ranked contribution: (a) delayed taps — per-chunk full-tree renders
blocking the main thread (**likely** dominant); (b) keystroke lag — same
waves + FrameSection frame re-render + localStorage draft
(**likely**); the render architecture (no memoization, store-subscribed
root) is the multiplier under all of it (**certain** as shape).

---

## Q5 — SW / PWA

**Verdict: the SW does no main-thread work of consequence and precaches
only the current generation — but its RUNTIME cache accumulates every
asset generation the phone ever sees, and nothing ever evicts entries
within the current cache pair.**

- **Precache**: install fetches `precache-manifest.json` no-store and
  precaches exactly the current build's assets into
  `tada-companion-shell-v1` (`packages/web/public/webapp/sw.js:86-114`;
  current manifest = 15 entries, `packages/web/dist-webapp/precache-manifest.json`).
  A deploy's byte-different worker (build-hash stamp, sw.js:60-63, 283)
  re-installs and re-precaches the new hashed chunks (**certain**).
- **Cache accumulation**: `activate` deletes only cache NAMES other than
  the current `shell-v1`/`runtime-v1` pair (sw.js:121-134). Entries
  WITHIN those two caches are never reconciled: `cacheFirst` puts every
  fetched static asset into `runtime-v1` keyed by URL (sw.js:263-281),
  and `precacheShell` `cache.put`s only the current manifest's URLs —
  **old generations' hashed URLs stay in both caches forever** (within
  the lifetime of VERSION='v1'). The issue #3 observation of 3 server-side
  asset generations therefore implies up to 3 generations resident on the
  phone too (each visited build's chunks, icons, manifest) — **certain**
  from code; actual phone cache size unverified. Perf impact is storage
  pressure (Android storage-eviction risk for the origin), NOT lookup
  cost (match-by-URL stays O(1)-ish). **Likely minor** for symptoms a/b.
- **Background refresh chatter**: every cache-first HIT also fires an
  unconditioned background `fetch(req)` revalidation (sw.js:267-271) —
  per asset per load, off the main thread. Network chatter, not UI
  delay (**certain** shape; impact minor).
- **Update-check cadence**: `watchForAppUpdates` polls the shell HTML
  (no-store fetch + `DOMParser` parse on the MAIN thread) on every focus
  and every →visible flip (`lib/update.ts:68-84, 89-111`); the SW
  `controllerchange` listener adds the reinstall signal. The DOMParser
  pass on a small shell is milliseconds — but it stacks onto the same
  focus moments that already fire a pull + probes (Q2), and
  `parseSessionChangeEvent` frames are trivial (events.ts:109-141).
  **Minor.**
- **postMessage wake lanes**: `periodicsync`/`sync` handlers only
  postMessage `{tada:'pull'|'flush'}` to clients (sw.js:179-196); the
  page handler routes to a pull/flush (`companion.ts:307-320`). The SW
  holds no credentials and no IDB (sw.js:159-163) — no sync work in the
  worker itself (**certain**).
- **Navigation race** 300 ms cached-vs-network (sw.js:218-236) affects
  cold boots only, not steady-state input.
- No synchronous SW work that could delay UI responses: fetch handling
  is response-streaming only; the heaviest SW-thread work is the install
  precache fan-out (**certain**).

---

## Top suspected mechanisms

1. Per-chunk walk pipeline — every chunk emits (full Shell/timeline
   re-render via `useLocalStoreVersion` + `setWalkProgress`) and
   invalidates (~18 `dayView` full scans with all-template RRule
   expansion), with delta fact chunks additionally re-reading and
   re-projecting the whole journal per chunk (session-lane.ts:736-798,
   733; App.tsx:105) → symptoms (a)+(b) → **likely** (mechanism certain;
   phone wall-times not measured).
2. SSE push-as-trigger refires per event with single-flight-only
   coalescing and no inter-pull gap/backoff — an event storm runs
   back-to-back health+flush+probes+walk cycles on the main thread while
   the user types (companion.ts:290-295, 166) → symptoms (a)+(b) →
   **likely** (storm frequency depends on live server write rate).
3. Replica-existence races on edit — full-replace empty window
   (sync-store.ts:444-451) and delta `vanished` deletions landing under
   an open card make `resolveAny` throw `no item matches` (resolve.ts:39);
   server-side twins surface as dead-target dead letters
   (session-lane.ts:1157-1162) → symptom (c) → **likely** (which branch
   fired in each incident not statically determinable).

## Not determinable statically

- Actual phone-side timings: longtask durations per chunk/emit wave,
  keystroke-to-paint latency under sync load, RRule expansion cost for
  the operator's real template count (needs the live longtask
  measurement already planned in tada#3, or a CPU profiler attach).
- Replica sizes on the phone (items / templates / facts / journal rows,
  IndexedDB bytes per store and per SW cache) — determines whether the
  full-replace empty window (Q3.1) is milliseconds or seconds.
- Which of the Q3 branches produced the operator's actual incidents
  (toast vs chip wording would disambiguate: `no item matches "…"` vs
  "a queued change was dropped — …").
- Live SSE event rate from the platform (one event per server write
  dispatch) — determines whether mechanism 2 fires constantly or rarely.
- Whether Android Chrome's storage-pressure eviction has begun throttling
  or trimming the origin's IndexedDB/caches (Q5 accumulation).
- The `build/` untracked directory at repo root and the server-side
  `dist-webapp/assets` retention policy are deploy-tooling facts outside
  this repo's code (the 3-generation observation is issue-side context).
