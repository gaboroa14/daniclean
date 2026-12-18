"""daniclean-accuracy against a "hand-cleaned" plan made from the synthetic sheet."""
import json
import os
from pathlib import Path

import pikepdf
import pytest

pytest.importorskip("scipy")
pytest.importorskip("ezdxf")

from planclean import accuracy  # noqa: E402
from planclean.classify import Options  # noqa: E402
from planclean.dxf import write_dxf  # noqa: E402
from planclean.pipeline import classify_pages  # noqa: E402

from test_planclean import PLAN_VIEW, SHEET_VIEW, make_pdf  # noqa: E402


def _hand_cleaned(tmp_path, pdf, **opt):
    """What a person would have drawn: daniclean's output with some choices made differently,
    at 2 drawing units per point."""
    parsed = classify_pages(pikepdf.open(pdf), [0], Options(**opt))
    out = tmp_path / "hand.dxf"
    write_dxf(parsed, str(out), scale=2.0)
    return out


def test_finds_missing_and_extra_elements(tmp_path):
    pdf = make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW)
    # by hand: the light gray line (element 7) kept, the halftone piece (element 11) left out
    ref = accuracy.load_reference(str(_hand_cleaned(tmp_path, pdf, keep={"7"}, drop={"11"})))
    res = accuracy.compare(str(pdf), 1, ref)
    assert res.transform[0] == pytest.approx(2.0, rel=1e-3) and res.median_error < 0.05
    assert [e.key for e in res.missing] == ["7"] and res.missing[0].rule == "faint"
    assert [e.key for e in res.extra] == ["11"]
    assert res.coverage < 1.0  # the gray line is in the reference, not in the output
    again = accuracy.compare(str(pdf), 1, ref, transform=res.transform)  # same placement, no search
    assert [e.key for e in again.missing] == ["7"] and again.coverage == pytest.approx(res.coverage)


def test_cases_file_limits_and_saved_transforms(tmp_path, capsys):
    pdf = make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW)
    ref = _hand_cleaned(tmp_path, pdf, keep={"7"})
    cases = tmp_path / "cases.json"
    cases.write_text(json.dumps({"cases": [{"name": "plan", "pdf": pdf.name, "page": 1, "reference": ref.name,
                                            "max_missing": 0}]}))
    assert accuracy.main(["--cases", str(cases), "--save-transforms"]) == 1  # 1 missing > 0
    out = capsys.readouterr().out
    assert "missing:    1" in out and "FAILED plan" in out
    saved = json.loads(cases.read_text())["cases"][0]
    assert saved["transform"][0] == pytest.approx(2.0, rel=1e-3)
    # the faint rule off: daniclean keeps what the person kept
    assert accuracy.main(["--cases", str(cases), "--disable", "faint", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["cases"][0]["missing"] == 0


def test_frames_pick_one_plan_of_several(tmp_path):
    import ezdxf
    pdf = make_pdf(tmp_path, PLAN_VIEW + SHEET_VIEW)
    single = ezdxf.readfile(str(_hand_cleaned(tmp_path, pdf)))
    doc = ezdxf.new()
    msp = doc.modelspace()
    lines = [(e.dxf.start, e.dxf.end) for e in single.modelspace() if e.dxftype() == "LINE"]
    xs = [p.x for a, b in lines for p in (a, b)]
    ys = [p.y for a, b in lines for p in (a, b)]
    w, h = max(xs) - min(xs), max(ys) - min(ys)
    for dy in (0, -3 * h):  # the same plan twice, one above the other, each in a frame
        for a, b in lines:
            msp.add_line((a.x, a.y + dy), (b.x, b.y + dy), dxfattribs={"layer": "PLAN"})
        msp.add_lwpolyline([(min(xs) - 10, min(ys) - 10 + dy), (max(xs) + 10, min(ys) - 10 + dy),
                            (max(xs) + 10, max(ys) + 10 + dy), (min(xs) - 10, max(ys) + 10 + dy)],
                           close=True, dxfattribs={"layer": "FRAME"})
    msp.add_text("NOTES", dxfattribs={"layer": "PLAN"})  # text is never linework
    path = tmp_path / "two.dxf"
    doc.saveas(path)
    ref = accuracy.load_reference(str(path), frame_layer="frame")
    assert len(ref.frames) == 2 and ref.frames[0][1] > ref.frames[1][1]  # top-most first
    top, low = accuracy.compare(str(pdf), 1, ref, frame=1), accuracy.compare(str(pdf), 1, ref, frame=2)
    assert low.frame == 2 and not low.missing and not low.extra
    assert low.transform[1] == pytest.approx(top.transform[1], abs=1e-6)
    assert low.transform[2] - top.transform[2] == pytest.approx(-3 * h, abs=1e-6)  # on the lower plan


REAL = os.environ.get("PLANCLEAN_ACCURACY", "")


@pytest.mark.skipif(not REAL, reason="set PLANCLEAN_ACCURACY to a cases JSON file of real hand-cleaned plans")
def test_real_hand_cleaned_plans():
    assert accuracy.main(["--cases", REAL]) == 0, "daniclean got less accurate (see the output above)"
