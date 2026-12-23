"""daniclean web: upload a sheet PDF, click away what's left of the noise, download PDF or DXF.

Run locally:   daniclean-web            (then open http://127.0.0.1:8000)
Host it:       uvicorn planclean.web.app:app --host 0.0.0.0 --port 8000

Uploaded files live in a temp folder and are forgotten after an hour or when more than
MAX_DOCS are open. Nothing is sent anywhere else.

Settings (environment):
  DANICLEAN_PASSWORD   shared password for the whole app (unset: open, for local use)
  DANICLEAN_MAX_MB     largest upload (150)       DANICLEAN_MAX_DOCS  files kept open (20)
  DANICLEAN_TTL_S      forget files after (3600)  DANICLEAN_DATA_DIR  where uploads go (temp)
  BLOB_READ_WRITE_TOKEN  set by Vercel when a Blob store is connected: big uploads go there
  DANICLEAN_PART_MB    with Blob: a big upload is also stored as runs of pages about this big (8),
                       so a server instance that doesn't have the file reads only the pages it needs
  DANICLEAN_EXPORT_BATCH  pages per request when exporting or checking many pages (on Vercel: 1,
                       so no request runs into the function time limit; elsewhere: 0 = all at once)
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hmac
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import json
import hashlib
import io
import os
import re
import shutil
import tempfile
import threading
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace

import pikepdf
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from ..classify import GUARDS, RULES, Options
from ..features import lum
from ..parse import ParsedPage, parse_page
from ..pipeline import Parsed, classify_pages, options_meta, page_is_empty, write_pdf
from ..classify import _views
from ..layers import element_parts
from ..titles import Scale, ViewTitle, render_region, text_runs, view_titles

from .auth import PasswordGate


def _env(name: str, default: str) -> str:
    return os.environ.get(f"DANICLEAN_{name}") or os.environ.get(f"PLANCLEAN_{name}") or default


STATIC = Path(__file__).parent / "static"
MAX_BYTES = int(_env("MAX_MB", "150")) * 1024 * 1024
MAX_DOCS = int(_env("MAX_DOCS", "20"))
TTL = int(_env("TTL_S", "3600"))
BLOB = bool(os.environ.get("BLOB_READ_WRITE_TOKEN"))  # Vercel Blob connected: big uploads go there
DIRECT_MAX = 4 * 1024 * 1024  # Vercel functions take request bodies up to 4.5 MB
PART_BYTES = int(float(_env("PART_MB", "8")) * 1024 * 1024)
# on Vercel (a Blob store is only connected there), so no request runs into the time limit
EXPORT_BATCH = int(_env("EXPORT_BATCH", "1" if os.environ.get("VERCEL") or BLOB else "0"))
CACHE_ITEMS = int(_env("CACHE_ITEMS", "800000"))  # parsed pages kept per file, counted in drawn items


class PageCache(OrderedDict):
    """Parsed pages, most recently used last. A big sheet's parse takes a few hundred MB, so only
    pages up to CACHE_ITEMS drawn items in all are kept (always at least the latest one)."""

    def get(self, key, default=None):
        if key in self:
            self.move_to_end(key)
            return self[key]
        return default

    def __setitem__(self, key, page):
        super().__setitem__(key, page)
        self.move_to_end(key)
        total = sum(len(p.items) for p in self.values())
        while len(self) > 1 and total > CACHE_ITEMS:
            _, old = self.popitem(last=False)
            total -= len(old.items)

# Scales offered for DXF export: label -> (unit, drawing units per PDF point). "auto" reads each
# drawing's own scale from its title on the sheet.
SCALES = {
    "auto": ("auto", 0.0),
    "paper": ("pt", 1.0),
    **{label: ("in", f / 72) for label, f in [
        ('1/16" = 1\'-0"', 192), ('3/32" = 1\'-0"', 128), ('1/8" = 1\'-0"', 96), ('3/16" = 1\'-0"', 64),
        ('1/4" = 1\'-0"', 48), ('3/8" = 1\'-0"', 32), ('1/2" = 1\'-0"', 24), ('3/4" = 1\'-0"', 16),
        ('1" = 1\'-0"', 12), ('1 1/2" = 1\'-0"', 8), ('3" = 1\'-0"', 4)]},
    **{f"1:{n}": ("mm", 25.4 / 72 * n) for n in (20, 25, 50, 100, 200, 500)},
}


@dataclass
class Doc:
    id: str
    name: str
    path: Path
    pdf: pikepdf.Pdf
    n_pages: int
    cache: PageCache = field(default_factory=PageCache)
    titles: dict[int, dict[str, ViewTitle]] = field(default_factory=dict)
    previews: dict[tuple[int, str, int], bytes] = field(default_factory=dict)
    empty: dict[int, str | None] = field(default_factory=dict)  # page index -> why it's empty, or None
    thumbs: dict[tuple[int, int], bytes] = field(default_factory=dict)  # (page index, width) -> PNG
    labels: list[str] | None = None  # the PDF's page labels (Revit: "A-101 - GROUND FLOOR PLAN")
    used: float = field(default_factory=time.time)
    source_url: str | None = None  # Vercel Blob URL it came from, if any
    lock: threading.Lock = field(default_factory=threading.Lock)
    # A big upload is also kept in Blob storage as runs of pages ("parts"). ends: each part's last
    # page (1-based). An instance that opens the file from its parts reads only the parts it
    # needs: loaded says which it has (None: the whole file); the other pages are blank stand-ins.
    ends: list[int] | None = None
    loaded: set[int] | None = None
    origin: str | None = None  # the Blob store the parts are in
    held: list = field(default_factory=list)  # the parts' own documents, open while pages copied from them are used


class Store:
    def __init__(self):
        base = _env("DATA_DIR", "") or None
        if base:
            Path(base).mkdir(parents=True, exist_ok=True)
        self.root = Path(tempfile.mkdtemp(prefix="daniclean-web-", dir=base))
        self.docs: dict[str, Doc] = {}
        self.lock = threading.Lock()
        self.loading: dict[str, threading.Lock] = {}

    def add(self, name: str, data: bytes, source_url: str | None = None) -> Doc:
        # the id comes from the content: uploading the same file again (or to another server
        # instance) gives the same id, so the browser can resend it and carry on
        did = hashlib.sha256(data).hexdigest()[:32]
        with self.lock:
            doc = self.docs.get(did)
        if doc is not None and doc.loaded is None:
            doc.used = time.time()
            return doc
        folder = self.root / did
        folder.mkdir(exist_ok=True)
        path = folder / f"source-{time.time_ns()}.pdf"
        path.write_bytes(data)
        try:
            pdf = pikepdf.open(path)
        except pikepdf.PdfError as e:
            shutil.rmtree(folder, ignore_errors=True)
            raise HTTPException(400, f"Not a readable PDF: {e}") from None
        new = Doc(did, name, path, pdf, len(pdf.pages), source_url=source_url)
        if doc is not None:  # it was open from its parts: the whole file replaces it
            new.ends, new.origin, new.labels = doc.ends, doc.origin, doc.labels
        with self.lock:
            self.docs[did] = new
            self._evict()
        return new

    def get(self, did: str, source: str | None = None, name: str = "sheet.pdf",
            ends: list[int] | None = None) -> Doc:
        with self.lock:
            doc = self.docs.get(did)
        if doc is None and source:
            # another serverless instance opened it: read the same upload from Blob storage,
            # only the pages needed if it's stored in parts (see need())
            with self.loading.setdefault(did, threading.Lock()):
                with self.lock:
                    doc = self.docs.get(did)
                if doc is None and ends and _blob_url_ok(source) and re.fullmatch(r"[0-9a-f]{32}", did):
                    doc = self._from_parts(did, name, ends, _origin(source))
                elif doc is None:
                    data = _fetch_blob(source)
                    if hashlib.sha256(data).hexdigest()[:32] != did:
                        raise HTTPException(400, "That upload is a different file")
                    doc = self.add(name, data, source)
        if doc is None:
            raise HTTPException(410, "This file is no longer open on the server. Please upload it again.")
        doc.used = time.time()
        return doc

    def _from_parts(self, did: str, name: str, ends: list[int], origin: str) -> Doc:
        folder = self.root / did
        folder.mkdir(exist_ok=True)
        pdf = pikepdf.new()
        for _ in range(ends[-1]):
            pdf.add_blank_page()
        doc = Doc(did, name, folder / "none.pdf", pdf, ends[-1], ends=list(ends), loaded=set(), origin=origin)
        with self.lock:
            self.docs[did] = doc
            self._evict()
        return doc

    def need(self, doc: Doc, pages: list[int]):
        """Make sure these pages (0-based) are on hand, reading their parts from Blob storage."""
        if doc.loaded is None:
            return
        want = {_part_of(doc.ends, p) for p in pages} - doc.loaded
        if not want:
            return
        with doc.lock:
            want = sorted(k for k in want if k not in doc.loaded)
            if not want:
                return
            urls = [_part_url(doc.origin, doc.id, _part_start(doc.ends, k), doc.ends[k]) for k in want]
            try:
                with ThreadPoolExecutor(4) as ex:
                    datas = list(ex.map(_fetch_blob, urls))
            except HTTPException:
                # the parts are gone (expired, or deleted when the file was closed): ask the browser
                # to send the whole file again, which stores them again
                with self.lock:
                    if self.docs.get(doc.id) is doc:
                        self.docs.pop(doc.id)
                raise HTTPException(410, "This file is no longer open on the server. Please upload it again.") from None
            for k, data in zip(want, datas):
                part = pikepdf.open(io.BytesIO(data))
                s = _part_start(doc.ends, k)
                if len(part.pages) != doc.ends[k] - s:
                    raise HTTPException(400, "A stored part of this file doesn't match it")
                for j, pg in enumerate(part.pages):
                    doc.pdf.pages[s + j] = pg
                doc.held.append(part)
                doc.loaded.add(k)
            # pdfium and the checker read the file from disk: a new name each time, so a render
            # running on the previous one isn't disturbed
            path = doc.path.parent / f"source-{time.time_ns()}.pdf"
            doc.pdf.save(path)
            doc.path = path

    def _evict(self):
        now = time.time()
        old = sorted(self.docs.values(), key=lambda d: d.used)
        for d in old:
            if now - d.used > TTL or len(self.docs) > MAX_DOCS:
                self.docs.pop(d.id, None)
                d.pdf.close()
                shutil.rmtree(d.path.parent, ignore_errors=True)


store = Store()
app = FastAPI(title="daniclean")
app.add_middleware(GZipMiddleware, minimum_size=4096, compresslevel=5)
app.add_middleware(PasswordGate)


@app.middleware("http")
async def revalidate(request, call_next):
    resp = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        resp.headers.setdefault("Cache-Control", "no-cache")
    return resp


class CleanRequest(BaseModel):
    pages: list[int] | None = None  # 1-based; default all
    page_views: dict[str, str] = {}  # "1" -> "auto" | "id,id"
    symbol_size: float = 12.0
    disable: list[str] = []
    drop: list[str] = []  # "VIEW:ID"
    keep: list[str] = []
    parts: dict[str, str] = {}  # layers: "VIEW:ELEMENT~PART" | "VIEW:*~PART" | "sheetN:*~PART" -> drop | keep
    split: bool = False
    keep_colors: bool = False
    format: str = "pdf"  # pdf | dxf
    scale: str = "auto"  # key of SCALES, for dxf
    # a big DXF export comes in parts (one request each): the browser passes the unit and the
    # common scale the first part used, so every part is drawn the same way
    unit: str | None = None  # "in" | "mm": auto scales are converted to it
    fallback: float | None = None  # drawing units per point for drawings without a scale
    # a big check comes in parts too: return what's needed to find elements removed on one
    # page but kept on another (the browser joins the parts and applies that)
    twins: bool = False


def _options(req: CleanRequest) -> tuple[Options, dict[int, str]]:
    unknown = set(req.disable) - set(RULES + GUARDS)
    if unknown:
        raise HTTPException(400, f"unknown rule(s): {', '.join(sorted(unknown))}")
    bad = [k for k, v in req.parts.items() if v not in ("drop", "keep") or "~" not in k or ":" not in k]
    if bad:
        raise HTTPException(400, f"bad layer override: {bad[0]}")
    opt = Options(symbol_size=req.symbol_size, disabled_rules=set(req.disable),
                  drop=set(req.drop), keep=set(req.keep), parts=dict(req.parts))
    return opt, {int(k) - 1: v for k, v in req.page_views.items() if v and v != "auto"}


def _pages(req: CleanRequest, doc: Doc) -> list[int]:
    pages = [p - 1 for p in (req.pages or range(1, doc.n_pages + 1))]
    if any(not 0 <= p < doc.n_pages for p in pages):
        raise HTTPException(400, "page out of range")
    return pages


def _titles(doc: Doc, pi: int, plan) -> dict[str, ViewTitle]:
    """View titles and scales on a page (computed once; views don't move with options)."""
    if pi not in doc.titles:
        doc.titles[pi] = view_titles(text_runs(str(doc.path), pi), plan.views) if plan.revit else {}
    return doc.titles[pi]


def _auto_scale(doc: Doc, parsed: list[Parsed], unit: str | None = None,
                fallback: float | None = None) -> tuple[str, callable, list[str], float]:
    """Unit, per-drawing factor function, notes and the most common factor for an 'auto' DXF
    export. `unit` and `fallback` come from an earlier part of the same export, if any."""
    found: dict[tuple[int, str], Scale] = {}
    missing: list[tuple[int, str]] = []
    for pi, _, plan in parsed:
        titles = _titles(doc, pi, plan)
        for r in plan.results:
            t = titles.get(r.view.id)
            if t and t.scale:
                found[(pi, r.view.id)] = t.scale
            else:
                missing.append((pi, r.view.id))
    if not found:
        if unit in ("in", "mm") and fallback:
            return unit, (lambda pi, vid: fallback), [
                f"Page {pi + 1}, drawing {vid}: no scale on the sheet, used the most common one." for pi, vid in missing], fallback
        return "pt", (lambda pi, vid: 1.0), ["No drawing scale found on the sheet: the DXF is in paper points. "
                                              "Pick the scale in the Download menu."], 1.0
    if unit not in ("in", "mm"):
        units = [sc.unit for sc in found.values()]
        unit = max(set(units), key=units.count)
    conv = {("in", "mm"): 25.4, ("mm", "in"): 1 / 25.4}

    def per(sc: Scale) -> float:
        return sc.per_pt * conv.get((sc.unit, unit), 1.0)

    notes = []
    by_page: dict[int, list[float]] = {}
    for (pi, _), sc in found.items():
        by_page.setdefault(pi, []).append(per(sc))
    everything = [per(sc) for sc in found.values()]
    common = max(set(everything), key=everything.count)
    instead = {}
    for pi, vid in missing:
        vals = by_page.get(pi)
        instead[(pi, vid)] = max(set(vals), key=vals.count) if vals else (fallback or common)
        notes.append(f"Page {pi + 1}, drawing {vid}: no scale on the sheet, used the "
                     + ("page's most common one." if vals else "most common one."))

    def factor(pi: int, vid: str) -> float:
        sc = found.get((pi, vid))
        return per(sc) if sc else instead.get((pi, vid), common)
    return unit, factor, notes, common


def _r(v: float) -> float:
    return round(v, 2)


def _page_payload(doc: Doc, pi: int, page: ParsedPage, plan) -> dict:
    x0, y0, x1, y1 = page.mediabox
    titles = _titles(doc, pi, plan)
    elements = []
    part_ids: dict[str, int] = {}
    for r in plan.results:
        for key, el in r.elements.items():
            items = []
            pk = element_parts(page, r.view.id, key, el.items)
            for it in el.items:
                k = page.item_index[id(it)]
                polys, cur = [], None
                for a, b in it.segments:
                    if cur is not None and cur[-2] == _r(a[0]) and cur[-1] == _r(a[1]):
                        cur += [_r(b[0]), _r(b[1])]
                    else:
                        cur = [_r(a[0]), _r(a[1]), _r(b[0]), _r(b[1])]
                        polys.append(cur)
                g = lum(it.stroke)
                items.append({
                    "i": k,
                    "s": (0 if g < 0.5 else round(g, 3)) if it.strokes else None,
                    "f": ("#%02x%02x%02x" % tuple(round(c * 255) for c in it.fill)) if it.fills else None,
                    "eo": it.paint in ("f*", "B*", "b*"),
                    "w": round(it.width, 3),
                    "p": part_ids.setdefault(pk[k], len(part_ids)),
                    **({"c": it.curves} if it.curves else {}),  # Bezier curves (arcs: door swings)
                    "d": polys,
                })
            bb = el.bbox
            elements.append({
                "id": f"{r.view.id}:{key}", "view": r.view.id, "el": key,
                "rule": r.reasons.get(key), "fixture": key in r.fixtures,
                "bbox": [_r(v) for v in bb] if bb else None, "items": items,
                **({"dim": [t.to_json() for t in r.dims[key]]} if key in r.dims else {}),  # a dimension: its text
            })
    return {
        "page": pi + 1, "pages": doc.n_pages, "width": _r(x1 - x0), "height": _r(y1 - y0),
        "revit": plan.revit, "warnings": plan.warnings,
        "views": [{"id": v.id, "skipped": v.skipped, "output": not v.skipped,
                   "bbox": [_r(c) for c in v.bbox] if v.bbox else None,
                   "title": titles[v.id].title if v.id in titles else None,
                   "scale": titles[v.id].scale.to_json() if v.id in titles and titles[v.id].scale else None,
                   "linework": round(v.total_len)} for v in plan.views],
        "elements": elements,
        "parts": list(part_ids),  # item "p" indexes this: "s|rrggbb|width|dash|line|mark" or "f|rrggbb"
    }


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.get("/api/config")
def config():
    from .auth import password
    return {"rules": list(RULES), "guards": list(GUARDS), "scales": list(SCALES), "max_mb": MAX_BYTES // 2**20,
            "upload": {"mode": "blob" if BLOB else "direct", "direct_max": DIRECT_MAX},
            "export_batch": EXPORT_BATCH,
            "signed_in": bool(password())}


def _doc(did: str, request: Request, pages: list[int] | None = None) -> Doc:
    """The open file, with these pages (0-based) on hand. On Vercel the browser says where its
    upload is in Blob storage (and how it's split in parts), so a request that lands on a fresh
    serverless instance can open the file there and carry on."""
    h, q = request.headers, request.query_params  # query: for <img> requests, which can't send headers
    name = (urllib.parse.unquote(h.get("x-daniclean-name", "")) or q.get("name", ""))[:200] or "sheet.pdf"
    ends = _parse_ends(h.get("x-daniclean-parts") or q.get("parts"))
    doc = store.get(did, h.get("x-daniclean-source") or q.get("src") or None, name, ends)
    if pages:
        store.need(doc, [p for p in pages if 0 <= p < doc.n_pages])
    return doc


def _blob_url_ok(url: str) -> bool:
    u = urllib.parse.urlparse(url)
    return u.scheme == "https" and (u.hostname or "").endswith(".blob.vercel-storage.com") and \
        u.path.startswith("/daniclean/")


def _fetch_blob(url: str) -> bytes:
    if not BLOB or not _blob_url_ok(url):
        raise HTTPException(400, "Uploads from that address aren't accepted")
    # uploads are private blobs: the store's token reads them (sent to Vercel Blob hosts only)
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {os.environ['BLOB_READ_WRITE_TOKEN']}"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read(MAX_BYTES + 1)
    except OSError as e:
        raise HTTPException(502, f"Couldn't read the uploaded file: {e}") from None
    if len(data) > MAX_BYTES:
        raise HTTPException(413, f"File is larger than {MAX_BYTES // 2**20} MB")
    return data


def _origin(url: str) -> str:
    u = urllib.parse.urlparse(url)
    return f"{u.scheme}://{u.hostname}"


def _part_start(ends: list[int], k: int) -> int:
    return ends[k - 1] if k else 0


def _part_of(ends: list[int], pi: int) -> int:
    import bisect
    return bisect.bisect_right(ends, pi)


def _part_path(did: str, start: int, end: int) -> str:
    return f"daniclean/parts/{did}/{start + 1}-{end}.pdf"


def _part_url(origin: str, did: str, start: int, end: int) -> str:
    return f"{origin}/{_part_path(did, start, end)}"


def _parse_ends(raw: str | None) -> list[int] | None:
    """The parts' last pages, as the browser sends them: "5,12,30"."""
    if not raw:
        return None
    try:
        ends = [int(x) for x in raw.split(",")]
    except ValueError:
        return None
    if not 0 < len(ends) <= 2000 or ends[0] < 1 or any(b <= a for a, b in zip(ends, ends[1:])) or ends[-1] > 20000:
        return None
    return ends


def _page_size(page: pikepdf.Page) -> int:
    """About how many bytes a page takes on its own: its streams, resources included."""
    seen, total, todo = set(), 0, [page.obj]
    node = page.obj.get("/Parent")
    while node is not None:  # resources the page takes from the page tree
        if "/Resources" in node and "/Resources" not in page.obj:
            todo.append(node["/Resources"])
            break
        node = node.get("/Parent")
    while todo:
        o = todo.pop()
        if isinstance(o, (pikepdf.Dictionary, pikepdf.Stream)):
            if o.is_indirect:
                if o.objgen in seen:
                    continue
                seen.add(o.objgen)
            if isinstance(o, pikepdf.Stream):
                try:
                    total += int(o["/Length"]) if "/Length" in o else len(o.read_raw_bytes())
                except (TypeError, ValueError, pikepdf.PdfError):
                    pass
            todo.extend(v for k, v in o.items() if k not in ("/Parent", "/P", "/Annots", "/B", "/Dest"))
        elif isinstance(o, pikepdf.Array):
            todo.extend(o)
    return total + 200


def _groups(sizes: list[int], target: int) -> list[int]:
    """Runs of pages up to about target bytes each: their last pages (1-based)."""
    ends, acc = [], 0
    for i, sz in enumerate(sizes):
        if acc and acc + sz > target:
            ends.append(i)
            acc = 0
        acc += sz
    ends.append(len(sizes))
    return ends


_INHERITED = ("/Resources", "/MediaBox", "/CropBox", "/Rotate")


def _part_bytes(pdf: pikepdf.Pdf, start: int, end: int) -> bytes:
    out = pikepdf.new()
    for i in range(start, end):
        pg = pdf.pages[i]
        for key in _INHERITED:  # settings a page takes from the page tree come along
            if key not in pg.obj:
                node = pg.obj.get("/Parent")
                while node is not None and key not in node:
                    node = node.get("/Parent")
                if node is not None:
                    pg.obj[key] = node[key]
        out.pages.append(pg)
    buf = io.BytesIO()
    out.save(buf, object_stream_mode=pikepdf.ObjectStreamMode.generate)
    return buf.getvalue()


def _blob_token() -> str:
    token = os.environ.get("BLOB_READ_WRITE_TOKEN", "")
    if not BLOB or token.count("_") < 3:
        raise HTTPException(400, "No Blob store is connected")
    return token


def _blob_client_token(token: str, pathname: str, **options) -> str:
    """A short-lived token that lets the browser upload one file straight to Blob storage, made the
    way @vercel/blob's handleUpload makes it: base64("<hex hmac-sha256(token, payload)>.<payload>"),
    payload = base64(JSON of the upload's limits)."""
    claims = {**options, "pathname": pathname, "validUntil": int(time.time() * 1000) + 3600_000}
    payload = base64.b64encode(json.dumps(claims, separators=(",", ":")).encode()).decode()
    mac = hmac.new(token.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return f"vercel_blob_client_{token.split('_')[3]}_" + base64.b64encode(f"{mac}.{payload}".encode()).decode()


@app.post("/api/blob")
async def blob(request: Request):
    """Big uploads on Vercel: a request body there takes at most 4.5 MB, so the browser uploads a
    big PDF straight to private Blob storage with a token from here (@vercel/blob's client
    protocol), then hands the app the blob URL. Also deletes an upload and its runs of pages when
    the browser is done with it. Behind the password like everything else."""
    token = _blob_token()
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Bad request")
    if body.get("action") == "delete":
        urls = body["urls"][:1000] if isinstance(body.get("urls"), list) else [body.get("url")]
        if not urls or not all(isinstance(u, str) and _blob_url_ok(u) for u in urls):
            raise HTTPException(400, "Not a daniclean upload")
        req = urllib.request.Request(
            "https://vercel.com/api/blob/delete", data=json.dumps({"urls": urls}).encode(), method="POST",
            headers={"authorization": f"Bearer {token}", "x-api-version": "13", "content-type": "application/json",
                     "x-vercel-blob-store-id": token.split("_")[3]})
        try:
            await asyncio.to_thread(lambda: urllib.request.urlopen(req, timeout=30).close())
        except OSError:
            pass  # they expire after a day anyway
        return {"ok": True}
    if body.get("type") != "blob.generate-client-token":
        return JSONResponse({"error": "Invalid event type"}, 400)
    pathname = str((body.get("payload") or {}).get("pathname", ""))
    # daniclean/parts/ is the app's own copy of an upload in runs of pages: only the server writes there
    if not pathname.startswith("daniclean/") or pathname.startswith("daniclean/parts/") or ".." in pathname:
        return JSONResponse({"error": "Bad upload path"}, 400)
    return {"type": "blob.generate-client-token", "clientToken": _blob_client_token(
        token, pathname, allowedContentTypes=["application/pdf"], maximumSizeInBytes=MAX_BYTES,
        addRandomSuffix=True, ttlDays=1)}


def _put_blob(pathname: str, data: bytes) -> str:
    """Store a file in the connected Blob store (private, kept a day); its URL."""
    token = os.environ["BLOB_READ_WRITE_TOKEN"]
    req = urllib.request.Request(
        "https://vercel.com/api/blob/?" + urllib.parse.urlencode({"pathname": pathname}), data=data, method="PUT",
        headers={"authorization": f"Bearer {token}", "x-api-version": "13",
                 "x-vercel-blob-store-id": token.split("_")[3] if token.count("_") >= 3 else "",
                 "x-vercel-blob-access": "private", "x-content-type": "application/pdf",
                 "x-add-random-suffix": "0", "x-allow-overwrite": "1", "x-ttl-days": "1"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read())["url"]


def _store_parts(doc: Doc, origin: str) -> list[int] | None:
    """Store a big file again as runs of pages, so other server instances read only what they need."""
    if doc.n_pages < 2 or doc.path.stat().st_size < PART_BYTES * 1.5:
        return None
    try:
        with doc.lock:
            ends = doc.ends or _groups([_page_size(p) for p in doc.pdf.pages], PART_BYTES)
            if len(ends) < 2:
                return None
            parts = [(_part_path(doc.id, _part_start(ends, k), e), _part_bytes(doc.pdf, _part_start(ends, k), e))
                     for k, e in enumerate(ends)]
        with ThreadPoolExecutor(6) as ex:
            urls = list(ex.map(lambda p: _put_blob(*p), parts))
        if any(u != f"{origin}/{p}" for u, (p, _) in zip(urls, parts)):
            print(f"daniclean: Blob put {urls[0]} not where expected ({origin}/{parts[0][0]})", file=sys.stderr)
            return None
    except (OSError, ValueError, KeyError, pikepdf.PdfError) as e:  # no parts: instances read the whole file
        print(f"daniclean: couldn't store the file in parts: {e}", file=sys.stderr)
        return None
    doc.ends, doc.origin = ends, origin
    return ends


def _labels(doc: Doc) -> list[str]:
    out = []
    for i, pg in enumerate(doc.pdf.pages):
        try:
            lab = str(pg.label or "")
        except Exception:  # broken /PageLabels: no names, the pages still work
            lab = ""
        lab = re.sub(r"[\x00-\x1f]+", " ", lab).strip()
        out.append("" if lab == str(i + 1) else lab[:160])
    return out


@app.post("/api/docs")
async def upload(request: Request):
    """A PDF as multipart form data (field "file"), or JSON {"blob_url", "name"} after a Blob upload."""
    ctype = request.headers.get("content-type", "")
    source = None
    if ctype.startswith("application/json"):
        body = await request.json()
        source = str(body.get("blob_url", ""))
        name = str(body.get("name") or "sheet.pdf")
        data = await asyncio.to_thread(_fetch_blob, source)
    else:
        form = await request.form()
        file = form.get("file")
        if file is None or not hasattr(file, "read"):
            raise HTTPException(400, "No file in the upload")
        data = await file.read(MAX_BYTES + 1)
        name = file.filename or "sheet.pdf"
    if len(data) > MAX_BYTES:
        raise HTTPException(413, f"File is larger than {MAX_BYTES // 2**20} MB")
    if not data.startswith(b"%PDF"):
        raise HTTPException(400, "That doesn't look like a PDF")
    doc = await asyncio.to_thread(store.add, name[:200], data, source)
    out = {"id": doc.id, "name": doc.name, "pages": doc.n_pages}
    if source:
        # stored again in runs of pages (every time: a part may have been deleted since), and the
        # sheet names now, while the whole file is here
        ends = await asyncio.to_thread(_store_parts, doc, _origin(source))
        if ends:
            if doc.labels is None:
                doc.labels = _labels(doc)
            out["parts"] = ends
            out["labels"] = doc.labels
    return out


@app.get("/api/docs/{did}/pages/{pno}")
def page(did: str, request: Request, pno: int, views: str = "auto", symbol_size: float = 12.0, disable: str = ""):
    doc = _doc(did, request, [pno - 1])
    if not 1 <= pno <= doc.n_pages:
        raise HTTPException(404, "no such page")
    req = CleanRequest(symbol_size=symbol_size, disable=[x for x in disable.split(",") if x])
    opt, _ = _options(req)
    opt.views = views or "auto"
    with doc.lock:
        try:
            (pi, pp, plan), = classify_pages(doc.pdf, [pno - 1], opt, cache=doc.cache)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
        return JSONResponse(_page_payload(doc, pi, pp, plan))


@app.get("/api/docs/{did}/pages/{pno}/views/{vid}/preview.png")
def view_preview(did: str, request: Request, pno: int, vid: str, w: int = 640):
    """A drawing as it appears on the original sheet, title included, for the hover card."""
    doc = _doc(did, request, [pno - 1])
    if not 1 <= pno <= doc.n_pages:
        raise HTTPException(404, "no such page")
    w = max(64, min(w, 1600))
    key = (pno - 1, vid, w)
    with doc.lock:
        png = doc.previews.get(key)
        if png is None:
            pi = pno - 1
            page = doc.cache.get(pi)
            if page is None:
                page = doc.cache[pi] = parse_page(doc.pdf, pi)
            views = _views(page)  # outlines only; no need to classify anything
            view = next((v for v in views if v.id == vid), None)
            if view is None or view.bbox is None:
                raise HTTPException(404, "no such drawing on this page")
            b = list(view.bbox)
            t = _titles(doc, pi, SimpleNamespace(revit=bool(views), views=views)).get(vid)
            if t and t.box:  # include the printed title under the drawing
                b = [min(b[0], t.box[0]), min(b[1], t.box[1]), max(b[2], t.box[2]), max(b[3], t.box[3])]
            m = max(12.0, 0.04 * max(b[2] - b[0], b[3] - b[1]))
            try:
                png = render_region(str(doc.path), pi, (b[0] - m, b[1] - m, b[2] + m, b[3] + m), w)
            except (ImportError, ValueError) as e:
                raise HTTPException(500, f"Can't render a preview: {e}") from None
            doc.previews[key] = png
    return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})


@app.get("/api/docs/{did}/labels")
def page_labels(did: str, request: Request):
    """Each page's label from the PDF, if it has a name rather than just its number (Revit sheet names)."""
    doc = _doc(did, request)
    if doc.labels is None:
        if doc.loaded is not None:  # opened from parts: the browser got the names with the upload
            return {"labels": []}
        with doc.lock:
            doc.labels = _labels(doc)
    return {"labels": doc.labels}


@app.get("/api/docs/{did}/pages/{pno}/thumb.png")
def page_thumb(did: str, request: Request, pno: int, w: int = 240):
    """The whole sheet as printed, small, for the pages panel."""
    doc = _doc(did, request, [pno - 1])
    if not 1 <= pno <= doc.n_pages:
        raise HTTPException(404, "no such page")
    w = max(64, min(w, 800))
    key = (pno - 1, w)
    png = doc.thumbs.get(key)
    if png is None:
        with doc.lock:
            mb = [float(v) for v in doc.pdf.pages[pno - 1].mediabox]
        try:  # pdfium reads its own copy of the file: no need to hold the document lock
            png = render_region(str(doc.path), pno - 1, (0.0, 0.0, mb[2] - mb[0], mb[3] - mb[1]), w)
        except (ImportError, ValueError) as e:
            raise HTTPException(500, f"Can't render the page: {e}") from None
        doc.thumbs[key] = png
    return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})


