"""Hosting bits of the web app: password, empty pages, resending a file, layers over HTTP."""
import io

import pikepdf
import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from planclean.web.app import app  # noqa: E402

from test_layers import VIEW as PAVING_VIEW  # noqa: E402
from test_planclean import PLAN_VIEW, SHEET_VIEW, make_pdf  # noqa: E402


def _upload(client, path, name="sheet.pdf"):
    with open(path, "rb") as f:
        return client.post("/api/docs", files={"file": (name, f, "application/pdf")})


def test_password_gate(tmp_path, monkeypatch):
    monkeypatch.setenv("DANICLEAN_PASSWORD", "s3cret")
    c = TestClient(app, base_url="https://testserver")
    r = c.get("/", follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"].startswith("/login")
    assert c.get("/api/config").status_code == 401
    assert c.get("/healthz").status_code == 200
    assert "Password" in c.get("/login").text
    r = c.post("/login", data={"password": "nope", "next": "/"}, follow_redirects=False)
    assert r.status_code == 401 and "That password isn" in r.text
    r = c.post("/login", data={"password": "s3cret", "next": "//evil.example"}, follow_redirects=False)
    assert r.status_code == 303 and r.headers["location"] == "/"  # no open redirect
    cookie = r.headers["set-cookie"]
    assert "HttpOnly" in cookie and "Secure" in cookie and "SameSite=Lax" in cookie
    assert c.get("/api/config").json()["signed_in"] is True
    assert _upload(c, make_pdf(tmp_path, PLAN_VIEW)).status_code == 200
    # a tampered or expired cookie doesn't get in
    c.cookies.set("daniclean_session", "9999999999.deadbeef")
    assert c.get("/api/config").status_code == 401
    # changing the password signs everyone out
    c2 = TestClient(app, base_url="https://testserver")
    c2.post("/login", data={"password": "s3cret"})
    monkeypatch.setenv("DANICLEAN_PASSWORD", "changed")
    assert c2.get("/api/config").status_code == 401
    c2.get("/logout")


def test_no_password_means_open(monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    c = TestClient(app)
    cfg = c.get("/api/config").json()
    assert cfg["upload"]["mode"] in ("direct", "blob") and cfg["signed_in"] is False


def test_empty_pages_and_same_file_same_id(tmp_path, monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    c = TestClient(app)
    blank = "BT /F1 30 Tf 1 0 0 1 300 400 Tm (COVER) Tj ET"
    path = make_pdf(tmp_path, blank, PLAN_VIEW + SHEET_VIEW, SHEET_VIEW, PLAN_VIEW)
    a = _upload(c, path).json()
    b = _upload(c, path, name="again.pdf").json()
    assert a["id"] == b["id"]  # resending after a server restart lands on the same document
    r = c.get(f"/api/docs/{a['id']}/empty", params={"start": 1}).json()
    assert r["next"] is None
    assert r["empty"] == {"1": "no linework", "3": "title block or text only"}
    # exporting only the pages with drawings
    out = c.post(f"/api/docs/{a['id']}/export", json={"pages": [2, 4]})
    assert len(pikepdf.open(io.BytesIO(out.content)).pages) == 2
    # gzip for the big page payloads
    r = c.get(f"/api/docs/{a['id']}/pages/2", headers={"accept-encoding": "gzip"})
    assert r.headers.get("content-encoding") == "gzip" or len(r.content) < 4096


def test_layers_over_http(tmp_path, monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    c = TestClient(app)
    doc = _upload(c, make_pdf(tmp_path, PAVING_VIEW)).json()
    page = c.get(f"/api/docs/{doc['id']}/pages/1").json()
    assert "s|d2d2d2|0.28|-|line" in page["parts"] and "s|d2d2d2|0.28|-|mark" in page["parts"]
    paving = next(e for e in page["elements"] if e["el"] == "60")
    line = page["parts"].index("s|d2d2d2|0.28|-|line")
    n_line = sum(1 for it in paving["items"] if it["p"] == line)
    assert 0 < n_line < len(paving["items"])
    body = {"parts": {"1:60~s|d2d2d2|0.28|-|line": "drop", "1:*~s|ccffcc|0.24|-": "drop"}}
    out = pikepdf.open(io.BytesIO(c.post(f"/api/docs/{doc['id']}/export", json=body).content))
    assert '"parts"' in str(out.docinfo["/PlancleanOptions"])
    res = c.post(f"/api/docs/{doc['id']}/audit", json=body).json()
    assert not any(f["rule"] == "unexplained" for p in res["pages"] for f in p["findings"])
    bad = c.post(f"/api/docs/{doc['id']}/export", json={"parts": {"1:60": "drop"}})
    assert bad.status_code == 400
    bad = c.post(f"/api/docs/{doc['id']}/export", json={"parts": {"1:60~x": "maybe"}})
    assert bad.status_code == 400


def test_big_upload_in_parts(tmp_path, monkeypatch):
    """With Blob storage, a big file is also stored as runs of pages, and a fresh server instance
    reads only the runs holding the pages it's asked for."""
    from planclean.web import app as web
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    origin = "https://abc.private.blob.vercel-storage.com"
    blobs, fetched = {}, []

    def put(pathname, data):
        blobs[f"{origin}/{pathname}"] = data
        return f"{origin}/{pathname}"

    def fetch(url):
        fetched.append(url)
        if url not in blobs:
            raise web.HTTPException(502, "gone")
        return blobs[url]

    monkeypatch.setattr(web, "BLOB", True)
    monkeypatch.setattr(web, "PART_BYTES", 1)  # every page its own part
    monkeypatch.setattr(web, "_put_blob", put)
    monkeypatch.setattr(web, "_fetch_blob", fetch)
    blank = "BT /F1 30 Tf 1 0 0 1 300 400 Tm (COVER) Tj ET"
    path = make_pdf(tmp_path, blank, PLAN_VIEW + SHEET_VIEW, SHEET_VIEW, PLAN_VIEW)
    src = f"{origin}/daniclean/sheet-x1y2.pdf"
    blobs[src] = open(path, "rb").read()
    c = TestClient(app)
    doc = c.post("/api/docs", json={"blob_url": src, "name": "sheet.pdf"}).json()
    assert doc["parts"] == [1, 2, 3, 4] and len(doc["labels"]) == 4
    whole = c.get(f"/api/docs/{doc['id']}/pages/2").json()
    whole_pdf = c.post(f"/api/docs/{doc['id']}/export", json={"pages": [2, 4]}).content

    monkeypatch.setattr(web, "store", web.Store())  # a fresh server instance
    fetched.clear()
    hdr = {"X-Daniclean-Source": src, "X-Daniclean-Parts": "1,2,3,4"}
    assert c.get(f"/api/docs/{doc['id']}/pages/2", headers=hdr).json() == whole
    assert fetched == [f"{origin}/daniclean/parts/{doc['id']}/2-2.pdf"]  # that page only
    out = c.post(f"/api/docs/{doc['id']}/export", json={"pages": [2, 4]}, headers=hdr).content
    assert len(pikepdf.open(io.BytesIO(out)).pages) == len(pikepdf.open(io.BytesIO(whole_pdf)).pages) == 2
    assert len(fetched) == 2
    r = c.get(f"/api/docs/{doc['id']}/empty", params={"start": 1}, headers=hdr).json()
    assert r["empty"] == {"1": "no linework", "3": "title block or text only"}
    assert c.get(f"/api/docs/{doc['id']}/labels", headers=hdr).json() == {"labels": []}

    # parts gone (expired, or deleted when the file was closed): the browser is asked to resend it
    monkeypatch.setattr(web, "store", web.Store())
    for k in [k for k in blobs if "/parts/" in k]:
        del blobs[k]
    assert c.get(f"/api/docs/{doc['id']}/pages/3", headers=hdr).status_code == 410
    assert c.post("/api/docs", json={"blob_url": src, "name": "sheet.pdf"}).json()["parts"] == [1, 2, 3, 4]
    monkeypatch.setattr(web, "store", web.Store())
    assert c.get(f"/api/docs/{doc['id']}/pages/3", headers=hdr).status_code == 200


def test_blob_upload_token(monkeypatch):
    """/api/blob hands out @vercel/blob client tokens (the browser's big-upload route on Vercel)."""
    import base64
    import hashlib
    import hmac
    import json

    import planclean.web.app as web
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    c = TestClient(app)
    req = {"type": "blob.generate-client-token", "payload": {"pathname": "daniclean/a.pdf", "multipart": False}}
    monkeypatch.setattr(web, "BLOB", False)
    assert c.post("/api/blob", json=req).status_code == 400  # no store connected
    token = "vercel_blob_rw_Store42_s3cretpart"
    monkeypatch.setattr(web, "BLOB", True)
    monkeypatch.setenv("BLOB_READ_WRITE_TOKEN", token)
    r = c.post("/api/blob", json=req).json()
    assert r["type"] == "blob.generate-client-token"
    prefix = "vercel_blob_client_Store42_"
    assert r["clientToken"].startswith(prefix)
    mac, payload = base64.b64decode(r["clientToken"][len(prefix):]).decode().split(".")
    assert hmac.compare_digest(mac, hmac.new(token.encode(), payload.encode(), hashlib.sha256).hexdigest())
    claims = json.loads(base64.b64decode(payload))
    assert claims["pathname"] == "daniclean/a.pdf" and claims["allowedContentTypes"] == ["application/pdf"]
    # only the server writes the runs of pages; other places and other sites are refused
    for bad in ("daniclean/parts/x.pdf", "elsewhere/x.pdf"):
        assert c.post("/api/blob", json={**req, "payload": {"pathname": bad}}).status_code == 400
    assert c.post("/api/blob", json={"action": "delete", "urls": ["https://evil.example/daniclean/a.pdf"]}).status_code == 400
