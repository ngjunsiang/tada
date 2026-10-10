# tada

A single-user, local-first todo app and journaling calendar. Every item — task
or event — is a calendar-event record; finished work lands in immutable daily
snapshots; not-yet-done work floats along with you day by day. See
[PRD.md](PRD.md) for the full product spec.

**Status: v0.1 — core domain + CLI.** The web timeline is the next milestone.

## Layout

```
packages/
  core/       @tada/core — pure domain logic: zod schemas, command dispatcher,
              rollover, recurrence (RRULE), search, review. No I/O.
  adapters/   @tada/adapters — FileStore (JSON on disk) + the tada CLI.
  web/        (future) Vite + React timeline.
reference/    TickTick export (private, gitignored) for the migration.
```

All mutations flow through one command dispatcher in core (PRD §9.2): the CLI
is a thin shell that parses argv into a `Command` and renders the
`CommandResult`. The same dispatcher will later serve the web UI and agents.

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

## v0.1 known limitations

- 8-char uid prefixes are ambiguous for items created within the same
  millisecond (batch imports) — use longer prefixes or full uids there.
- `tada serve` / web UI not built yet; CLI is the only shell.
- Default scheduled duration is a fixed 60 min; no config file yet.
- TickTick import is agent-driven (no dedicated command); the handoff prompt
  for that session is [IMPORT_PROMPT.md](IMPORT_PROMPT.md), and the export
  format is decoded in `reference/ticktick-*/README.md`.