_MODEL_TAG = re.compile(rb"/ViewRegion\d+-1\b")


def _empty_reason(doc: Doc, pi: int) -> str | None:
    page = doc.cache.get(pi)
    if page is None:
        # a big content stream with Revit model-view tags is a drawing sheet: skip the parse
        try:
            cs = doc.pdf.pages[pi].obj.get("/Contents")
            raw = b"".join(c.read_bytes() for c in (cs if isinstance(cs, pikepdf.Array) else [cs])) if cs is not None else b""
        except pikepdf.PdfError:
            raw = b""
        if len(raw) > 300_000 and _MODEL_TAG.search(raw):
            return None
        page = parse_page(doc.pdf, pi)  # not cached: most of these pages are never opened
    return page_is_empty(page)


@app.get("/api/docs/{did}/empty")
def empty_pages(did: str, request: Request, start: int = 1, budget: float = 4.0):
    """Pages with nothing to clean (covers, notes, blank sheets), found a few seconds at a time."""
    doc = _doc(did, request)
    t0 = time.time()
    n = max(1, start)
    while n <= doc.n_pages and time.time() - t0 < min(budget, 20.0):
        if n - 1 not in doc.empty:
            store.need(doc, [n - 1])
            with doc.lock:
                doc.empty[n - 1] = _empty_reason(doc, n - 1)
        n += 1
    return {"next": n if n <= doc.n_pages else None,
            "empty": {str(pi + 1): why for pi, why in sorted(doc.empty.items()) if why}}


