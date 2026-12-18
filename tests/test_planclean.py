import json
import math
import os
from pathlib import Path

import pikepdf
import pytest

from planclean import audit as pc_audit
from planclean.classify import Options, classify
from planclean.cli import main
from planclean.parse import _color, parse_page


def lines(color: str, width: float, segs) -> str:
    return f"{color} RG {width} w " + " ".join(f"{a} {b} m {c} {d} l S" for a, b, c, d in segs)


WALLS = lines("0 0 0", 0.865, [(100, 100, 500, 100), (500, 100, 500, 400), (500, 400, 100, 400), (100, 400, 100, 100)])
PLAN_VIEW = f"""
/ViewRegion1-1 <<>> BDC
/Element1 BMC {WALLS} 0.5 0.5 0.5 rg 100 100 10 300 re f EMC
/Element2 BMC {lines("0 0 0", 0.24, [(x, 250, x + 7, 250) for x in range(120, 480, 18)])} EMC
/Element3 BMC {lines("0 0 0", 0.24, [(x, y, x + 4, y) for y in (300, 303, 306) for x in range(200, 300, 5)])} EMC
/Element4 BMC {lines("0 0 0", 0.36, [(100, 100, 300, 250), (500, 100, 300, 250), (100, 400, 300, 250), (500, 400, 300, 250)])} EMC
/Element5 BMC 0 0 0 RG 0.24 w 298 248 4 4 re S EMC
/Element6 BMC {lines("1 0 0", 2.5, [(60, 60, 540, 60)])} EMC
/Element7 BMC {lines("0.85 0.85 0.85", 1.3, [(150, 150, 450, 150)])} EMC
/Element8 BMC {lines("0 0 0", 0.36, [(900, 700, 960, 700)])} EMC
/Element11 BMC {lines("0.67 0.67 0.67", 0.28, [(200, 350, 260, 350), (260, 350, 260, 380)])} EMC
EMC
/ViewRegion1-0 <<>> BDC
/Element9 BMC BT /F1 12 Tf 1 0 0 1 200 420 Tm (PLAN) Tj ET {lines("0 0 0", 0.24, [(100, 420, 500, 420)])} EMC
EMC
"""
TABLE_VIEW = ("/ViewRegion2-1 <<>> BDC "
              + " ".join(f"/Element{20 + i} BMC {lines('0 0 0', 0.5, [(600, 100 + 20 * i, 900, 100 + 20 * i)])} EMC"
                         for i in range(5)) + " EMC")
MINOR_VIEW = f"/ViewRegion3-1 <<>> BDC /Element30 BMC {lines('0 0 0', 0.5, [(600, 600, 640, 600), (640, 600, 640, 640)])} 0.5 g 600 600 20 20 re f EMC EMC"
SHEET_VIEW = "/ViewRegion4-0 <<>> BDC BT /F1 20 Tf 1 0 0 1 700 50 Tm (TITLE BLOCK) Tj ET EMC"
ELEV_VIEW = f"""
/ViewRegion5-1 <<>> BDC
/Element40 BMC {lines("0 0 0", 0.865, [(100, 100, 400, 100), (400, 100, 400, 350), (400, 350, 100, 350), (100, 350, 100, 100)])} EMC
EMC
/ViewRegion6-1 <<>> BDC
/Element41 BMC {lines("0 0 0", 0.865, [(600, 100, 900, 100), (900, 100, 900, 350), (900, 350, 600, 350), (600, 350, 600, 100)])} EMC
EMC
"""


def make_pdf(tmp_path: Path, *pages: str, name="sheet.pdf") -> Path:
    pdf = pikepdf.new()
    font = pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1,
                                                BaseFont=pikepdf.Name.Helvetica))
    for content in pages:
        pdf.pages.append(pikepdf.Page(pikepdf.Dictionary(
            Type=pikepdf.Name.Page, MediaBox=[0, 0, 1000, 800],
            Resources=pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font)),
            Contents=pdf.make_stream(content.encode()))))
    path = tmp_path / name
    pdf.save(path)
    return path


def plan_for(path, page=0, **opt):
    pdf = pikepdf.open(path)
    return classify(parse_page(pdf, page), Options(**opt))


def ops(path, page=0):
    pdf = pikepdf.open(path)
    return [(str(i.operator), list(i.operands)) for i in pikepdf.parse_content_stream(pdf.pages[page])]


