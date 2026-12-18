"""Big sheet sets: compact parsing, the page cache, and exporting/checking a page at a time."""
import io

import pikepdf
import pytest

import planclean.parse as parse_mod
from planclean.classify import Options
from planclean.parse import parse_page
from planclean.pipeline import classify_pages, write_pdf, options_meta

from test_planclean import ELEV_VIEW, PLAN_VIEW, SHEET_VIEW, lines, make_pdf


def _same(a, b):
    return a.code == b.code and list(a.starts) == list(b.starts) and a.names == b.names and a.items == b.items


def test_chunked_parse_matches_whole_parse(tmp_path, monkeypatch):
    big = PLAN_VIEW + "\n".join(f"/Element{900 + i} BMC\nq\n{lines('0 0 0', 0.5, [(10 + i, 10, 10 + i, 90)])}\nQ\nEMC"
                                for i in range(300)) + "\n" + SHEET_VIEW
    path = make_pdf(tmp_path, big)
    pdf = pikepdf.open(path)
    monkeypatch.setattr(parse_mod, "CHUNK", 1 << 40)
    whole = parse_page(pdf, 0)
    monkeypatch.setattr(parse_mod, "CHUNK", 256)
    assert len(list(parse_mod._instruction_chunks(pdf.pages[0]))) > 20  # really in pieces
    chunked = parse_page(pdf, 0)
    assert _same(whole, chunked) and len(whole.names) > 1000
    # an instruction comes back as the text pikepdf writes for it
    k = next(i for i, n in enumerate(whole.names) if n == "RG")
    assert whole.op(k).endswith(b" RG")
    it = next(x for x in whole.items if x.kind == "path")
    assert whole.op_range(it.start, it.end).count(b"\n") == it.end - it.start


def test_inline_images_are_parsed_whole(tmp_path, monkeypatch):
    content = PLAN_VIEW + " q 10 0 0 10 0 0 cm BI /W 2 /H 1 /BPC 8 /CS /G ID \n\x00 EI Q " + SHEET_VIEW
    pdf = pikepdf.open(make_pdf(tmp_path, content))
    monkeypatch.setattr(parse_mod, "CHUNK", 64)
    a = parse_page(pdf, 0)
    monkeypatch.setattr(parse_mod, "CHUNK", 1 << 40)
    assert _same(a, parse_page(pdf, 0))


def test_output_is_unchanged_by_compact_parsing(tmp_path):
    pdf = pikepdf.open(make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW))
    buf = io.BytesIO()
    write_pdf(pdf, classify_pages(pdf, [0], Options()), buf, options_meta(Options()))
    out = pikepdf.open(io.BytesIO(buf.getvalue()))
    ops = [str(i.operator) for i in pikepdf.parse_content_stream(out.pages[0])]
    assert "Tj" not in ops and "RG" in ops and not out.pages[0].Contents.read_bytes().endswith(b"\n")


def test_page_cache_keeps_the_latest_pages_within_budget(monkeypatch):
    from types import SimpleNamespace
    from planclean.web import app as web
    monkeypatch.setattr(web, "CACHE_ITEMS", 100)
    c = web.PageCache()
    page = lambda n: SimpleNamespace(items=[0] * n)  # noqa: E731
    c[1] = page(60)
    c[2] = page(30)
    assert list(c) == [1, 2]
    c.get(1)  # used: now the newest
    c[3] = page(30)
    assert list(c) == [1, 3]  # 2 was the oldest
    c[4] = page(500)  # bigger than the budget on its own: still kept, alone
    assert list(c) == [4]


fastapi = pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from planclean.web import app as web  # noqa: E402