def _stem(doc: Doc) -> str:
    return re.sub(r"[^\w\- .()]+", "_", doc.name.rsplit(".", 1)[0]).strip() or "sheet"


@app.post("/api/docs/{did}/export")
def export(did: str, request: Request, req: CleanRequest):
    doc = _doc(did, request)
    store.need(doc, _pages(req, doc))
    opt, page_views = _options(req)
    with doc.lock:
        try:
            parsed = classify_pages(doc.pdf, _pages(req, doc), opt, page_views, cache=doc.cache)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
        buf = io.BytesIO()
        headers: dict[str, str] = {}
        if req.format == "dxf":
            from ..dxf import write_dxf
            if req.scale not in SCALES:
                raise HTTPException(400, "unknown scale")
            unit, factor = SCALES[req.scale]
            notes: list[str] = []
            common = factor
            if unit == "auto":
                unit, factor, notes, common = _auto_scale(doc, parsed, req.unit, req.fallback)
            info: dict = {}
            if not write_dxf(parsed, buf, scale=factor, split=req.split, info=info):
                raise HTTPException(400, "Nothing left to export")
            name, media = f"{_stem(doc)} - plan ({unit}).dxf", "application/dxf"
            headers["X-Planclean-Units"] = unit
            headers["X-Planclean-Width"] = f"{info['width']:.4f}"  # for joining parts side by side
            headers["X-Planclean-Factor"] = repr(common)
            if notes:
                headers["X-Planclean-Notes"] = _quote(" ".join(notes))
        else:
            if not write_pdf(doc.pdf, parsed, buf, options_meta(opt, page_views), split=req.split,
                             black=not req.keep_colors):
                raise HTTPException(400, "Nothing left to export")
            name, media = f"{_stem(doc)} - plan.pdf", "application/pdf"
    headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{_quote(name)}"
    headers["Access-Control-Expose-Headers"] = ("Content-Disposition, X-Planclean-Units, X-Planclean-Notes, "
                                                "X-Planclean-Width, X-Planclean-Factor")
    return _download(buf.getvalue(), media, headers)


