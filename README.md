# tada

A single-user, local-first todo app and journaling calendar. Every item — task
or event — is a calendar-event record; finished work lands in immutable daily
snapshots; not-yet-done work floats along with you day by day. See
[PRD.md](PRD.md) for the full product spec.

**Status: v0.2 — core domain + CLI + web UI.** Import from TickTick done
(2026-10-11); the horizontal multi-day axis and virtualized scrolling are the
remaining v1 polish.

## Layout

```
packages/
  core/       @tada/core — pure domain logic: zod schemas, command dispatcher,
              rollover, recurrence (RRULE), search, review. No I/O.
  adapters/   @tada/adapters — FileStore (JSON on disk), the tada CLI, and
              `tada serve` (HTTP bridge + web host).
  web/        @tada/web — Vite + React UI: day timeline, floating frame,
              review, search (PRD §7).
reference/    TickTick export (private, gitignored) for the migration.
```

All mutations flow through one command dispatcher in core (PRD §9.2): the CLI
parses argv into a `Command`, the web UI POSTs `{op, args}` to `tada serve` —
both render the same `CommandResult`.

## Setup

```sh
npm install
npm run build          # tsc for both packages
npm test               # node:test via tsx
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

tada list                                     # frame + today
tada list --floating | --day YYYY-MM-DD | --all [--tag …] [--json]
tada schedule <uid> 2026-10-12 09:00          # out of the frame, onto the day
tada done <uid>                               # task → snapshot entry
tada done <series-uid>@2026-10-11T09:00       # materializes the occurrence
tada defer <uid> 2026-11-01                   # hidden until that date
tada focus <uid>                              # pin to top of the frame
tada review [date] [--json]                   # what happened / didn't / floated

tada search "garden north"                    # title+notes+tags, live & history
```

Item refs accept unique uid prefixes (≥4 chars). Series occurrences are
addressed as `<uid>@<YYYY-MM-DDTHH:MM>`.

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

Views: **day** timeline (scheduled blocks, dashed ↻ series occurrences,
done-this-day), the **floating frame** alongside every day (complete, focus ★,
drag onto the timeline to schedule, ⋯ for schedule/defer/remove), **review**
(didn't-happen / move / floated list), and inline **search** in the top bar
with jump-to-day. Click any item title for a read-only detail dialog (notes
included).

Every item is also addressable by URL: `/i/<uid>` on the serve origin opens
the app with that item's detail card (PRD §7.8). The full uuid is the stable
form for shared links — the detail card's **copy link** button produces it —
since unique uid prefixes can turn ambiguous as new items land.

## TickTick sync (transitional, until tada is on mobile)

```sh
node scripts/sync-ticktick.mjs        # also runs daily at 21:30 via a ZCode automation
TADA_SYNC_DRY_RUN=1 node scripts/...  # print the plan, write nothing
TADA_SYNC_NO_PUSH=1 node scripts/...  # pull-only
```

TickTick is master. Pull: new tasks become items/series (same mapping as the
import), edits to open tasks mirror in, remote completions mark the tada item
done with a snapshot entry, and tasks deleted in TickTick are deleted here.
Push: checkoffs made in tada are completed in TickTick first, so the two agree
before pulling. Completed history is append-only and never deleted (the CLI
cannot enumerate old completions anyway); open-task deletion is the one
removal path. Idempotent — state in `~/.local/share/tada/import/ticktick-map.json`
(section `sync`), run log in `import/sync-log.jsonl`. A running `tada serve`
gets its read cache refreshed via `POST /reload` after each run.

### Behaviour worth knowing

- **Rollover** runs on every command: scheduled tasks from earlier days that
  weren't done auto-float back to the frame with a `recoveries` marker; missed
  events stay on their past day until a review says otherwise (PRD §6.2).
- **Snapshots are append-only.** `done` embeds a copy of the item into the
  day's snapshot; done/cancelled items are frozen.
- **`when` parsing**: `2026-10-12` (→ 09:00 default), `2026-10-12 14:30`,
  `today` / `tomorrow` / `yesterday`, bare `HH:MM`. Durations: ISO-8601
  (`PT1H`) or shorthand (`90`, `45m`, `1h30m`, `2d`).
- Exit codes: 0 ok · 1 command error · 2 usage.

## Known limitations

- 8-char uid prefixes are ambiguous for items created within the same
  millisecond (batch imports) — use longer prefixes or full uids there.
- Day view shows one day at a time; the horizontal multi-day axis and
  virtualized day scrolling (TanStack Virtual) are not built yet.
- Direct file edits (or store surgery like the TickTick import) are invisible
  to a running `tada serve` until it restarts — the server caches reads.
- Default scheduled duration is a fixed 60 min; no config file yet.
