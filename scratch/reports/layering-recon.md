# tada web UI — overlay layering recon (read-only)

Worktree `/home/kureshii/ngjunsiang/tada-fixes-wt` @ `81922fa`
(`fix/follows-modal-layering-retired-items`). All paths relative to
`packages/web/src/` unless prefixed. Verified against source only; no app
was run (read-only recon). React version: **react ^19 / react-dom ^19**
(`packages/web/package.json`, dependencies block) — portals and stacking
semantics are unchanged from 18; React 19 has no native modal primitive and
nothing in 19 alters paint order, so every option below is version-safe.

**The one-sentence answer:** tada has no layering system — 11 hand-picked
raw z-index integers in a single CSS file, zero portals, and pick mode is a
banner without a backdrop — so the now-chip (z 6) keeps floating above the
pick-mode timeline and bleeds through translucent modal scrims, and the
fix that covers the *class* is a named z-scale + a state-driven suppression
rule, not a point patch.

---

## 1. Overlay inventory

How z-index is assigned today: **raw integer literals, all in one file**
(`styles.css`), no tokens, no Tailwind, no CSS modules, no inline styles,
**no `createPortal` anywhere in `packages/web/src`** (grep: zero hits) —
every surface renders in-tree. The only "system" is pairwise prose comments,
e.g. `.overlay--confirm` — "the z-index sits over the detail card's 40"
(`styles.css:142-144`); auth banner "above pick mode" (`styles.css:50-51`);
update banner "under pick mode" (`styles.css:52-54`). No prior z-index /
overlay / modal incidents in git history (`git log --grep` over
z-index/overlay/modal/layer/nowpill/pick: only feature commits §10.35/§10.36/
§10.44/§10.47/§10.74 that *introduced* these surfaces; no fix commits).