STREAM_OVER = 1024 * 1024
CHUNK = 256 * 1024


def _download(data: bytes, media: str, headers: dict[str, str]) -> Response:
    """Big files are streamed in chunks. Vercel caps a function's response at 4.5 MB, but not a
    streamed one, so whole-set exports of big sheet sets still download."""
    if len(data) <= STREAM_OVER:
        return Response(data, media_type=media, headers=headers)
    view = memoryview(data)
    return StreamingResponse((bytes(view[i:i + CHUNK]) for i in range(0, len(view), CHUNK)),
                             media_type=media, headers=headers)


def _quote(s: str) -> str:
    from urllib.parse import quote
    return quote(s)


@app.post("/api/docs/{did}/audit")
def run_audit(did: str, request: Request, req: CleanRequest):
    from .. import audit as pc_audit
    doc = _doc(did, request)
    store.need(doc, _pages(req, doc))
    opt, page_views = _options(req)
    with doc.lock:
        try:
            parsed = classify_pages(doc.pdf, _pages(req, doc), opt, page_views, cache=doc.cache)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
        out = doc.path.parent / "audit-output.pdf"
        if not write_pdf(doc.pdf, parsed, str(out), options_meta(opt, page_views), split=req.split):
            raise HTTPException(400, "Nothing left to check")
        pages, warnings = pc_audit.audit(str(doc.path), str(out), {pi: (pp, plan) for pi, pp, plan in parsed})
    return {"warnings": warnings, "pages": [_audit_page(pa, req.twins) for pa in pages]}


