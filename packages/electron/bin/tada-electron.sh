#!/usr/bin/env bash
# tada Electron launcher (slice plan §3 Slice C): execs the system Electron
# binary against the built main entry. Resolution order:
#   $TADA_ELECTRON_BIN → electron42 → electron41 → electron
# None found → refuse clearly with exit 2 (§4.1 posture: loud, not silent).
set -euo pipefail

resolve_electron() {
  if [ -n "${TADA_ELECTRON_BIN:-}" ]; then
    if command -v "$TADA_ELECTRON_BIN" >/dev/null 2>&1; then
      command -v "$TADA_ELECTRON_BIN"
      return 0
    fi
    echo "tada-electron: TADA_ELECTRON_BIN is set but not found: $TADA_ELECTRON_BIN" >&2
    exit 2
  fi
  for candidate in electron42 electron41 electron; do
    if command -v "$candidate" >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  echo "tada-electron: no compatible Electron binary found (tried electron42, electron41, electron). Install one via your package manager, e.g. on Arch: pacman -S electron41 — or set TADA_ELECTRON_BIN." >&2
  exit 2
}

BIN="$(resolve_electron)"
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/../../.." && pwd)"
MAIN="$ROOT/packages/electron/dist/main.js"

if [ ! -f "$MAIN" ]; then
  echo "tada-electron: main entry missing at $MAIN — build it with: npm run build -w @tada/electron" >&2
  exit 2
fi

exec "$BIN" "$MAIN" "$@"