def test_element_rules(tmp_path):
    plan = plan_for(make_pdf(tmp_path, PLAN_VIEW))
    assert plan.revit and [r.view.id for r in plan.results] == ["1"]
    r = plan.results[0].reasons
    assert "1" not in r  # walls stay
    assert "3" not in r  # dense hatch is not a dashed line
    assert "11" not in r  # thin light gray = Revit halftone (fixtures) stays
    assert r["2"] == "dashed"
    assert r["4"] == "slope"
    assert r["5"] == "symbol"
    assert r["6"] == "site"
    assert r["7"] == "faint"  # thick very light gray reference line
    assert r["8"] == "outlier"


def test_mid_gray_thick_lines_stay(tmp_path):
    # thick ~0.75 gray lines are often curbs and slab edges: kept (only very light ones are removed)
    view = PLAN_VIEW.replace('0.85 0.85 0.85 RG 1.3', '0.75 0.75 0.75 RG 1.3')
    assert "7" not in plan_for(make_pdf(tmp_path, view)).results[0].reasons


def test_curved_walls_are_not_slope_lines(tmp_path):
    # a quarter-circle wall tessellated into short chords is off-grid but curved: kept
    arc = [(300 + 150 * math.cos(math.radians(a)), 250 + 150 * math.sin(math.radians(a))) for a in range(180, 271, 4)]
    wall = ("/Element60 BMC 0 0 0 RG 0.24 w " + " ".join(
        f"{x:.3f} {y:.3f} {'m' if i == 0 else 'l'}" for i, (x, y) in enumerate(arc)) + " S EMC ")
    view = PLAN_VIEW.replace("/Element11 BMC", wall + "/Element11 BMC", 1)
    r = plan_for(make_pdf(tmp_path, view)).results[0].reasons
    assert "60" not in r
    assert r["4"] == "slope"  # straight diagonal slope lines still go


def test_door_swing_and_handrail_dashes_stay(tmp_path):
    swing = lines("0 0 0", 0.24, [(380 + 9 * i, 110 + 15 * i, 385 + 9 * i, 118 + 15 * i) for i in range(12)])
    rail = lines("0 0 0", 0.24, [(x, y, x + 6, y) for y in (330, 334) for x in range(150, 330, 8)])
    view = PLAN_VIEW.replace("/Element11 BMC", f"/Element61 BMC {swing} EMC /Element62 BMC {rail} EMC /Element11 BMC", 1)
    r = plan_for(make_pdf(tmp_path, view)).results[0].reasons
    assert "61" not in r  # thin diagonal dashes: a door opening in elevation
    assert "62" not in r  # two dashed runs side by side: a handrail
    assert r["2"] == "dashed"  # one sparse dashed run along the grid still goes


def test_small_pieces_attached_to_walls_are_kept(tmp_path):
    mullion = lines("0 0 0", 0.24, [(200, 100, 200, 106), (200, 106, 204, 106), (204, 106, 204, 100)])
    view = PLAN_VIEW.replace("/Element11 BMC", f"/Element63 BMC {mullion} EMC /Element11 BMC", 1)
    path = make_pdf(tmp_path, view)
    res = plan_for(path).results[0]
    assert "63" not in res.reasons and "63" in res.fixtures
    assert res.reasons["5"] == "symbol"  # sits only on removed slope lines: still a symbol
    assert plan_for(path, attach_points=0).results[0].reasons["63"] == "symbol"
    assert plan_for(path, disabled_rules={"fixture"}).results[0].reasons["63"] == "symbol"


def test_view_selection(tmp_path):
    path = make_pdf(tmp_path, PLAN_VIEW + TABLE_VIEW + MINOR_VIEW + SHEET_VIEW)
    views = {v.id: v.skipped for v in plan_for(path).views}
    assert views == {"1": None, "2": "table", "3": "minor", "4": "sheet"}
    assert {r.view.id for r in plan_for(path, views="all").results} == {"1", "3"}
    assert [r.view.id for r in plan_for(path, views="largest").results] == ["1"]
    assert [r.view.id for r in plan_for(path, views="3").results] == ["3"]
    with pytest.raises(ValueError):
        plan_for(path, views="999")


def test_multiple_drawings_on_one_sheet(tmp_path):
    plan = plan_for(make_pdf(tmp_path, ELEV_VIEW))
    assert {r.view.id for r in plan.results} == {"5", "6"}


def test_overrides(tmp_path):
    path = make_pdf(tmp_path, PLAN_VIEW)
    r = plan_for(path, drop={"1"}, keep={"2"}, disabled_rules={"slope"}).results[0].reasons
    assert r["1"] == "manual" and "2" not in r and "4" not in r
    r = plan_for(path, drop={"1:11"}).results[0].reasons  # view-scoped id
    assert r["11"] == "manual"
    r = plan_for(path, drop={"9:11"}).results[0].reasons  # other view: no effect
    assert "11" not in r


