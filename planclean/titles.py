"""Find each drawing's title and scale from the sheet's text ("FLOOR PLAN" over 1/4" = 1'-0").

Revit draws a viewport title as the view name with the scale on the line below it. The text is
part of the sheet, not tagged to the view, so it's matched by position: each scale string is
paired with the biggest text just above it, and each pair goes to the closest drawing.

Text extraction uses pypdfium2 (optional). Without it, views simply have no titles.
"""
from __future__ import annotations

import math
import re
import threading
from dataclasses import dataclass


# PDFium isn't thread-safe, even across documents: every call into it goes through this lock.
PDFIUM_LOCK = threading.RLock()


@dataclass
class Run:
    x0: float
    y0: float
    x1: float
    y1: float  # top-left page coords, like parse.py
    text: str

    @property
    def h(self) -> float:
        return self.y1 - self.y0


@dataclass
class Scale:
    label: str  # as printed, normalized: 3/32" = 1'-0"
    unit: str  # "in" | "mm"
    per_pt: float  # real-world units per PDF point

    def to_json(self) -> dict:
        return {"label": self.label, "unit": self.unit, "per_pt": self.per_pt}


@dataclass
class ViewTitle:
    title: str | None
    scale: Scale | None
    box: tuple[float, float, float, float] | None = None  # title + scale text, page coords


_QUOTES = str.maketrans({"\u2019": "'", "\u2032": "'", "\u00b4": "'", "\u2018": "'", "\u201d": '"', "\u201c": '"',
                         "\u2033": '"', "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-",
                         "\u00a0": " ", "\r": " ", "\n": " "})
_IMPERIAL = re.compile(
    r"""(?<![\d/])(?P<paper>\d+\s+\d+/\d+|\d+/\d+|\d+(?:\.\d+)?)\s*(?:"|''|in\b)\s*=\s*
        (?P<ft>\d+)\s*(?:'|ft\b)\s*(?:-?\s*(?P<inch>\d+)\s*(?:"|''))?""", re.X | re.I)
_METRIC = re.compile(r"(?<![\d.:/])1\s*:\s*(?P<n>\d+(?:\.\d+)?)(?![\d.:])")


def _num(s: str) -> float:
    total = 0.0
    for part in s.split():
        if "/" in part:
            a, b = part.split("/")
            total += float(a) / float(b)
        else:
            total += float(part)
    return total


def parse_scale(text: str) -> Scale | None:
    """3/32" = 1'-0" -> 128 real inches per paper inch; 1:100 -> 100 mm per mm."""
    t = text.translate(_QUOTES)
    m = _IMPERIAL.search(t)
    if m:
        paper = _num(m["paper"])
        real = int(m["ft"]) * 12 + (int(m["inch"]) if m["inch"] else 0)
        if paper > 0 and real > 0:
            label = f'{m["paper"].strip()}" = {m["ft"]}\'-{m["inch"] or 0}"'
            return Scale(label, "in", real / paper / 72)
    m = _METRIC.search(t)
    if m:
        n = float(m["n"])
        if 1 <= n <= 10000:
            return Scale(f"1:{m['n']}", "mm", 25.4 / 72 * n)
    return None


def text_runs(path: str, page_index: int) -> list[Run]:
    try:
        import pypdfium2 as pdfium
    except ImportError:
        return []
    with PDFIUM_LOCK:
        return _text_runs(pdfium, path, page_index)


def _text_runs(pdfium, path: str, page_index: int) -> list[Run]:
    doc = pdfium.PdfDocument(path)
    try:
        page = doc[page_index]
        x0, _, _, y1 = page.get_mediabox()
        tp = page.get_textpage()
        runs = []
        for i in range(tp.count_rects()):
            l, b, r, t = tp.get_rect(i)
            txt = " ".join(tp.get_text_bounded(l, b, r, t).split())
            if txt:
                runs.append(Run(l - x0, y1 - t, r - x0, y1 - b, txt))
        return runs
    finally:
        doc.close()


