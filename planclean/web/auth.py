"""A shared password in front of the whole app.

Set DANICLEAN_PASSWORD to turn it on (unset: no password, for running on your own computer).
Signing in sets a signed cookie, so nothing is stored on the server and it works the same on
one machine or on serverless hosts. Changing the password signs everyone out.

The cookie is `<expiry>.<hmac>`; api/blob.js (Vercel uploads) checks it the same way.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import html
import os
import time
from urllib.parse import parse_qs

COOKIE = "daniclean_session"
OPEN_PATHS = {"/login", "/logout", "/healthz", "/favicon.ico", "/static/favicon.svg"}


def password() -> str:
    return os.environ.get("DANICLEAN_PASSWORD", "")


def _secret() -> bytes:
    s = os.environ.get("DANICLEAN_SECRET")
    if s:
        return s.encode()
    return hashlib.sha256(("daniclean:" + password()).encode()).digest()


def _sign(expiry: int) -> str:
    return hmac.new(_secret(), str(expiry).encode(), hashlib.sha256).hexdigest()


def make_cookie(days: float | None = None) -> tuple[str, int]:
    days = days if days is not None else float(os.environ.get("DANICLEAN_SESSION_DAYS", "30"))
    expiry = int(time.time() + days * 86400)
    return f"{expiry}.{_sign(expiry)}", int(days * 86400)


def valid(cookie: str | None) -> bool:
    if not cookie or "." not in cookie:
        return False
    exp, mac = cookie.split(".", 1)
    if not exp.isdigit() or int(exp) < time.time():
        return False
    return hmac.compare_digest(mac, _sign(int(exp)))


def _cookies(scope) -> dict[str, str]:
    out = {}
    for k, v in scope.get("headers", []):
        if k == b"cookie":
            for part in v.decode("latin-1").split(";"):
                if "=" in part:
                    a, b = part.strip().split("=", 1)
                    out[a] = b
    return out


def _header(scope, name: bytes) -> str:
    return next((v.decode("latin-1") for k, v in scope.get("headers", []) if k == name), "")


def _secure(scope) -> bool:
    return scope.get("scheme") == "https" or _header(scope, b"x-forwarded-proto").split(",")[0].strip() == "https"


LOGIN_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>daniclean · sign in</title><link rel="icon" type="image/svg+xml" href="/static/favicon.svg">
<style>
:root { color-scheme: light dark; --bg:#f4f6f9; --panel:#fff; --text:#1c2430; --muted:#667085; --line:#dfe4ec; --accent:#2f6fed; --red:#d92d20; }
@media (prefers-color-scheme: dark) { :root { --bg:#14181e; --panel:#1b2028; --text:#e6e9ee; --muted:#9aa4b2; --line:#343d4a; --accent:#5b8ff9; --red:#f97066; } }
* { box-sizing: border-box; }
body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text);
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif; }
form { width: min(340px, 92vw); background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:28px; box-shadow:0 10px 30px rgba(0,0,0,.08); }
.brand { display:flex; align-items:center; gap:8px; font-weight:700; font-size:18px; margin-bottom:18px; }
.brand span { color:var(--accent); }
.brand svg { width:22px; height:22px; fill:none; stroke:var(--accent); stroke-width:2; }
label { display:block; font-size:12px; color:var(--muted); margin-bottom:6px; }
input { width:100%; height:38px; border:1px solid var(--line); border-radius:7px; padding:0 10px; font:inherit; background:var(--bg); color:var(--text); }
input:focus { outline:2px solid color-mix(in srgb, var(--accent) 40%, transparent); border-color:var(--accent); }
button { margin-top:14px; width:100%; height:38px; border:0; border-radius:7px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer; }
.err { color:var(--red); font-size:13px; margin-top:10px; }
.note { color:var(--muted); font-size:12px; margin-top:14px; }
</style></head><body>
<form method="post" action="/login">
  <div class="brand"><svg viewBox="0 0 24 24"><path d="M3 3h18v18H3z M3 12h7V3m0 9h5m0 9v-5m6-7h-5"/></svg>dani<span>clean</span></div>
  <label for="pw">Password</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>
  <input type="hidden" name="next" value="{next}">
  <button type="submit">Sign in</button>
  {error}
  <div class="note">Drawings you open are processed on this server and deleted within an hour.</div>
</form></body></html>"""


async def _send(send, status: int, body: bytes, headers: list[tuple[bytes, bytes]]):
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


def _page(next_url: str, error: str = "") -> bytes:
    err = f'<div class="err">{html.escape(error)}</div>' if error else ""
    return LOGIN_PAGE.replace("{next}", html.escape(next_url)).replace("{error}", err).encode()


def _safe_next(n: str) -> str:
    return n if n.startswith("/") and not n.startswith("//") else "/"


class PasswordGate:
    """ASGI middleware: everything except the login page needs the session cookie."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not password():
            return await self.app(scope, receive, send)
        path = scope.get("path", "/")
        html_ct = [(b"content-type", b"text/html; charset=utf-8"), (b"cache-control", b"no-store")]
        if path == "/login":
            if scope["method"] == "POST":
                body = b""
                while True:
                    msg = await receive()
                    body += msg.get("body", b"")
                    if not msg.get("more_body") or len(body) > 8192:
                        break
                form = parse_qs(body.decode("utf-8", "replace"))
                given = form.get("password", [""])[0]
                nxt = _safe_next(form.get("next", ["/"])[0])
                if hmac.compare_digest(hashlib.sha256(given.encode()).digest(),
                                       hashlib.sha256(password().encode()).digest()):
                    value, age = make_cookie()
                    flags = f"; Max-Age={age}; Path=/; HttpOnly; SameSite=Lax" + ("; Secure" if _secure(scope) else "")
                    return await _send(send, 303, b"", [(b"location", nxt.encode()),
                                                        (b"set-cookie", f"{COOKIE}={value}{flags}".encode())])
                await asyncio.sleep(1.0)  # slow down guessing
                return await _send(send, 401, _page(nxt, "That password isn't right."), html_ct)
            qs = parse_qs(scope.get("query_string", b"").decode())
            return await _send(send, 200, _page(_safe_next(qs.get("next", ["/"])[0])), html_ct)
        if path == "/logout":
            return await _send(send, 303, b"", [(b"location", b"/login"),
                                                (b"set-cookie", f"{COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax".encode())])
        if path in OPEN_PATHS or valid(_cookies(scope).get(COOKIE)):
            return await self.app(scope, receive, send)
        if path.startswith("/api/"):
            return await _send(send, 401, b'{"detail":"Please sign in again."}',
                               [(b"content-type", b"application/json")])
        return await _send(send, 303, b"", [(b"location", b"/login?next=" + path.encode())])
