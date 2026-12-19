"""Layers: taking one kind of linework out of an element or a page while keeping the rest."""
import math

import pikepdf

from planclean import audit as pc_audit
from planclean.classify import Options, classify
from planclean.layers import part_keys, shape_classes, style_of
from planclean.parse import parse_page
from planclean.pipeline import classify_pages, options_meta, write_pdf
from test_planclean import WALLS, make_pdf

GRAY = "0.8235 0.8235 0.8235"  # d2d2d2
GREEN = "0.8 1 0.8"  # ccffcc, a pale underlay colour


def _grid():
    """Diagonal-free paving grid, each line broken into short bits with tiny gaps (like Revit)."""
    segs = []
    for y in (150, 200, 250, 300, 350):
        segs += [(x, y, x + 3.6, y) for x in [120 + 4 * k for k in range(90)]]
    for x in (150, 250, 350, 450):
        segs += [(x, y, x, y + 3.6) for y in [120 + 4 * k for k in range(65)]]
    return segs


def _triangle(x, y):
    return f"{x} {y} m {x + 4} {y} l {x + 2} {y + 3.5} l h S"


PAVING = ("/Element60 BMC " + f"{GRAY} RG 0.28 w "
          + " ".join(f"{a:.1f} {b:.1f} m {c:.1f} {d:.1f} l S" for a, b, c, d in _grid())
          # speckle: tiny dashes repeating every 20 pt on the same rows (collinear, far apart)
          + " " + " ".join(f"{x + 7} {y + 9} m {x + 8.5} {y + 9} l S" for x in range(120, 480, 20) for y in range(120, 380, 20))
          # triangles and dots
          + " " + " ".join(_triangle(x + 12, y + 3) for x in range(120, 480, 40) for y in range(120, 380, 40))
          + " " + " ".join(f"{x + 3} {y + 15} m {x + 3.02} {y + 15} l S" for x in range(120, 480, 30) for y in range(120, 380, 30))
          + " EMC")
UNDERLAY = ("/Element61 BMC " + f"{GREEN} RG 0.24 w "
            + " ".join(f"{x} 200 m {x} 260 l S" for x in range(200, 300, 6)) + " EMC")
VIEW = f"/ViewRegion1-1 <<>> BDC /Element1 BMC {WALLS} EMC {PAVING} {UNDERLAY} EMC"


def _items(path, element):
    page = parse_page(pikepdf.open(path), 0)
    return page, {k: it for k, it in enumerate(page.items) if it.element == element and it.kind == "path"}


def test_shapes_split_grid_from_texture(tmp_path):
    page, items = _items(make_pdf(tmp_path, VIEW), "60")
    shapes = shape_classes(items)
    def is_grid(it):  # grid bits are single 3.6 pt pieces; speckle 1.5 pt, dots, triangles
        return len(it.segments) == 1 and abs(math.dist(*it.segments[0]) - 3.6) < 0.05

    grid = [k for k, it in items.items() if is_grid(it)]
    rest = [k for k in items if k not in grid]
    assert grid and rest
    assert all(shapes[k] == "line" for k in grid)
    assert all(shapes[k] == "mark" for k in rest), [items[k].segments for k in rest if shapes[k] != "mark"][:3]
    keys = part_keys(items)
    assert {keys[k] for k in grid} == {"s|d2d2d2|0.28|-|line"}
    assert {keys[k] for k in rest} == {"s|d2d2d2|0.28|-|mark"}
    assert style_of("s|d2d2d2|0.28|-|mark") == "s|d2d2d2|0.28|-" and style_of("f|ffffff") == "f|ffffff"


def test_drop_one_layer_of_an_element(tmp_path):
    path = make_pdf(tmp_path, VIEW)
    page, items = _items(path, "60")
    base = classify(page, Options())
    assert "60" not in base.results[0].reasons and all(k in base.keep_items for k in items)
    plan = classify(parse_page(pikepdf.open(path), 0), Options(parts={"1:60~s|d2d2d2|0.28|-|line": "drop"}))
    keys = part_keys(items)
    for k in items:
        assert (k in plan.keep_items) == (keys[k] != "s|d2d2d2|0.28|-|line")
    assert plan.results[0].part_drops == {k for k in items if keys[k].endswith("|line")}


