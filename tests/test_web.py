import io

import pikepdf
import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from planclean.web.app import app  # noqa: E402

from test_planclean import ELEV_VIEW, PLAN_VIEW, SHEET_VIEW, make_pdf  # noqa: E402

client = TestClient(app)


def _upload(path):
    with open(path, "rb") as f:
        r = client.post("/api/docs", files={"file": ("my sheet.pdf", f, "application/pdf")})
    assert r.status_code == 200, r.text
    return r.json()


def test_upload_page_and_export(tmp_path):
    doc = _upload(make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW, ELEV_VIEW))
    assert doc["pages"] == 2
    assert client.get("/").status_code == 200 and "<title>daniclean</title>" in client.get("/").text
    assert client.get("/static/app.js").status_code == 200

    page = client.get(f"/api/docs/{doc['id']}/pages/1").json()
    assert page["revit"] and page["width"] == 1000
    els = {e["id"]: e for e in page["elements"]}
    assert els["1:1"]["rule"] is None and els["1:5"]["rule"] == "symbol"
    assert els["1:1"]["items"][0]["d"]  # polylines to draw
    assert {v["id"]: v["output"] for v in page["views"]} == {"1": True, "4": False}

    # remove the walls, restore the symbol, PDF for page 1 only
    body = {"pages": [1], "drop": ["1:1"], "keep": ["1:5"]}
    r = client.post(f"/api/docs/{doc['id']}/export", json=body)
    assert r.status_code == 200 and r.headers["content-type"] == "application/pdf"
    assert "my%20sheet%20-%20plan.pdf" in r.headers["content-disposition"]
    pdf = pikepdf.open(io.BytesIO(r.content))
    assert len(pdf.pages) == 1
    ops = [str(i.operator) for i in pikepdf.parse_content_stream(pdf.pages[0])]
    assert ops.count("re") == 1  # the 4 pt symbol box is back; the wall poché rect is gone

    # DXF at 1/4" = 1'-0": 400 pt wide plan -> 400/72*48 in = 266.7 in
    r = client.post(f"/api/docs/{doc['id']}/export", json={"pages": [1], "format": "dxf", "scale": '1/4" = 1\'-0"'})
    assert r.status_code == 200 and "%28in%29.dxf" in r.headers["content-disposition"]
    ezdxf = pytest.importorskip("ezdxf")
    from ezdxf import recover
    d, auditor = recover.read(io.BytesIO(r.content))
    assert not auditor.errors
    xs = [v for e in d.modelspace() for v in (e.dxf.start.x, e.dxf.end.x)]
    assert max(xs) - min(xs) == pytest.approx(400 / 72 * 48, abs=0.5)


def test_view_override_and_audit(tmp_path):
    doc = _upload(make_pdf(tmp_path, ELEV_VIEW))
    page = client.get(f"/api/docs/{doc['id']}/pages/1", params={"views": "5"}).json()
    assert {v["id"]: v["output"] for v in page["views"]} == {"5": True, "6": False}
    r = client.post(f"/api/docs/{doc['id']}/export", json={"page_views": {"1": "6"}, "split": True})
    pdf = pikepdf.open(io.BytesIO(r.content))
    assert [list(map(str, p.obj.PlancleanSource.Views)) for p in pdf.pages] == [["6"]]

    res = client.post(f"/api/docs/{doc['id']}/audit", json={"drop": ["5:40"], "page_views": {"1": "5"}}).json()
    assert res["pages"][0]["broken"] is False


def test_bad_requests(tmp_path):
    r = client.post("/api/docs", files={"file": ("x.pdf", b"hello", "application/pdf")})
    assert r.status_code == 400
    assert client.get("/api/docs/nope/pages/1").status_code == 410  # gone: the browser resends the file
    doc = _upload(make_pdf(tmp_path, PLAN_VIEW))
    assert client.get(f"/api/docs/{doc['id']}/pages/9").status_code == 404
    assert client.get(f"/api/docs/{doc['id']}/pages/1", params={"views": "999"}).status_code == 400
    assert client.post(f"/api/docs/{doc['id']}/export", json={"disable": ["bogus"]}).status_code == 400
    assert client.post(f"/api/docs/{doc['id']}/export", json={"format": "dxf", "scale": "huge"}).status_code == 400


# a viewport title under the plan, the way Revit lays it out: name, then the scale below-right
TITLE = "BT /F1 12 Tf 1 0 0 1 100 80 Tm (LEVEL 9 FLOOR PLAN) Tj ET BT /F1 8 Tf 1 0 0 1 300 66 Tm (1/4\" = 1'-0\") Tj ET"


def test_scale_parsing():
    from planclean.titles import parse_scale
    cases = {'3/32" = 1\'-0"': ("in", 128), 'Scale: 1/4" = 1\'-0"': ("in", 48), '1 1/2"=1\'-0"': ("in", 8),
             '12" = 1\'-0"': ("in", 1), "3/8\u2033 = 1\u2032-0\u2033": ("in", 32), "SCALE 1 : 50": ("mm", 50 * 25.4)}
    for text, (unit, per_inch) in cases.items():
        sc = parse_scale(text)
        assert sc.unit == unit and sc.per_pt * 72 == pytest.approx(per_inch), text
    for text in ("R=4", "13.1-Pool Dec 3/32", "2 (1 PER 200)", "12' - 8\""):
        assert parse_scale(text) is None, text


def test_titles_and_auto_scale_dxf(tmp_path):
    pytest.importorskip("pypdfium2")
    doc = _upload(make_pdf(tmp_path, PLAN_VIEW + TITLE))
    page = client.get(f"/api/docs/{doc['id']}/pages/1").json()
    v = {x["id"]: x for x in page["views"]}["1"]
    assert v["title"] == "LEVEL 9 FLOOR PLAN"
    assert v["scale"]["label"] == '1/4" = 1\'-0"' and v["scale"]["unit"] == "in"

    r = client.post(f"/api/docs/{doc['id']}/export", json={"format": "dxf"})  # scale defaults to auto
    assert r.status_code == 200 and r.headers["x-planclean-units"] == "in"
    from ezdxf import recover
    d, _ = recover.read(io.BytesIO(r.content))
    xs = [x for e in d.modelspace() for x in (e.dxf.start.x, e.dxf.end.x)]
    assert max(xs) - min(xs) == pytest.approx(400 / 72 * 48, abs=0.5)  # 400 pt at 1/4" = 22'-2.7"


def test_auto_scale_without_titles_falls_back_to_points(tmp_path):
    doc = _upload(make_pdf(tmp_path, PLAN_VIEW))
    r = client.post(f"/api/docs/{doc['id']}/export", json={"format": "dxf"})
    assert r.headers["x-planclean-units"] == "pt" and "No%20drawing%20scale" in r.headers["x-planclean-notes"]


def test_dxf_gives_each_drawing_its_own_scale(tmp_path):
    from planclean.classify import Options
    from planclean.dxf import write_dxf
    from planclean.pipeline import classify_pages
    from ezdxf import recover
    path = make_pdf(tmp_path, ELEV_VIEW)  # two 300 pt wide drawings
    parsed = classify_pages(pikepdf.open(path), [0], Options())
    out = tmp_path / "x.dxf"
    write_dxf(parsed, str(out), scale=lambda pi, vid: 1.0 if vid == "5" else 2.0)
    d, _ = recover.readfile(str(out))
    widths = sorted({round(abs(e.dxf.end.x - e.dxf.start.x), 1) for e in d.modelspace()} - {0.0})
    assert widths == [300.0, 600.0]  # placed apart, each at its own scale
