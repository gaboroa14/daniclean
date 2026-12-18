"""Dimensions: the measurements Revit draws on a plan (8' - 3", 349 1/2").

They live in a drawing's annotation layer (``ViewRegionN-0``) next to grid bubbles, tags, notes
and section marks, which all go. A dimension is one Revit element holding its dimension and
witness lines, its tick marks and its text, so it is found by its text: an annotation element
whose text reads like a measurement in feet and inches. (Metric dimensions print bare numbers,
which grid bubbles, door tags and room numbers do too, so they aren't recognized yet.) The text is read with PDFium (pypdfium2), which also gives
the marked-content tags of every text object; without pypdfium2 nothing is found.

The text is kept as text in the PDF. For the web view and the DXF, each piece of text is also
described here (string, position, angle, size).
"""
from __future__ import annotations

import ctypes
import math
import os
import re
from dataclasses import dataclass

from .titles import _QUOTES, PDFIUM_LOCK

# 8' - 3"   8'-3 1/2"   0' - 5"   349 1/2"   83"   12'
_IMPERIAL = re.compile(r"""^(?:\d+\s*'\s*-?\s*)?\d+(?:\s+\d+/\d+|/\d+)?\s*"$|^\d+\s*'$""")


@dataclass(slots=True)
class DimText:
    text: str
    x: float  # where the text starts on its baseline, page coords (y down, like parse.py)
    y: float
    angle: float  # degrees, counter-clockwise as seen on the sheet
    size: float  # font size in points (the em, not the cap height)

    def to_json(self) -> dict:
        return {"t": self.text, "x": round(self.x, 2), "y": round(self.y, 2),
                "a": round(self.angle, 1), "h": round(self.size, 2)}


def is_measurement(text: str) -> bool:
    return bool(_IMPERIAL.match(" ".join(text.translate(_QUOTES).split())))


def find_dimensions(path: str, page_index: int) -> dict[tuple[str, str], list[DimText]]:
    """(view, element) -> its text, for annotation elements with measurement text, e.g.
    ("1220901-0", "6190673"). Views and elements are named like parse.Item.view / .element."""
    if not path or not os.path.isfile(path):
        return {}
    try:
        import pypdfium2 as pdfium
        import pypdfium2.raw as R
    except ImportError:
        return {}
    with PDFIUM_LOCK:
        doc = pdfium.PdfDocument(path)
        try:
            return _find(pdfium, R, doc, page_index)
        finally:
            doc.close()


def _utf16(fill) -> str:
    n = fill(None, 0)
    if n <= 2:
        return ""
    buf = (ctypes.c_ushort * (n // 2 + 1))()
    fill(buf, n)
    return bytes(buf).decode("utf-16-le", "replace").split("\x00")[0]


def _tags(R, obj) -> tuple[str | None, str | None]:
    view = el = None
    for i in range(R.FPDFPageObj_CountMarks(obj)):
        m = R.FPDFPageObj_GetMark(obj, i)
        n = ctypes.c_ulong(0)
        if not R.FPDFPageObjMark_GetName(m, None, 0, ctypes.byref(n)) or n.value <= 2:
            continue
        buf = (ctypes.c_ushort * (n.value // 2 + 1))()
        R.FPDFPageObjMark_GetName(m, buf, n, ctypes.byref(n))
        name = bytes(buf).decode("utf-16-le", "replace").split("\x00")[0]
        if name.startswith("ViewRegion"):
            view = name[len("ViewRegion"):]
        elif name.startswith("Element"):
            el = name[len("Element"):]
    return view, el


def _find(pdfium, R, doc, page_index: int) -> dict[tuple[str, str], list[DimText]]:
    page = doc[page_index]
    x0, _, _, y1 = page.get_mediabox()
    tp = page.get_textpage()
    texts: dict[tuple[str, str], list[DimText]] = {}
    found: set[tuple[str, str]] = set()
    for obj in page.get_objects(max_depth=1):
        if obj.type != R.FPDF_PAGEOBJ_TEXT:
            continue
        view, el = _tags(R, obj.raw)
        if not view or not el or not view.endswith("-0"):
            continue
        # fonts often map ' and " to curly quotes (’ ”): straighten them, for the DXF's sake too
        s = _utf16(lambda buf, n: R.FPDFTextObj_GetText(obj.raw, tp.raw, buf, n)).translate(_QUOTES).strip()
        if not s:
            continue
        m = R.FS_MATRIX()
        if not R.FPDFPageObj_GetMatrix(obj.raw, ctypes.byref(m)):
            continue
        size = ctypes.c_float(0)
        R.FPDFTextObj_GetFontSize(obj.raw, ctypes.byref(size))
        # the matrix maps text space to the page: its y column gives the glyph height and angle
        em = size.value * math.hypot(m.c, m.d)
        angle = math.degrees(math.atan2(m.b, m.a))
        key = (view, el)
        texts.setdefault(key, []).append(DimText(s, m.e - x0, y1 - m.f, angle, em))
        if is_measurement(s):
            found.add(key)
    tp.close()
    page.close()
    return {key: texts[key] for key in found}