def test_layer_wide_drop_and_element_exception(tmp_path):
    path = make_pdf(tmp_path, VIEW)
    _, under = _items(path, "61")
    plan = classify(parse_page(pikepdf.open(path), 0), Options(parts={"1:*~s|ccffcc|0.24|-": "drop"}))
    assert not any(k in plan.keep_items for k in under)
    _, paving = _items(path, "60")
    assert all(k in plan.keep_items for k in paving)  # other styles untouched
    plan = classify(parse_page(pikepdf.open(path), 0), Options(parts={
        "1:*~s|ccffcc|0.24|-": "drop", "1:61~s|ccffcc|0.24|-|line": "keep"}))
    assert all(k in plan.keep_items for k in under)  # the element's own choice wins
    # a removed element can have one layer brought back
    plan = classify(parse_page(pikepdf.open(path), 0), Options(drop={"1:61"}, parts={"1:61~s|ccffcc|0.24|-": "keep"}))
    assert all(k in plan.keep_items for k in under) and plan.results[0].part_keeps


def test_sheet_wide_choices_carried_from_another_sheet(tmp_path):
    """A cleanup carried to a sheet (sheetN:...) applies to every drawing on it, but a choice
    made in the drawing itself still wins; other sheets are untouched."""
    path = make_pdf(tmp_path, VIEW)
    _, under = _items(path, "61")
    _, paving = _items(path, "60")
    run = lambda **kw: classify(parse_page(pikepdf.open(path), 0), Options(**kw))
    plan = run(parts={"sheet1:*~s|ccffcc|0.24|-": "drop"})
    assert not any(k in plan.keep_items for k in under) and all(k in plan.keep_items for k in paving)
    assert all(k in run(parts={"sheet2:*~s|ccffcc|0.24|-": "drop"}).keep_items for k in under)  # another sheet
    plan = run(parts={"sheet1:*~s|ccffcc|0.24|-": "drop", "1:*~s|ccffcc|0.24|-": "keep"})
    assert all(k in plan.keep_items for k in under)  # the drawing's own layer choice wins
    # whole elements, by Revit element id
    plan = run(drop={"sheet1:60"})
    assert plan.results[0].reasons.get("60") == "manual"
    assert "60" not in run(drop={"sheet2:60"}).results[0].reasons
    assert "60" not in run(drop={"sheet1:60"}, keep={"1:60"}).results[0].reasons  # drawing's choice wins
    assert run(drop={"1:60"}, keep={"sheet1:60"}).results[0].reasons.get("60") == "manual"


def test_output_and_audit_respect_layers(tmp_path):
    src = make_pdf(tmp_path, VIEW)
    opt = Options(parts={"1:60~s|d2d2d2|0.28|-|line": "drop", "1:*~s|ccffcc|0.24|-": "drop"})
    pdf = pikepdf.open(src)
    parsed = classify_pages(pdf, [0], opt)
    out = tmp_path / "out.pdf"
    write_pdf(pdf, parsed, str(out), options_meta(opt))
    with pikepdf.open(out) as o:
        assert "\"parts\"" in str(o.docinfo["/PlancleanOptions"])
    kept_out = parse_page(pikepdf.open(out), 0)
    n_paving_out = sum(1 for it in kept_out.items if it.element == "60")
    _, paving = _items(src, "60")
    assert 0 < n_paving_out < len(paving)
    assert not any(it.element == "61" for it in kept_out.items)
    pages, warnings = pc_audit.audit(str(src), str(out))
    assert not warnings
    levels = {(r.element, r.rule): r.level for r in pages[0].removed}
    assert levels.get(("61", "manual")) == "ok" and levels.get(("60", "manual")) == "ok", levels
    assert not any(r.rule == "unexplained" for r in pages[0].removed)
