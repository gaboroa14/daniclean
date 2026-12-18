"""Write kept linework as an AutoCAD R12 DXF, scaled to real-world units.

R12 is the most widely readable DXF flavor (AutoCAD, BricsCAD, Rhino, SketchUp, LibreCAD). It has
no units header, so the drawing is written in whatever unit `scale` produces (inches or mm) and
the caller says which.

Layers: PLAN (dark lines), PLAN-LIGHT (Revit halftone, light gray), POCHE (outlines of colored or
gray fills), DIMS (dimensions: their lines, and their measurements as TEXT). White masking fills
are left out: DXF can't mask, and they'd only add clutter.
"""
from __future__ import annotations

import io
from typing import Callable

from .features import lum
from .pipeline import Parsed, group_bbox, output_groups

LAYERS = (("PLAN", 7), ("PLAN-LIGHT", 8), ("POCHE", 8), ("DIMS", 2))
CAP = 0.72  # cap height / font size: DXF text height is the height of a capital
GAP = 72.0  # pt between drawings laid side by side


def _layer(it) -> str | None:
    if it.strokes and lum(it.stroke) < 0.99:
        return "PLAN" if lum(it.stroke) < 0.5 else "PLAN-LIGHT"
    if it.fills and lum(it.fill) < 0.95:
        return "POCHE"
    return None


def write_dxf(parsed: list[Parsed], out, scale: float | Callable[[int, str], float] = 1.0,
              split: bool = False, info: dict | None = None) -> int:
    """`scale` converts PDF points to drawing units: one number for everything, or a function
    (page index, view id) -> factor so each drawing gets its own scale. Drawings are laid out
    left to right: a sheet's views keep their arrangement when they share a scale, otherwise
    each view is placed on its own. Returns the number of LINE entities; `info["width"]` gets
    the width taken up, gap after the last drawing included (where a next part would start)."""
    factor = scale if callable(scale) else (lambda _pi, _vid: scale)
    buf = io.StringIO()
    w = buf.write
    w("0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\nAC1009\n0\nENDSEC\n")
    w("0\nSECTION\n2\nTABLES\n")
    w("0\nTABLE\n2\nLTYPE\n70\n1\n0\nLTYPE\n2\nCONTINUOUS\n70\n0\n3\nSolid line\n72\n65\n73\n0\n40\n0.0\n0\nENDTAB\n")
    w(f"0\nTABLE\n2\nLAYER\n70\n{len(LAYERS)}\n")
    for name, color in LAYERS:
        w(f"0\nLAYER\n2\n{name}\n70\n0\n62\n{color}\n6\nCONTINUOUS\n")
    w("0\nENDTAB\n0\nENDSEC\n")
    w("0\nSECTION\n2\nENTITIES\n")

    n = 0
    cursor = 0.0  # in drawing units
    for pi, page, plan in parsed:
        for group in output_groups(plan, split):
            factors = {r.view.id: factor(pi, r.view.id) for r in group}
            # views at different scales can't share one coordinate system: place them apart
            parts = [group] if len(set(factors.values())) <= 1 else [[r] for r in group]
            for part in parts:
                bbox = group_bbox(page, part)
                if not bbox:
                    continue
                x0, y0, x1, y1 = bbox
                f = factors[part[0].view.id]
                keep, dims = set(), set()
                for r in part:
                    keep |= r.keep_items
                    dims |= r.dim_items
                for k in sorted(keep):
                    it = page.items[k]
                    layer = _layer(it)
                    if layer is None:
                        continue
                    if k in dims:
                        layer = "DIMS"
                    for (ax, ay), (bx, by) in it.segments:
                        if ax == bx and ay == by:
                            continue
                        # page coords are y-down; DXF is y-up. Each drawing starts at x = cursor.
                        w(f"0\nLINE\n8\n{layer}\n"
                          f"10\n{(ax - x0) * f + cursor:.4f}\n20\n{(y1 - ay) * f:.4f}\n30\n0.0\n"
                          f"11\n{(bx - x0) * f + cursor:.4f}\n21\n{(y1 - by) * f:.4f}\n31\n0.0\n")
                        n += 1
                for r in part:
                    for key, texts in r.dims.items():
                        if key in r.reasons:
                            continue
                        for t in texts:
                            s = t.text.encode("ascii", "replace").decode().replace("%%", "%%%")
                            w(f"0\nTEXT\n8\nDIMS\n10\n{(t.x - x0) * f + cursor:.4f}\n20\n{(y1 - t.y) * f:.4f}\n30\n0.0\n"
                              f"40\n{t.size * CAP * f:.4f}\n1\n{s}\n50\n{t.angle % 360:.2f}\n")
                cursor += (x1 - x0 + GAP) * f
    w("0\nENDSEC\n0\nEOF\n")
    if info is not None:
        info["width"] = cursor

    data = buf.getvalue()
    if isinstance(out, (str, bytes)) or hasattr(out, "__fspath__"):
        with open(out, "w", newline="\r\n") as f:
            f.write(data)
    else:
        out.write(data.replace("\n", "\r\n").encode("ascii"))
    return n
