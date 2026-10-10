# TickTick → tada import — prompt for the migration session

You are importing the user's full TickTick history into **tada**, a local-first
todo app already built and working at `~/ngjunsiang/tada/`. Read this fully
before touching anything; the sharp edges are in **§5** and they bite.

---

## 1. Environment

- Machine: Arch Linux, timezone **Asia/Singapore** (+08). Node 26 / npm 12.
  No bun, no pnpm. Repo: `/home/kureshii/ngjunsiang/tada` (git).
- The `tada` CLI is on PATH (wrapper `~/.local/bin/tada` → repo's
  `packages/adapters/dist/bin/tada.js`). If `command -v tada` fails:
  `cd ~/ngjunsiang/tada && npm install && npm run build`.
- Data store (the live one): `~/.local/share/tada/` — currently **empty**
  (fresh install, zero items). Override with `TADA_HOME` only for experiments;
  the real import goes to the default location.
- `ticktick-cli` (command name `ticktick`) is installed and authed. Surface:
  `task | project | tag | habit | focus | countdown`, `--help` works.
  Export was made by `ticktick-cli 0.1.14`.

## 2. Sources of truth — read these first

- `~/ngjunsiang/tada/PRD.md` — the spec. §5 (data model) and §6 (lifecycle)
  are the contract. Don't deviate without noting the deviation.
- `~/ngjunsiang/tada/reference/ticktick-20261010T2233/README.md` — the decoded
  TickTick export format + field-by-field mapping notes. **This is private
  data; it is gitignored — never commit it or any TickTick content.**
- `~/ngjunsiang/tada/README.md` — CLI tour.

The export (7.7 MB) lives at
`~/ngjunsiang/tada/reference/ticktick-20261010T2233/`:
`projects.json`, `project-groups.json`, `projects-data/<projectId>.json`
(`{tasks, columns}` — current state), `completed/<projectId>.json` (history;
**overlaps projects-data**), `tags.json`, `manifest.json` (per-project counts
— your reconciliation target), `habits.json` (empty), `countdowns.json`,
`preference.json`.

## 3. Mapping (decided)

| TickTick | tada |
|---|---|
| open task, no `startDate` (38) | floating item (no `start`) |
| open task with `startDate` (26; 13 all-day) | scheduled item; all-day → `09:00` local |
| open task with `repeatFlag` (12) | **series template** in `series/`, `recurrenceRule` = repeatFlag minus the `RRULE:` prefix |
| completed task records (10,142) | historical item in `items/` **plus** entry in `snapshots/<local-day>.json`, keyed on the task's local-day `completedTime` |
| project membership | tag on the item (project name, including for `closed` projects) |
| tags | tags, as-is (hierarchy `action → buy/contact/review/write` needs no special handling: tasks carry child names) |
| `desc` and `content` | merge into `notes` (both may exist independently) |
| checklist `items[]` | bullet lines appended to `notes` (subtask state dropped — v1 non-goal) |
| `priority`, `reminders` | **dropped** (v1 non-goals) |

## 4. How to write the data

**Do not loop `tada add`/`tada done` 10k times**, and do not try to backfill
history through `tada done` — it stamps `completedAt` with *now* by design.
Instead write a one-off Node script (ESM) that drives the real store
implementation, which validates every write against the zod schemas and writes
atomically:

```js
import { FileStore } from '/home/kureshii/ngjunsiang/tada/packages/adapters/dist/index.js'
const store = await FileStore.open() // → ~/.local/share/tada
await store.putItem(item)            // items/<uid>.json  (schema-validated)
await store.putTemplate(template)    // series/<uid>.json
await store.appendSnapshotEntries(date, entries, 'Asia/Singapore') // dedupes by uid
```

Batch snapshot entries **per local day** and append once per day — the day
file is written in one shot (see §5.3 of the PRD for the shape; `FileStore`
produces 2-space pretty JSON + trailing newline).

Keep a mapping file `~/.local/share/tada/import/ticktick-map.json`
(`ticktickId [+ completedTime] → tada uid`) as you go, so a re-run can skip
already-imported records. Idempotent re-runs are mandatory — you will not get
10k records right on the first pass.

Generate uids with `import { v7 as uuidv7 } from 'uuid'` (resolvable from the
repo; `crypto.randomUUID()` v4 is also schema-legal).

## 5. Sharp edges — these are the ones that bite