def render_region(path: str, page_index: int, box: tuple[float, float, float, float],
                  max_px: int = 640) -> bytes:
    """PNG of part of a page as printed (box in top-left page coords, like parse.py)."""
    import pypdfium2 as pdfium
    with PDFIUM_LOCK:
        doc = pdfium.PdfDocument(path)
        try:
            page = doc[page_index]
            mx0, _, _, my1 = page.get_mediabox()
            cx0, cy0, cx1, cy1 = page.get_cropbox()  # rendering is relative to the crop box
            W, H = cx1 - cx0, cy1 - cy0
            dx, dy = mx0 - cx0, cy1 - my1
            x0 = max(0.0, box[0] + dx); y0 = max(0.0, box[1] + dy)
            x1 = min(W, box[2] + dx); y1 = min(H, box[3] + dy)
            if x1 - x0 < 1 or y1 - y0 < 1:
                raise ValueError("region is outside the page")
            scale = max_px / max(x1 - x0, y1 - y0)
            img = page.render(scale=scale, crop=(x0, H - y1, W - x1, y0), may_draw_forms=False).to_pil()
            buf = __import__("io").BytesIO()
            img.convert("RGB").save(buf, "PNG", optimize=True)
            return buf.getvalue()
        finally:
            doc.close()


def _hgap(a0, a1, b0, b1) -> float:
    return max(0.0, max(a0, b0) - min(a1, b1))


_GENERIC = re.compile(r"^(scale\s*:?|n\.?t\.?s\.?|not to scale|\d+)$", re.I)  # bubble numbers, labels


def _titles_for_scales(runs: list[Run]) -> list[tuple[Run, Run | None, Scale]]:
    """(scale run, title run or None, parsed scale) for every scale string on the sheet."""
    out = []
    for s in runs:
        sc = parse_scale(s.text)
        if not sc:
            continue
        best, best_key = None, None
        for t in runs:
            if t is s or parse_scale(t.text) or _GENERIC.match(t.text) or len(t.text) < 2:
                continue
            gap = s.y0 - t.y1  # title sits above the scale line, close
            if not (-0.25 * s.h <= gap <= max(3.0 * s.h, 30.0)):
                continue
            # the title starts at the left end of the title line, often well left of the scale
            if _hgap(t.x0, t.x1, s.x0 - max(16 * s.h, 250.0), s.x1 + 2 * s.h) > 0:
                continue
            key = (round(t.h, 0), -gap)  # prefer the largest text, then the nearest
            if best_key is None or key > best_key:
                best, best_key = t, key
        out.append((s, best, sc))
    return out


def view_titles(runs: list[Run], views: list) -> dict[str, ViewTitle]:
    """Match title blocks to views (objects with .id, .bbox, .skipped). Views without a match
    are left out."""
    candidates = [v for v in views if v.bbox and v.skipped != "sheet"]
    pairs = _titles_for_scales(runs)
    scored = []
    for pi, (s, t, sc) in enumerate(pairs):
        bx0 = min(s.x0, t.x0) if t else s.x0
        bx1 = max(s.x1, t.x1) if t else s.x1
        by0 = t.y0 if t else s.y0
        for v in candidates:
            vx0, vy0, vx1, vy1 = v.bbox
            size = max(vx1 - vx0, vy1 - vy0)
            dx = _hgap(bx0, bx1, vx0, vx1)
            dy = by0 - vy1  # below the drawing is the norm; above or inside costs more
            if dy < 0:
                dy = min(abs(dy), abs(s.y1 - vy0)) * 2 if by0 > vy0 else (vy0 - s.y1) * 1.5
            cost = dx + max(dy, 0)
            if cost <= max(120.0, 0.25 * size):
                scored.append((cost, pi, v.id))
    scored.sort()
    used_p, out = set(), {}
    for cost, pi, vid in scored:
        if pi in used_p or vid in out:
            continue
        s, t, sc = pairs[pi]
        runs_ = [r for r in (s, t) if r]
        box = (min(r.x0 for r in runs_), min(r.y0 for r in runs_), max(r.x1 for r in runs_), max(r.y1 for r in runs_))
        out[vid] = ViewTitle(t.text if t else None, sc, box)
        used_p.add(pi)
    return out


def scales_differ(scales: list[Scale | None]) -> bool:
    vals = {round(s.per_pt, 9) for s in scales if s}
    return len(vals) > 1


def fmt_ft_in(inches: float) -> str:
    ft = math.floor(inches / 12)
    return f"{ft}'-{inches - 12 * ft:.1f}\""