def _audit_page(pa, twins: bool) -> dict:
    from ..audit import twin_candidate

    def finding(r) -> dict:
        f = {"id": r.ref, "number": r.number, "level": r.level, "rule": r.rule, "score": r.score, "seq": r.seq,
             "signals": r.signals, "bbox": [_r(v) for v in r.el.bbox] if r.el.bbox else None}
        if twins and twin_candidate(r):
            f["twin"] = {"el": r.element, "key": f"{pa.page - 1}/{r.view}-1", "extent": round(r.el.extent, 4)}
        return f
    out = {"page": pa.page, "broken": bool(pa.unexpected_in_output or pa.output_text_ops), "notes": pa.view_notes,
           "findings": [finding(r) for r in pa.removed if r.level != "ok"]}
    if twins:
        # removed elements a kept copy on another page would make suspect, and this page's kept
        # elements with their sizes (per view), as the check of the whole set would use them
        out["maybe"] = [finding(r) for r in pa.removed if r.level == "ok" and twin_candidate(r)]
        kept: dict[tuple[str, str], list] = {}
        for k, st in pa.status.items():
            it = pa.parsed.items[k]
            if st == "kept" and it.element:
                kept.setdefault((it.element, f"{pa.page - 1}/{it.view}"), []).append(it.bbox())
        out["kept"] = {}
        for (el, key), boxes in kept.items():
            b = [x for x in boxes if x]
            ext = max(max(x[2] for x in b) - min(x[0] for x in b), max(x[3] for x in b) - min(x[1] for x in b)) if b else 0
            out["kept"].setdefault(el, []).append([key, round(ext, 4)])
    return out


app.mount("/static", StaticFiles(directory=STATIC), name="static")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="daniclean-web", description="Run the daniclean web app")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    a = ap.parse_args(argv)
    import uvicorn
    print(f"daniclean web: http://{a.host}:{a.port}")
    uvicorn.run(app, host=a.host, port=a.port, log_level="warning")
    return 0
