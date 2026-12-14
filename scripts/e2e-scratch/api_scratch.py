"""Scratch-only WSGI wrapper for the tada Electron E2E.

Delegates directly to the real MemoGarden API application (`api.main:app`)
inside the scrubbed scratch environment booted by `scripts/e2e-scratch/boot.sh`.
Never loaded outside `scripts/e2e-scratch/boot.sh` — never in production.
"""


def application(environ, start_response):
    from api.main import app as real_app

    return real_app(environ, start_response)