def test_a_fresh_server_opens_the_upload_from_blob_storage(tmp_path, monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    data = make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW).read_bytes()
    did = __import__("hashlib").sha256(data).hexdigest()[:32]
    url = "https://abc.private.blob.vercel-storage.com/daniclean/sheet-x1.pdf"
    fetched = []
    monkeypatch.setattr(web, "_fetch_blob", lambda u: fetched.append(u) or data)
    monkeypatch.setattr(web, "store", web.Store())  # nothing open yet, like a new instance
    c = TestClient(web.app)
    assert c.post(f"/api/docs/{did}/export", json={}).status_code == 410
    hdr = {"X-Daniclean-Source": url, "X-Daniclean-Name": "My%20sheet.pdf"}
    r = c.post(f"/api/docs/{did}/export", json={}, headers=hdr)
    assert r.status_code == 200 and fetched == [url]
    assert "My%20sheet%20-%20plan.pdf" in r.headers["content-disposition"]
    c.post(f"/api/docs/{did}/export", json={}, headers=hdr)
    assert fetched == [url]  # opened once
    monkeypatch.setattr(web, "store", web.Store())
    r = c.get(f"/api/docs/{did}/empty", params={"src": url, "name": "My sheet.pdf"})  # as an <img> would ask
    assert r.status_code == 200 and fetched == [url, url]
    monkeypatch.setattr(web, "store", web.Store())
    other = "https://abc.private.blob.vercel-storage.com/daniclean/other.pdf"
    monkeypatch.setattr(web, "_fetch_blob", lambda u: b"%PDF-1.7 something else")
    assert c.post(f"/api/docs/{did}/export", json={}, headers={"X-Daniclean-Source": other}).status_code == 400


def test_big_downloads_are_streamed(tmp_path, monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    monkeypatch.setattr(web, "STREAM_OVER", 100)
    c = TestClient(web.app)
    with open(make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW), "rb") as f:
        did = c.post("/api/docs", files={"file": ("s.pdf", f, "application/pdf")}).json()["id"]
    r = c.post(f"/api/docs/{did}/export", json={}, headers={"accept-encoding": "identity"})
    assert r.status_code == 200 and "content-length" not in r.headers  # chunked
    assert len(pikepdf.open(io.BytesIO(r.content)).pages) == 1


def test_dxf_parts_line_up_and_share_a_unit(tmp_path, monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    c = TestClient(web.app)
    with open(make_pdf(tmp_path, ELEV_VIEW, ELEV_VIEW), "rb") as f:
        did = c.post("/api/docs", files={"file": ("s.pdf", f, "application/pdf")}).json()["id"]
    whole = c.post(f"/api/docs/{did}/export", json={"format": "dxf", "scale": "paper"})
    one = c.post(f"/api/docs/{did}/export", json={"format": "dxf", "scale": "paper", "pages": [1]})
    w_whole, w_one = float(whole.headers["x-planclean-width"]), float(one.headers["x-planclean-width"])
    assert w_whole == pytest.approx(2 * w_one) and w_one > 600  # each part says where the next starts
    # no scale on these sheets: a part told the unit and fallback of an earlier part uses them
    r = c.post(f"/api/docs/{did}/export", json={"format": "dxf", "pages": [2], "unit": "in", "fallback": 2.0})
    assert r.headers["x-planclean-units"] == "in" and r.headers["x-planclean-factor"] == "2.0"
    assert float(r.headers["x-planclean-width"]) == pytest.approx(2 * w_one)


def test_check_parts_carry_what_the_whole_set_check_needs(tmp_path, monkeypatch):
    monkeypatch.delenv("DANICLEAN_PASSWORD", raising=False)
    c = TestClient(web.app)
    with open(make_pdf(tmp_path, PLAN_VIEW, PLAN_VIEW), "rb") as f:
        did = c.post("/api/docs", files={"file": ("s.pdf", f, "application/pdf")}).json()["id"]
    plain = c.post(f"/api/docs/{did}/audit", json={"pages": [1]}).json()["pages"][0]
    assert "kept" not in plain and "maybe" not in plain
    part = c.post(f"/api/docs/{did}/audit", json={"pages": [1], "twins": True}).json()["pages"][0]
    assert part["kept"]["1"][0][0] == "0/1-1"  # the walls, kept in view 1 of page 1
    assert all("score" in f and "seq" in f for f in part["findings"] + part["maybe"])
