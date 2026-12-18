"""Dimensions: kept (with their measurements) by default, removable one by one or all at once."""
import io
import json

import pikepdf
import pytest

from planclean import audit as pc_audit
from planclean.classify import Options, classify
from planclean.dxf import write_dxf
from planclean.parse import parse_page
from planclean.pipeline import classify_pages, write_pdf
from test_planclean import WALLS, lines, make_pdf

pdfium = pytest.importorskip("pypdfium2")

# Revit sets the font once, in the first text block of the annotation layer (here a grid bubble
# that goes), and later text blocks just use it, along with its colour. A white masking fill in
# between sets white only inside q ... Q.
SHEET = f"""
/ViewRegion1-1 <<>> BDC
/Element1 BMC {WALLS} EMC
EMC
/ViewRegion1-0 <<>> BDC
/Element50 BMC {lines("0 0 0", 0.24, [(100, 520, 100, 600)])} BT /F1 9 Tf 0 0 0 rg 1 0 0 1 96 610 Tm (A) Tj ET EMC
/Element51 BMC q 1 1 1 rg 600 600 50 20 re f Q EMC
/Element60 BMC {lines("0 0 0", 0.24, [(100, 450, 500, 450), (100, 445, 100, 455), (500, 445, 500, 455),
                                      (97, 447, 103, 453), (497, 447, 503, 453)])}
  BT 1 0 0 1 280 454 Tm (12' - 6") Tj ET EMC
/Element61 BMC BT 1 0 0 1 300 470 Tm (OPEN TO BELOW) Tj ET EMC
EMC
"""


def _text(path, page=0):
    doc = pdfium.PdfDocument(str(path))
    try:
        return doc[page].get_textpage().get_text_range()
    finally:
        doc.close()


def test_dimensions_are_found_and_kept(tmp_path):
    src = make_pdf(tmp_path, SHEET)
    page = parse_page(pikepdf.open(src), 0)
    plan = classify(page, Options())
    r, = plan.results
    assert set(r.dims) == {"60"}  # the grid bubble's "A" and the note aren't measurements
    assert [t.text for t in r.dims["60"]] == ["12' - 6\""]
    assert "60" not in r.reasons and "50" not in r.elements
    kept_text = [k for k in r.keep_items if page.items[k].kind == "text"]
    assert len(kept_text) == 1 and kept_text[0] in r.dim_items

    removed = classify(parse_page(pikepdf.open(src), 0), Options(disabled_rules={"dimension"}))
    assert removed.results[0].reasons["60"] == "dimension"
    dropped = classify(parse_page(pikepdf.open(src), 0), Options(drop={"1:60"}))
    assert dropped.results[0].reasons["60"] == "manual"


def test_pdf_keeps_the_measurement_readable(tmp_path):
    src = make_pdf(tmp_path, SHEET)
    pdf = pikepdf.open(src)
    out = tmp_path / "out.pdf"
    write_pdf(pdf, classify_pages(pdf, [0], Options()), str(out), {})
    text = _text(out).replace("\u2019", "'")
    assert "12' - 6\"" in text and "OPEN" not in text and "A" not in text.replace("12' - 6\"", "")
    # the font and colour came from removed content: they're restated before the kept text
    with pikepdf.open(out) as o:
        content = o.pages[0].Contents.read_bytes().decode()
        assert "/F1" in o.pages[0].Resources.Font
    bt = content.index("BT")
    assert "/F1 9 Tf" in content[:bt] and content[:bt].rstrip().endswith("0 g")

    # the check accepts a dimension's text in the output
    pages, _ = pc_audit.audit(str(src), str(out))
    assert [pa.output_text_ops for pa in pages] == [0]

    none = tmp_path / "none.pdf"
    write_pdf(pdf, classify_pages(pdf, [0], Options(disabled_rules={"dimension"})), str(none), {})
    assert _text(none).strip() == ""
    with pikepdf.open(none) as o:
        assert "/Font" not in o.pages[0].Resources


def test_dxf_has_a_dims_layer_with_text(tmp_path):
    src = make_pdf(tmp_path, SHEET)
    pdf = pikepdf.open(src)
    buf = io.BytesIO()
    write_dxf(classify_pages(pdf, [0], Options()), buf, scale=96 / 72)  # 1/8" = 1'-0", in inches
    dxf = buf.getvalue().decode("ascii")
    assert "\r\nDIMS\r\n" in dxf and "\r\nTEXT\r\n" in dxf and "12' - 6\"" in dxf
    ezdxf = pytest.importorskip("ezdxf")
    doc = ezdxf.read(io.StringIO(dxf.replace("\r\n", "\n")))
    dims = [e for e in doc.modelspace() if e.dxf.layer == "DIMS"]
    (text,) = [e for e in dims if e.dxftype() == "TEXT"]
    line = max((e for e in dims if e.dxftype() == "LINE"), key=lambda e: (e.dxf.end - e.dxf.start).magnitude)
    assert (line.dxf.end - line.dxf.start).magnitude == pytest.approx(400 * 96 / 72)  # 400 pt at 1/8" = 44'-5 1/3"
    assert text.dxf.rotation == pytest.approx(0)
