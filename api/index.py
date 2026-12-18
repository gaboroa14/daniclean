"""Vercel entry point: every request (see vercel.json) is handled by the daniclean FastAPI app.

vercel.json rewrites every path to /api/index and passes the original path as ?__path=. The
function sees /api/index, so the original path (and query) is put back before the app runs.
"""
import os
import sys
from urllib.parse import parse_qsl, urlencode

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("DANICLEAN_DATA_DIR", "/tmp/daniclean")

from planclean.web.app import app  # noqa: E402

PARAM = "__path"


class RestorePath:
    """ASGI middleware: undo the rewrite so routes and the password gate see the real path."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] in ("http", "websocket"):
            pairs = parse_qsl(scope.get("query_string", b"").decode("latin-1"), keep_blank_values=True)
            orig = [v for k, v in pairs if k == PARAM]
            if orig:
                path = "/" + orig[-1].lstrip("/")
                rest = [(k, v) for k, v in pairs if k != PARAM]
                scope = dict(scope, path=path, raw_path=path.encode(),
                             query_string=urlencode(rest).encode("latin-1"))
        await self.inner(scope, receive, send)


app.add_middleware(RestorePath)  # added last = runs first, before the password gate