def test_cli_multipage_and_split(tmp_path, capsys):
    src = make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW, ELEV_VIEW)
    out = tmp_path / "out.pdf"
    assert main([str(src), str(out)]) == 0
    assert len(pikepdf.open(out).pages) == 2

    assert main([str(src), str(out), "--pages", "2"]) == 0
    assert len(pikepdf.open(out).pages) == 1

    assert main([str(src), str(out), "--split"]) == 0
    pdf = pikepdf.open(out)
    assert len(pdf.pages) == 3  # plan + two elevations
    widths = [float(p.MediaBox[2]) - float(p.MediaBox[0]) for p in pdf.pages]
    assert widths[1:] == pytest.approx([300 + 72, 300 + 72])  # each view cropped on its own
    assert "page 2" in capsys.readouterr().out


def test_output_content_and_colors(tmp_path):
    src = make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW)
    out = tmp_path / "out.pdf"
    assert main([str(src), str(out)]) == 0
    o = ops(out)
    names = [n for n, _ in o]
    assert "BT" not in names and "Do" not in names
    assert names.count("S") == 4 + 60 + 2  # walls + hatch + halftone fixture
    strokes = {tuple(round(c, 2) for c in _color(a)) for n, a in o if n == "RG"}
    # no colors left; dark -> black; light grays (halftone) stay light
    assert all(r == g == b and (r == 0 or r >= 0.5) for r, g, b in strokes)
    assert (0.67, 0.67, 0.67) in strokes
    fills = [tuple(float(x) for x in a) for n, a in o if n == "rg"]
    assert (0.5, 0.5, 0.5) in fills  # gray poché fill untouched
    pdf = pikepdf.open(out)
    x0, y0, x1, y1 = (float(v) for v in pdf.pages[0].MediaBox)
    assert (x1 - x0, y1 - y0) == pytest.approx((400 + 72, 300 + 72), abs=1)


def test_list_views(tmp_path, capsys):
    assert main([str(make_pdf(tmp_path, PLAN_VIEW + TABLE_VIEW, ELEV_VIEW)), "--list-views"]) == 0
    out = capsys.readouterr().out
    assert "page 2" in out and "skip: table" in out


# a door on the left wall: 25 pt leaf + quarter-circle swing tessellated the way Revit does
_ARC = [(100 + 25 * math.cos(math.radians(a)), 200 + 25 * math.sin(math.radians(a))) for a in range(0, 91, 10)]
DOOR = ("/Element50 BMC 0 0 0 RG 0.36 w 100 200 m 125 200 l S "
        + f"{_ARC[0][0]:.3f} {_ARC[0][1]:.3f} m " + " ".join(f"{x:.3f} {y:.3f} l" for x, y in _ARC[1:]) + " S EMC")
DOOR_VIEW = PLAN_VIEW.replace("/Element11 BMC", DOOR + " /Element11 BMC", 1)


def _audit(src, out):
    pages, warnings = pc_audit.audit(str(src), str(out))
    return pages, {r.element: r for pa in pages for r in pa.removed}


def test_audit_default_output_is_clean(tmp_path):
    src = make_pdf(tmp_path, DOOR_VIEW + SHEET_VIEW, ELEV_VIEW)
    out = tmp_path / "out.pdf"
    assert main([str(src), str(out)]) == 0
    pages, removed = _audit(src, out)
    assert [pa.page for pa in pages] == [1, 2]
    assert all(pa.unexpected_in_output == 0 and pa.output_text_ops == 0 for pa in pages)
    assert "50" not in removed  # the door is kept
    assert {e for e, r in removed.items() if r.level == "suspect"} == set()
    assert all(r.rule != "unexplained" for r in removed.values())
    assert removed["5"].rule == "symbol" and removed["2"].rule == "dashed"


# a 10 pt sink: a tessellated half-circle hanging off the top wall
_BOWL = [(250 + 5 * math.cos(math.radians(a)), 100 + 5 * math.sin(math.radians(a))) for a in range(0, 181, 15)]
SINK = ("/Element51 BMC 0 0 0 RG 0.24 w " + f"{_BOWL[0][0]:.3f} {_BOWL[0][1]:.3f} m "
        + " ".join(f"{x:.3f} {y:.3f} l" for x, y in _BOWL[1:]) + " S EMC")
