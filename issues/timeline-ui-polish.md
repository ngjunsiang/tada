# Timeline UI polish — design language & component library

Opened: 2026-10-13, on branch `explore/single-column-sidebar` (vertical-timeline exploration).
Status: **resolved 2026-10-14** — design language + component library landed on this branch:
`packages/web/src/components/ui/` (tokens.css, ui.css, Button/Chip/Card/Input/Check/Tab,
smoke-tested in test/ui.test.tsx); styles.css purged of the legacy day-view/frame CSS and
rewritten as layout-only on tokens; sticky-header scrim + float family tokenized;
ItemDetail has its own panel skin (`detail-card--panel`); ReviewView takes `embedded`;
DayView/Frame deleted (the branch's design won and replaces main's). Bonus fix: day
windows/labels now refresh at midnight rollover (`useToday` hook) — caught live during
the visual pass. All 10 backlog items below are done.

## Why this needs its own session

The vertical timeline was built as a UX experiment: correctness and interaction design first,
styling reused opportunistically from the old day-view (`.chk`, `.tag`, `.chip`, `.mini`,
`.primary`, task/event/occurrence palette variables). That produced several small
inconsistencies that are each trivial to patch but jointly call for a **design language**
(tokens: type scale, spacing, radii, semantic colors) and a small **component library**
(Button, Chip, Card, Field, FloatingAffordance) before more per-patch CSS makes them worse.

## Surface inventory (what exists today)

- Views: `TimelineView` (past/afloat/future rail), `ItemDetail` (`modal` + `panel` variants),
  `ReviewView` (panel content), `SearchBar` (topbar dropdown).
- Buttons in the wild: `primary`, `danger`, `mini`, `chk` (checkbox), `star`, `unsched`,
  `tl-dayadd` (26px square), `tl-addcancel` (26px square), `tl-more` / `tl-nowpill` (pill),
  `tab`, `today-btn` (legacy).
- Chips in the wild: `.tag`, `.chip`, `.when-chip`, `.tl-daychip`, `.count`, outcome chips.
- Cards: `.tl-card` (floating/sched/occ/done variants), legacy `.frame-row`, `.dialog`,
  `.tl-frame`.
- Inputs: `.search-input`, `.tl-addform` fields, `.act-line` fields, `.resched-box`,
  date/time pickers.

## Polish backlog

1. **Button system.** One `<Button>` with `variant` (primary / quiet / danger / ghost) and
   `size` (sm 26px / md), replacing the seven ad-hoc button classes. Known offender that
   motivated this: the add-form "×" was visibly smaller than neighbouring buttons (patched
   ad hoc via `.tl-addcancel`; the general problem remains everywhere else).
2. **Chip/tag system.** `<Chip>` with tone (neutral / accent / good / bad) + count variant;
   fold `.when-chip`, `.tl-daychip`, `.count`, `.tag` into it.
3. **Card system.** `<ItemCard>` primitive with kind variants (floating / task / event /
   occurrence / done) shared by timeline rows; decide the fate of legacy `.frame-row` /
   `.block` styles once `DayView`/`Frame` are deleted (they are kept only for comparison on
   this branch).
4. **Field/input system.** One field style (height 26–28px, focus ring) for search, add
   forms, act-lines, reschedule boxes; today each drifts slightly.
5. **Floating affordances.** now-pill, toast, drag-ghost share "floating overlay" language
   (elevation, blur, radius); extract a common style token set.
6. **Sticky header treatment.** `.tl-dayhead` sticks with transparent background — label/+
   float over scrolling cards; needs a defined scrim/blur treatment from the design language.
7. **ReviewView embedding hack.** `.tl-side-review .review-view > h3 { display:none }` hides
   the panel-duplicated heading; give `ReviewView` an `embedded` prop instead.
8. **ItemDetail panel variant styling.** `.dialog-panel` is a pile of resets against
   `.dialog`; should be its own component skin.
9. **Type & spacing scale.** Gutter is 76px desktop / 58px phone, labels 10–12px, cards
   13–14px — define the scale once; phone gutter alignment (`tl-day, .tl-now` override) is
   duplicated per-breakpoint.
10. **Color semantics.** Task/event/occurrence palette vars come from the old day view;
    promote them (plus done/cancelled/afloat states) into documented tokens.

## Explicitly deferred (decisions already made)

- **Infinite scroll / memory management** — ruled 2026-10-13: keep the `↑ older` / `↓ later`
  window pills as the deliberate rendering bound (±35-day cap).
- Open questions, not commitments: auto-collapsing done days after N days; gutter
  "expandability" beyond collapse; review-while-browsing flow (panel stack currently
  review → detail → pop).

## Acceptance for the polish session

- One source of truth per primitive (button/chip/card/field/floating) in
  `packages/web/src/components/ui/` (or similar), consumed by the timeline views.
- No per-feature one-off button/chip CSS classes left in `styles.css` except documented
  tokens.
- Visual pass at 1366px and 390px, including the sticky-header overlap case and the add
  form's zero-shift behavior.
- Tests still green; old `DayView`/`Frame` deleted only if a decision to drop them lands.