1. **UTC → local conversion.** TickTick `startDate`/`completedTime` are UTC
   instants (`…T09:00:00.000+0000`) with a per-task `timeZone`. tada's `start`
   and `completedAt` are **naive local wall-clock** strings in the item's zone.
   `2027-03-01T09:00Z` in Asia/Singapore → `"2027-03-01T17:00"`. Convert with
   Luxon (available in the repo): `DateTime.fromISO(s).setZone(task.timeZone).toFormat("yyyy-MM-dd'T'HH:mm")`.
   The snapshot a completion lands in is the **local day** of that conversion.
2. **Dedupe keys.** `completed/` overlaps `projects-data/`. Open tasks: dedupe
   by TickTick id. Completed history: dedupe by **id + completedTime** —
   recurring tasks completed N times are N records sharing one id.
3. **The rollover sweep is always on.** Every `tada` command auto-floats any
   *open, scheduled, task-kind* item whose start day is in the past (adds a
   `recoveries` marker). This is PRD §6.2 behavior, not a bug: after import,
   yesterday's undone scheduled tasks will legitimately sit in the floating
   frame with `↩×1`. Events are never swept. Old *completed* tasks are never
   swept.
4. **Same-millisecond UUIDv7s share prefixes** — with 10k records, 8-char uid
   prefixes are ambiguous. Always script against full uids (the map file).
5. **Snapshots are append-only, immutable.** Never rewrite a day file after
   the fact; if a day's import is wrong, fix the script and re-run into a
   wiped `~/.local/share/tada` (safe while the store holds nothing else —
   confirm with the user before ever wiping).
6. **Series semantics differ slightly.** TickTick `repeatFrom: "1"` anchors
   the next occurrence on completion; tada v0.1 templates expand from a fixed
   `start` anchor (dtstart). Acceptable approximation — note it, don't fight it.
   Completed occurrences of recurring tasks import as plain history (§3); the
   template serves future occurrences.
7. **ticktick-cli caveats** (documented in the export's `manifest.json`):
   `--status=-1` (abandoned) is broken and abandoned tasks are **not in the
   export at all**. Before the TickTick account is wound down, the user must
   eyeball the abandoned smart-list in the TickTick UI. Flag this in your
   final report; it is a user action, not something you can script.
8. Validation is free: any file that fails the zod schema makes `FileStore`
   throw with the filename on next read. `cd ~/ngjunsiang/tada && npm test`
   must stay green (33 tests) — you are not changing core.

## 6. Expected shape after import (verification target)

```
~/.local/share/tada/
  items/     10,194 files   (10,142 completed + 52 open; the 12 recurring
                             open tasks become templates, not items)
  series/    12 files       (recurring templates)
  snapshots/ ~2,500 files   (every local day 2019-11…2026-10 with ≥1 completion)
  import/    ticktick-map.json
```

- `tada list --floating` → 38 items (minus any that were scheduled in the past — see edge §5.3).
- `tada list --all | tail` → items + `series (12)` section.
- `tada review 2019-11-20` → ≥1 entry in "done this day".
- `tada search "journalling"` → hits across item/series/snapshot sources.
- Spot-check 3 days against `ticktick` CLI and/or the export JSONs: same
  titles, same local times, same day buckets.
- `manifest.json` totals are your counts oracle: `tasks_open: 64`,
  `tasks_completed: 10142`.

Example completed item (items/):

```json
{
  "uid": "0192…", "kind": "task", "title": "…",
  "notes": "merged desc/content; checklist bullets", 
  "start": "2020-06-15T17:00", "duration": "PT30M",
  "timeZone": "Asia/Singapore", "status": "confirmed",
  "tags": ["51 Errands", "buy"], "refs": [], "recoveries": [], "reschedules": [],
  "completedAt": "2020-06-15T23:44",
  "createdAt": "2020-06-01T09:00", "updatedAt": "2020-06-15T23:44"
}
```

(`duration` default `PT1H` when TickTick had none; `createdAt` from
`createdTime` converted to local.)

## 7. House rules

- Never commit TickTick content, the reference dir, or the user's real store
  contents. Repo commits only for code/doc fixes you actually make.
- If you must deviate from the mapping in §3 or find data that doesn't fit the
  schema, stop that record, continue the import, and report the exceptions
  with counts and examples at the end.
- End your run with: final counts per directory vs §6, exception list,
  the abandoned-tasks reminder (edge §5.7), and a reminder that
  `~/.local/share/tada/` still needs adding to the rclone backup coverage
  (`~/ngjunsiang/backmeup/backup-hidden.sh`, PRD §9.5).
