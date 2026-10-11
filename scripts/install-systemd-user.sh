#!/bin/sh
# Install (or update) + enable the tada systemd user service. Idempotent.
set -e

UNIT_DIR="$HOME/.config/systemd/user"
UNIT_SRC="$(cd "$(dirname "$0")" && pwd)/systemd/tada.service"

# A manually started `tada serve` would hold port 7427 and starve the unit.
# Only kill our own serve process, never anything else on that port.
pkill -f 'node .*packages/adapters/dist/bin/tada\.js serve' 2>/dev/null && {
  echo "stopped a manually started tada serve"
  sleep 1
} || true

mkdir -p "$UNIT_DIR"
cp "$UNIT_SRC" "$UNIT_DIR/tada.service"
systemctl --user daemon-reload
systemctl --user enable --now tada.service

if loginctl enable-linger "$USER" 2>/dev/null; then
  echo "linger enabled — tada starts at boot, before login"
else
  echo "linger not enabled — tada starts at login instead (run 'loginctl enable-linger' later if wanted)"
fi

echo "tada.service is $(systemctl --user is-active tada.service). Logs: journalctl --user -u tada -f"