| # | Surface | Component (file:line, render) | CSS (file:line) | Position | z | Portal | Trigger | Mobile vs desktop |
|---|---------|-------------------------------|-----------------|----------|---|--------|---------|-------------------|
| 1 | **Follows "modal" = pick banner** (`pick what "X" follows on from` + cancel) | `App.tsx:337-348` (role="status") | `.pick-banner` `styles.css:41-48` | `fixed`, top `--topbar-h + --sp-2`, centered, max `min(92vw,40rem)` | **50** | no | `openPick` (`lib/pick.ts:21-23`) → `setPickHandler` (`App.tsx:146-149`) → `setStack([])` + `setPick` | same both; `--topbar-h` kept by ResizeObserver (`App.tsx:118-126`). **No backdrop — timeline below stays interactive (the pick surface)** |
| 2 | Auth banner (PWA, session expired) | `App.tsx:350-360` | `.pick-banner` + `.auth-banner` `styles.css:50-51` | fixed top (family) | **55** | no | `setSessionExpiredHandler` (`lib/session.ts:12`, fired from sync lane probes) | same both |
| 3 | Auth banner webapp + LoginPanel host | `App.tsx:365-378`, `components/LoginPanel.tsx:24+` | as above + `.login-panel` `styles.css:529-556` | fixed top (family) | **55** | no | companion BFF session probe (`lib/companion.ts:193`) | banner grows tall with the login form; phone-width wrapping |
| 4 | Companion offline banner (OF-41-adjacent read-cache posture) | `App.tsx:382,442-453` (`CompanionOfflineBanner`) | `.pick-banner` only — **`.offline-banner` has no CSS rule** | fixed top (family) | **50** | no | `syncStatus === 'offline'` in webapp mode | same both |
| 5 | Update banner (SW "new version deployed") | `App.tsx:384-394` | `.update-banner` `styles.css:52-54` | fixed top (family) | **45** | no | `setUpdateHandler` (`lib/update.ts:32`) from SW watch (`lib/sw-register.ts`; Electron never registers — `main.tsx:17-27`) | same both |
| 6 | **Item detail modal** (also hosts the error-line state) | `App.tsx:313-319` → `ItemDetail.tsx:949-953` (variant `modal`; panel skin at `:940-946`); error line `ItemDetail.tsx:359` | `.overlay` `styles.css:125-130` (backdrop `var(--overlay)`: **translucent**, `rgb(20 16 10 / 35%)` day / `rgb(0 0 0 / 60%)` night — `ui/tokens.css:62,164`); card `styles.css:131-135` | `fixed inset 0`, flex top-aligned; card max-h 86vh | **40** | no | `openDetail` (`lib/detail.ts:10`) → `setDetailHandler` (`App.tsx:135`); also search hits, chain links, deep links | desktop ≥901px: **inline side panel** instead (`variant="panel"`, `App.tsx:306-310`, no overlay); phone: full modal. Backdrop click closes (`ItemDetail.tsx:949` `onClick={onClose}`) |
| 7 | Blocked-done confirm (out-of-order done) | `App.tsx:398-419` | `.overlay.overlay--confirm` `styles.css:144-145` (z comment at 142-143) | fixed inset 0, translucent scrim | **50** | no | `confirmBlockedDone` (`lib/confirm.ts:27-30`) wired at `App.tsx:137-145` | same both |
| 8 | Quick-add card (launcher/share "add floating item") | `App.tsx:321-323` → `components/AddFloating.tsx:130-133` | `.overlay` (z 40) + `.detail-card--add` `styles.css:370` | fixed inset 0 | **40** | no | `setAddHandler` (`App.tsx:155-162`), launcher/share deep links (`lib/launch.ts`) | desktop: side-panel variant (`App.tsx:270`), no overlay. Draft persistence debounced (`AddFloating.tsx:17,50-56`) |
| 9 | Review sheet (phone) | `App.tsx:325-335` | `.tl-side.narrow` `styles.css:394-402` | `fixed inset 0`, **opaque** `var(--bg)` | **40** | no | review tab (`App.tsx:243-244`) | desktop ≥901px: in-flow side column (`App.tsx:306-310`) — no overlay at all |
| 10 | **Timeline "now" chip** (`▲/▼ now`) | `components/TimelineView.tsx:967-976` (sibling of `.tl-scroll`, inside `.tl-main`) | `.tl-nowpill` `styles.css:339-347` — `position:absolute; z-index:6`; phone `styles.css:494-497` → `position:fixed; bottom: sp-8 + safe-area`; phone `.top` variant `styles.css:498-501` → `fixed; top: topbar-h + sp-2` | absolute (desktop) / **fixed** (phone ≤720px) | **6** | no | scroll geometry (`updateNowPill`, `TimelineView.tsx:822-832`; `nowPillFor` :457-462); `▼ now` = bottom variant = browsing the past | desktop: absolute inside `.tl-main` (effectively viewport-pinned because `.tl-main` fills the viewport); phone: fixed to viewport. Has `backdrop-filter` (`styles.css:344`) |
| 11 | Toast (error + info; dead-letter also toasts via `reportError`) | `App.tsx:423` (handler `App.tsx:128-131`, 4000 ms) | `.toast` `styles.css:412-419` | `fixed`, bottom center — **same viewport slot as the chip** | **50** | no | `reportError`/`reportInfo` (`lib/toast.ts:10-20`); every mutation's `onError` (`hooks.ts:196,212,230`) | same both; `max-width: 70vw` |
| 12 | Sync status chips incl. **dead-letter chip** | `components/SyncStatusChip.tsx:91-92,113-127` (`DeadLetterChip`), rendered in topbar `App.tsx:280` | **no `.sync-chip` rule anywhere** — rides `.topbar-left` flex (`styles.css:76`); phone topbar is the layer | in-flow inside topbar | **inherits topbar** (10 on phone — `styles.css:456`) | no | sync lane error kinds (`lib/sync-engine.ts`); 15 s auto-retire (`SyncStatusChip.tsx:16,114-119`) | phone: sticky topbar (`styles.css:456`); desktop: static header row |
| 13 | ☰ menu sheet (phone search) | `components/MenuButton.tsx:44-50`, rendered inside `nav.tabs` → **DOM descendant of `.topbar`** (`App.tsx:294`) | `.menu-sheet` `styles.css:463-469` | `fixed`, below topbar, `max-height: 100dvh - topbar-h` (can reach viewport bottom) | **25** — but see §2: trapped in the topbar's stacking context | no | ☰ tap, phone matchMedia ≤720px (`App.tsx:109`) | phone only (the `MenuButton` renders only when `phone`) |
| 14 | Search dropdown (desktop bar) | `components/SearchBar.tsx:150-170` | `.search-drop` `styles.css:88-94` | `absolute` under the field, `max-height: 68vh` | **30** | no | typing ≥2 chars | desktop/tablet only (phone uses #13); on desktop the topbar is static (no SC) so 30 competes at root |
| 15 | Tag picker dropdown (detail card) | `ItemDetail.tsx:427` (anchor) / `:473,497` (menu) | `.detail-tagadd` `styles.css:161`; `.tagadd-menu` `styles.css:163-169` | `absolute` under the field | **5** (inside #6's stacking context) | no | "+ tag" pill in detail card | same both; only meaningful inside the detail surfaces |
| 16 | Drag ghost (dnd-kit DragOverlay) | `TimelineView.tsx:978-980` | `.drag-ghost` `styles.css:405-411` — **no z-index, no position of its own**; dnd-kit applies inline `position: fixed` | fixed (inline, z auto → 0) | **0** | no | drag-to-schedule (`TimelineView.tsx:777-794`) | desktop mainly (phone drag rare) |
| 17 | Platform panel + transparent click-catcher (**Electron only**) | `components/PlatformPanel.tsx:217-220`, opened from `PlatformStatus` `App.tsx:279` | `.platform-backdrop` `styles.css:423` (**transparent**, catches outside clicks); `.platform-panel` `styles.css:424-430` | fixed top-right / fixed inset 0 | **45** / **44** | no | topbar "mg · status" pill; Electron runtime only (`App.tsx:85,279`) | Electron only; web/PWA never render it |
| 18 | ErrorBoundary fallback ("couldn't open item" / "something went wrong") | `components/ErrorBoundary.tsx:39-59` (role="alert") | **`.error-boundary` has NO CSS rule** — unpositioned, z auto | static, in-flow | **auto (0)** | no | lazy-chunk load failure / render crash (`App.tsx:315` wraps phone detail; `App.tsx:301` wraps timeline) | phone: renders at the END of `#root` (after `.tl-layout`) = bottom of the page — exactly where the chip floats |
| 19 | Sticky day heads (content-level float) | `TimelineView.tsx:562-636` | `.tl-dayhead` `styles.css:276-287` (children scrimmed + `backdrop-filter`) | `sticky; top: --sp-5` (desktop) / `topbar-h + sp-2` (phone, `styles.css:482`) | **2** | no | always during scroll | phone offset under pinned bar |
| 20 | Topbar itself | `App.tsx:276-296` | `.topbar` `styles.css:65-73`; phone `position: sticky; z-index: 10` `styles.css:456` | static (desktop) / sticky (phone) | **10** (phone) | no | always | phone only sticky |

Non-overlay notes: quick-add on the timeline is **in-flow** — the afloat
frame's add form (`TimelineView.tsx:708-730`) and the per-day inline add
form (`TimelineView.tsx:576-623`) — no floating quick-add bar exists; the
review surface on desktop is in-flow (`ReviewView.tsx` inside
`.tl-side`, `App.tsx:252-262`). `@memogarden/appkit` renders **no UI**
(no position/z-index/createPortal hits in `packages/appkit/src`).

**Electron chrome:** the shell uses the **native OS frame** —
`packages/electron-shell-template/src/shell.ts:144-156` creates a plain
`BrowserWindow` (no `frame: false`, no `titleBarOverlay`, no injected DOM
controls). The only Electron-specific *renderer* surfaces are #17 plus the
`PlatformStatus` topbar pill (`App.tsx:279`). Since Electron loads the same
web build, every packages/web fix covers desktop too. Tray is OS-level
(`lib/tray.ts`), not DOM.

---

## 2. Stacking-context analysis

**Who creates stacking contexts (all in `styles.css` unless noted):**

- `.topbar` **on phone only**: `position: sticky; z-index: 10`
  (`styles.css:456`) → SC. **Traps #13**: `.menu-sheet` (z 25) is a DOM
  descendant of `.topbar` (`MenuButton` renders inside `nav.tabs`,
  `App.tsx:294`), so its real layer is the topbar's 10 — its 25 is
  illusory. Harmless today (10 < 40 overlays, > 6 chip) but a trap: any
  future sibling parked at z 11-24 would silently beat the sheet.
- `.overlay` (#6/#8) and `.overlay--confirm` (#7): `position: fixed` + z
  → SCs; their translucent scrim (`var(--overlay)`, `ui/tokens.css:62,164`)
  is painted at their layer; everything z<40 under them shows through
  **dimmed but visible**, and pointer events land on the backdrop
  (`ItemDetail.tsx:949` closes the modal on backdrop tap).
- `.tl-main` (`styles.css:265`): `position: relative` with `z-index: auto`
  → **not** a stacking context. The now-chip (#10) therefore competes at
  the **root** stacking context with z 6, against all App-level overlays.
- `backdrop-filter` self-contexts (do not trap anything): `.pick-banner`
  (`styles.css:44`), `.tl-nowpill` (`styles.css:344`), `.tl-dayhead > *`
  (`styles.css:284-285`).
- Leaf opacity dims (`ui/ui.css:110-113` `.ui-card.is-done/-cancelled/
  -dragging/-muted`) — SCs on leaf cards only; harmless.
- No `transform` / `filter` / `will-change` / `contain` / `perspective`
  exists on `#root`, `.tl-layout`, `.tl-main`, or any overlay ancestor —
  **no fixed-position trap** for App-level overlays; all of #1-#9, #11-#12,
  #17-#18 live in the root SC.

**Effective layer table (root SC, high → low):**

55 auth banner · 50 pick banner = blocked-done confirm = toast =
offline banner (ties broken by DOM order — toast/confirm/platform render
after the banners, `App.tsx:337→423`) · 45 update banner = platform panel ·
44 platform backdrop · 40 detail/add overlay = review sheet · 30 search
drop (desktop) · 25 menu sheet — *effectively 10 via topbar trap* ·
10 topbar (phone) · **6 now chip** · 5 tag menu (inside overlay SC) ·
2 day heads · 0 drag ghost / content / ErrorBoundary fallback.

**Why the chip "wins" over the follows-modal today — two distinct
mechanisms, both operator-reachable:**

1. **Pick mode has no backdrop at all.** The "modal" the operator tapped
   into is only the z-50 banner strip (`App.tsx:337-348`); pick mode
   *deliberately* keeps the timeline interactive (title-clicks are the pick
   surface — `setPickHandler` clears the card stack, `App.tsx:146-149`;
   cards go read-only, `TimelineView.tsx:157-166`). The chip (z 6, fixed
   bottom on phone) paints above the un-layered timeline content (z auto)
   and nothing ever covers or suppresses it: it stays visible and tappable
   for the whole pick session. That is the screenshot-1 collision — a
   **state-suppression gap**, not a paint-order bug.
2. **Against real overlays, the chip is under the layer but visually
   present.** Detail/add/confirm overlays sit at z 40/50 > chip 6, so the
   chip paints *beneath* the translucent scrim — but `--overlay` is only
   35% day / 60% night opacity, so the chip shows through the dim,
   floating "over the modal region" visually, while the backdrop
   intercepts its taps (a tap there closes the modal instead of jumping to
   now). That is the operator's "the modal blocks the Now floating chip"
   while the chip visibly floats over it — and it recurs for every blocking
   overlay including the error state inside the detail modal
   (`ItemDetail.tsx:359`).
3. **One genuine paint-order inversion:** the ErrorBoundary fallback
   (#18) is unpositioned in-flow content (no CSS at all). On the phone it
   renders after `.tl-layout` — bottom of the page — and the chip (z 6)
   paints **over** it. `App.tsx:313-318` also means a crashed phone detail
   card renders the fallback *without* any `.overlay` chrome. This is the
   most plausible "the chip overlaps a dead-letter/error modal" screenshot
   mechanism (candidate (a) below); the dead-letter chip itself (#12) lives
   in the topbar (z 10 > 6), so a direct chip-over-dead-letter-chip
   inversion is not possible — but the nowpill's phone `.top` variant pins
   just below the topbar (`styles.css:498-501`) and races `--topbar-h`
   when a long dead-letter message rewraps the bar (ResizeObserver,
   `App.tsx:118-126`), which can transiently overlap the bar's lower edge.

---

## 3. Collision matrix

Legend: **BROKEN** = wrong z-order or unsuppressed float; *fine* = correct
today; (op) = operator-screenshot-verified; (t) = theoretical.

| A (upper in pair) | B | Verdict | Note |
|---|---|---|---|
| now chip (6) | pick banner mode (50 + interactive timeline) | **BROKEN (op)** | chip floats over the pick surface; no backdrop; chip tappable during pick |
| now chip (6) | detail/add overlay scrim (40, translucent) | **BROKEN (op)** | chip visible through 35%/60% scrim, non-interactive; backdrop tap closes modal |
| now chip (6) | blocked-done confirm scrim (50, translucent) | **BROKEN (t)** | same bleed-through |
| now chip (6) | ErrorBoundary fallback (z auto, phone page bottom) | **BROKEN** | chip paints over the error alert; fallback also lacks modal chrome |
| now chip (6) | toast (50, same bottom-center slot) | *fine paint-order, same-slot conflict* | opaque toast covers chip 4 s, chip pops back after; (op-reachable) |
| now chip (6) | review sheet (40, opaque inset 0) | *fine* | chip fully covered |
| now chip (6) | menu sheet (25→10 via trap) | *fine* | sheet may reach viewport bottom; covers chip |
| now chip (6) | dead-letter/topbar chips (10) | *fine, minor race (t)* | topbar wins; `--topbar-h` rewrap race only |
| now chip (6) | sticky day heads (2) / content | *fine (by design)* | pill over day heads intended |
| drag ghost (0) | day heads (2) / chip (6) | **BROKEN (t, minor)** | ghost paints under sticky headers and the pill mid-drag |
| pick banner (50) | auth banner (55) | *fine (intended)* | auth "above pick mode" — but they overlap at the same slot |
| pick banner (50) | offline banner (50, later DOM) | **BROKEN (t)** | both z 50, same slot; offline wins by DOM order; double-banner garble (pick while offline, webapp) |
| pick banner (50) | update banner (45) | *fine (intended)* | update "quietest of the family" hides behind pick |
| toast (50) | pick banner / confirm (50 ties) | *fine* | toast renders last (`App.tsx:423`) → wins ties |
| platform panel (45) + backdrop (44) | detail overlay (40) | *fine* (t, electron) | backdrop covers modal; outside click closes panel first (`PlatformPanel.tsx:217`) |
| auth banner (55) | platform panel (45) | **BROKEN (t, electron)** | same top region; overlap on < ~1000px-wide windows |
| menu sheet / search drop (10/30) | overlays (40+) | *fine* | overlays cover them |
| tag menu (5) | card content / chip | *fine* | inside overlay SC; no geometric overlap with chip (panel variant is desktop-only) |

Operator-reachable set: pick×chip, scrim×chip, toast×chip, fallback×chip.
The rest are structural-latent (reachable after an offline deploy boundary,
a webapp offline pick, or on Electron).

---

## 4. Structural fix options

### Option A — named z-scale tokens + state-driven float suppression (recommended)

1. **Single token scale in `ui/tokens.css`** (values may keep today's
   integers; the point is *names*, so comparisons stop being prose):
   `--z-dayhead: 2; --z-menu-chip: 5; --z-float-chip: 10; --z-topbar: 20;
   --z-sheet: 30; --z-modal: 40; --z-modal-top: 50; --z-banner: 60;
   --z-banner-urgent: 70; --z-toast: 80;` and every rule in `styles.css`
   switches to `z-index: var(--z-…)` — one mechanical pass, ~12 rules.
   Document the rule: *a surface may only use its named token; anything
   new must take a token or add one to the file with a comment*.
2. **Float suppression**: `Shell` already owns every state that matters
   (`pick`, stack, `blockedDone`, banners) — set
   `data-float-hidden="1"` on `document.documentElement` (or a class on
   `#root`) whenever a blocking surface is active (modal/confirm open **or**
   pick mode), and one CSS rule retires the chip:
   `[data-float-hidden] .tl-nowpill { display: none; }`. Toast stays above
   by scale.
3. **Give the ErrorBoundary a positioned skin** (`.error-boundary` rule:
   the phone `label="item"` instance should render in an `.overlay`-style
   fixed shell, or at minimum `position: relative; z-index: var(--z-modal)`)
   so it stops being z-auto page-bottom content.

Pros: smallest diff that fixes the *class* — every pair in §3 is decided
by a name, the chip/ghost/heads-vs-scrim inversions all collapse, pick
mode gets a real suppression rule, dark mode is untouched (tokens already
theme), OF-41 read-only gate untouched (it lives in hooks + the offline
banner, which keeps its z), mobile 390×844 and desktop covered by the same
rules, no DOM moves so no test churn. Cons: suppression is convention-based
(a future overlay must remember the data attribute — mitigate by deriving
it from `stack.length || pick || blockedDone` in one `useEffect`); the
banner-rail same-slot overlap (#4 vs #1) is resolved by scale, not by
layout (two visible banners still stack — acceptable: they already guard
each other, `App.tsx:382`); portals still absent so the menu-sheet SC trap
remains (harmless, now documented).

### Option B — single overlay root + portal layer manager

Add `<div id="overlay-root">` after `#root` (`index.html:31`); inside it,
fixed full-viewport layer containers ordered by one scale: `chip < scrim <
modal < banner < toast`; each overlay component portals
(`createPortal`, React 19 — identical semantics to 18, no native modal
primitive, nothing version-blocking) into its layer via a tiny
`lib/layers.ts` singleton (the repo already uses this module-handler
pattern for detail/pick/toast/confirm — `lib/detail.ts:5-10`, `lib/pick.ts`,
`lib/toast.ts`, `lib/confirm.ts`). Pointer-events: the root `none`, layers
`auto`; the chip layer renders `#10`.

Pros: fixes the class *structurally* — a scrim layer between content and
chip makes bleed-through impossible without hiding the chip; new overlays
are forced to declare a layer at the API level; banner rail becomes real
sibling ordering (no DOM-order ties); kills the menu-sheet trap if the
sheet moves into the root. Cons: largest diff (9 components + their jsdom
tests need portal containers; RTL portal testing is fine but noisy); dnd-kit
`DragOverlay` (#16) should stay in-tree (it needs DndContext DOM proximity);
the pick-mode backdrop problem *still* isn't solved by portals alone —
pick mode can't have a capturing scrim because the timeline must stay
tappable, so it still needs the suppression rule from Option A; two
sources of truth (layer z + in-tree CSS) during migration. Right call if
more overlay kinds are planned (the PRD keeps adding them); heavier than
today's bug needs.

### Option C — CSS-only z corrections (pair-fix, included for completeness)

Raise the chip's *semantic* slot and patch the three broken pairs by hand:
`.tl-nowpill { z-index: 3 }` under day-heads' 2? no — keep 6 but give
`.overlay` an opaque-enough scrim, hide the chip under `.overlay`
(`.overlay ~ *` doesn't generalize; needs `body:has(.overlay) .tl-nowpill
{ display:none }` — `:has` is fine in 2026 browsers) and the same
`body:has(.pick-banner)` rule for pick mode; position the ErrorBoundary
fallback.

Pros: zero JS, ~15 CSS lines, no component changes. Cons: `:has()` keyed
on classnames is string-coupled (a renamed class silently breaks
suppression); same-slot banner ties remain; reads as magic; **smallest
possible but not structural** — the next overlay author repeats today's
bug. Verdict: acceptable as a stopgap, not as the fix.

### Recommendation

**Option A.** It is the smallest change that converts tada's z assignment
from 11 anonymous integers + prose comments into a named, documented scale,
and it fixes every BROKEN row in §3 (the pick×chip pair via suppression,
the scrim pairs via chip-below-scrim-by-convention + the existing translucent
scrim reading correctly once the chip is gone, the fallback pair via a
real skin, the banner ties via explicit scale). Option B's portal root is
the right *next* architecture if overlay kinds multiply, and nothing in
React 19 blocks either path; Option C is the fallback if the operator
wants a one-commit patch today. Constraints check for A: 390×844 (chip is
phone-fixed — suppression rule covers it; desktop absolute variant same
rule), dark mode (tokens untouched; scrim alpha unchanged), OF-41 (the
offline banner and sync chips keep their layers; read-only gating lives in
`hooks.ts:163-175` and is z-independent), Electron (shares the web build;
platform panel takes `--z-modal-top`/banner slot — auth banner stays above
by scale).

---

## 5. Where the two reported surfaces live (implementation slices)

**Follows-modal ("pick what … follows on from"):**

1. Entry point (initiating card): `packages/web/src/components/ItemDetail.tsx`
   - `:601-607` — "link a predecessor…" button on the empty `follows` meta
     row; `:604` calls `openPick({ direction: 'predecessor', fixedUid,
     fixedTitle })`.
   - `:660-667` — "link an existing item…" (follow-on direction); `:664`
     calls `openPick({ direction: 'followon', … })`.
   - Detach/insert-between siblings: `:566-572`, `:574-581`; mutation
     `:227-241`.
2. Transport: `packages/web/src/lib/pick.ts:21-23` (`openPick` → module
   handler), registered at `packages/web/src/App.tsx:146-149`
   (`setPickHandler` → `setStack([])` + `setPick(req)`).
3. The visible "modal" is the banner: `App.tsx:337-348` (`.pick-banner`,
   role="status", cancel button) — **no backdrop component exists**.
4. Pick surface: timeline cards go read-only
   (`TimelineView.tsx:157-166, 233-240, 344-345`) and title-clicks pick
   (`TimelineView.tsx:178, 270, 363, 405`); landing handled by
   `App.tsx:196-217` (`onPick` → `queueMutation followon` → reopens card).
5. Escape unwind order: confirm → pick → stack pop (`App.tsx:223-240`).

**Now chip ("▼ now"):**

- Render: `packages/web/src/components/TimelineView.tsx:967-976`
  (aria-label "jump back to now"; `▼` = bottom variant, `TimelineView.tsx:974`).
- Geometry state machine: `nowPillFor` `TimelineView.tsx:457-462`;
  `updateNowPill` `:822-832` (phone uses viewport, desktop the scroller —
  the comment at :818-821 records the phone freeze bug); scroll listeners
  `:869-896`; layout-shift re-check `:899-901`.
- CSS: `styles.css:339-349` (base absolute z 6, top/bottom anchors) and
  phone overrides `styles.css:494-501` (fixed bottom / fixed top under
  `--topbar-h`). The in-flow now-divider line it points back to:
  `TimelineView.tsx:949-951` + `styles.css:322-335`.

Slice guidance: the pair fix lands in (i) `ui/tokens.css` + `styles.css`
(token scale, ~12 z rules), (ii) `App.tsx` (one suppression effect +
`data-float-hidden`), (iii) `styles.css` (one suppression rule) and
(iv) `styles.css` + `App.tsx:315`/`ErrorBoundary.tsx` (fallback skin) —
with the pick banner itself (`App.tsx:337-348`) untouched.
