#!/usr/bin/env bash
# Scratch MemoGarden platform instance for the tada Electron E2E.
#
# Boots the REAL api app from the main api checkout against a throwaway data
# dir, on ports that can never collide with production:
#
#   127.0.0.1:17400  platform surface (TOML [platform] port — /-/health, /auth/enrollments, /mg/drain)
#   127.0.0.1:18600  legacy lane (admin bootstrap, JWT login, /mg verification queries)
#
# Production binds 8600 + 7400 (and tada.service's 7427 / 7430 / 7428 / 7429)
# are never touched: MEMOGARDEN_BINDS is set explicitly inside a scrubbed
# environment (env -i) to EXACTLY the two scratch addresses, and the script
# refuses to start if either scratch port is already in use. Kill it by the
# pid it writes to $TADA_E2E_SCRATCH/gunicorn.pid — never by process name
# (the workers are also called "memogarden").
#
# Environment:
#   TADA_E2E_SCRATCH       scratch root (default: ~/.cache/memogarden-tada-e2e)
#   TADA_E2E_API_REPO      api checkout whose venv + code run (default: ~/memogarden/memogarden-api)
#   TADA_E2E_PYTHONPATH    optional; added VERBATIM as PYTHONPATH inside the
#                          scrubbed env (env -i), so a worktree checkout's
#                          `api`/`system` packages can shadow the venv's
#                          site-packages copies (PYTHONPATH precedes the
#                          .pth-added site dirs). Unset ⇒ byte-identical to
#                          the pre-5.1b behavior.
#
# Runs in the foreground (exec gunicorn); background it from the caller.
set -euo pipefail

SCRATCH="${TADA_E2E_SCRATCH:-${XDG_CACHE_HOME:-$HOME/.cache}/memogarden-tada-e2e}"
API_REPO="${TADA_E2E_API_REPO:-$HOME/memogarden/memogarden-api}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ -x "$API_REPO/.venv/bin/gunicorn" ] || { echo "scratch: no gunicorn in $API_REPO/.venv" >&2; exit 1; }
[ -f "$API_REPO/gunicorn.conf.py" ] || { echo "scratch: $API_REPO is not an api checkout" >&2; exit 1; }
for port in 17400 18600; do
  if ss -ltn 2>/dev/null | grep -qE "[:.]${port}\b"; then
    echo "scratch: port $port is already in use — refusing to start" >&2
    exit 1
  fi
done

# Belt and braces: the binds are hard-coded below, but assert the string we
# are about to hand gunicorn lists ONLY the scratch addresses — a production
# port (7400/8600/7427/7428/7429/7430/5000) must be structurally impossible.
# Colon-anchored patterns: 17400/18600 legitimately CONTAIN 7400/8600 as
# substrings, so a bare *7400* would false-positive on our own ports.
BINDS='127.0.0.1:17400,127.0.0.1:18600'
case "$BINDS" in
  *:7400|*:7400,*|*,7400:*|*:7427*|*:7428*|*:7429*|*:7430*|*:8600|*:8600,*|*,8600:*|*:5000*)
    echo "scratch: internal error — bind string would touch a production port: $BINDS" >&2
    exit 1
    ;;
esac

mkdir -p "$SCRATCH/data" "$SCRATCH/logs" "$SCRATCH/apps"
[ -f "$SCRATCH/config.toml" ] || printf '[platform]\nport = 17400\n' > "$SCRATCH/config.toml"
rm -f "$SCRATCH/gunicorn.pid"

# The scrubbed exec line, assembled so the optional PYTHONPATH pass-through
# only ever appears when the caller set it (unset ⇒ identical argv as before).
set -- \
  MEMOGARDEN_DATA_DIR="$SCRATCH/data" \
  MEMOGARDEN_CONFIG="$SCRATCH/config.toml" \
  MEMOGARDEN_APPS_DIR="$SCRATCH/apps" \
  MEMOGARDEN_BINDS="$BINDS" \
  MEMOGARDEN_PID_FILE="$SCRATCH/gunicorn.pid" \
  MEMOGARDEN_ACCESS_LOG="$SCRATCH/logs/access.log" \
  MEMOGARDEN_ERROR_LOG="$SCRATCH/logs/error.log" \
  "$API_REPO/.venv/bin/gunicorn" --config "$API_REPO/gunicorn.conf.py" --chdir "$API_REPO" \
  --pythonpath "$HERE" api_scratch:application
if [ -n "${TADA_E2E_PYTHONPATH:-}" ]; then
  set -- PYTHONPATH="$TADA_E2E_PYTHONPATH" "$@"
fi

exec env -i PATH="$PATH" HOME="$HOME" LANG="${LANG:-C.UTF-8}" "$@"