LAMP = ("/Element52 BMC 0 0 0 RG 0.24 w " + " ".join(  # same shape floating mid-room: a light
    f"{x:.3f} {y + 150:.3f} {'m' if i == 0 else 'l'}" for i, (x, y) in enumerate(_BOWL)) + " S EMC")


def test_small_fixtures_on_walls_are_kept(tmp_path):
    path = make_pdf(tmp_path, PLAN_VIEW.replace("/Element11 BMC", SINK + " " + LAMP + " /Element11 BMC", 1))
    res = plan_for(path).results[0]
    assert "51" not in res.reasons and res.fixtures == {"51"}  # sink on the wall stays
    assert res.reasons["52"] == "symbol"  # same size, not attached: removed
    assert res.reasons["5"] == "symbol"
    assert plan_for(path, disabled_rules={"fixture"}).results[0].reasons["51"] == "symbol"


def test_audit_flags_door_lost_to_aggressive_symbol_rule(tmp_path, capsys):
    src = make_pdf(tmp_path, DOOR_VIEW)
    out = tmp_path / "out.pdf"
    assert main([str(src), str(out), "--symbol-size", "30"]) == 0
    assert "50" not in _audit(src, out)[1]  # the fixture guard keeps doors even then
    assert main([str(src), str(out), "--symbol-size", "30", "--disable", "fixture"]) == 0
    _, removed = _audit(src, out)
    door = removed["50"]
    assert door.rule == "symbol" and door.level == "suspect"
    assert any("door swing" in s for s in door.signals)
    assert removed["5"].level == "ok"  # the 4 pt symbol is still fine
    review = tmp_path / "review.pdf"
    assert pc_audit.main([str(src), str(out), "--review", str(review), "--strict"]) == 1
    assert "50" in capsys.readouterr().out and len(pikepdf.open(review).pages) == 1


# a 20 pt door threshold closing the gap between two wall stubs
THRESHOLD_VIEW = PLAN_VIEW.replace("/Element11 BMC", (
    "/Element53 BMC " + lines("0 0 0", 0.865, [(300, 100, 300, 160), (320, 100, 320, 160)]) + " EMC "
    "/Element54 BMC " + lines("0 0 0", 0.24, [(300, 160, 320, 160), (300, 161, 320, 161)]) + " EMC "
    "/Element11 BMC"), 1)


def test_audit_flags_threshold_spanning_an_opening(tmp_path):
    src = make_pdf(tmp_path, THRESHOLD_VIEW)
    out = tmp_path / "out.pdf"
    assert main([str(src), str(out), "--symbol-size", "30", "--disable", "fixture"]) == 0
    _, removed = _audit(src, out)
    assert removed["54"].rule == "symbol"
    assert any("spanning a gap" in s for s in removed["54"].signals) and removed["54"].level == "review"


def test_audit_catches_unexplained_removal_and_tampering(tmp_path):
    src = make_pdf(tmp_path, PLAN_VIEW)
    out = tmp_path / "out.pdf"
    assert main([str(src), str(out), "--drop", "1"]) == 0
    _, removed = _audit(src, out)
    assert removed["1"].rule == "manual" and removed["1"].level == "ok"  # asked for: not flagged

    # pretend the cleaner dropped the walls on its own: no rule explains it
    pdf = pikepdf.open(out, allow_overwriting_input=True)
    pdf.docinfo["/PlancleanOptions"] = json.dumps({"symbol_size": 12})
    # and slip in a stroke that isn't in the source
    page = pdf.pages[0]
    page.contents_add(pdf.make_stream(b"0 0 0 RG 1 w 0 0 m 50 50 l S"))
    pdf.save(out)
    pages, removed = _audit(src, out)
    assert removed["1"].rule == "unexplained" and removed["1"].level == "suspect"
    assert pages[0].unexpected_in_output == 1
    assert pc_audit.main([str(src), str(out), "--review", str(tmp_path / "r.pdf")]) == 2


SAMPLES = [p for p in os.environ.get("PLANCLEAN_SAMPLES", "").split(os.pathsep) if p]


@pytest.mark.parametrize("sample", SAMPLES or [None])
def test_real_sheets(tmp_path, sample):
    if not sample:
        pytest.skip("set PLANCLEAN_SAMPLES to real Revit sheet PDFs (os.pathsep-separated)")
    out = tmp_path / "plan.pdf"
    assert main([sample, str(out)]) == 0
    pdf = pikepdf.open(out)
    for page in pdf.pages:
        names = [str(i.operator) for i in pikepdf.parse_content_stream(page)]
        assert "BT" not in names and names.count("S") > 100
