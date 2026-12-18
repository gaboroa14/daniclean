"""Parse a PDF page's content stream into paintable items.

Each painted path, text block and image becomes an ``Item`` that remembers
which op indices produced it, the graphics state it was painted with, and the
marked-content tags it sat inside (Revit tags views as ``/ViewRegionN-0|1``
and every element as ``/ElementN``).
"""
from __future__ import annotations

import itertools
import math
import os
import re
from array import array
from dataclasses import dataclass, field

import pikepdf

PAINT_OPS = {"S", "s", "f", "F", "f*", "B", "B*", "b", "b*", "n"}
PATH_OPS = {"m", "l", "c", "v", "y", "re", "h"}
VIEW_RE = re.compile(r"^/?ViewRegion(\d+)-(\d+)$")
ELEMENT_RE = re.compile(r"^/?Element(\d+)$")

Segment = tuple[tuple[float, float], tuple[float, float]]


@dataclass(slots=True)  # big sheets have hundreds of thousands of these
class Item:
    kind: str  # "path" | "text" | "image"
    start: int  # first op index (inclusive)
    end: int  # last op index (inclusive)
    view: str | None = None  # e.g. "1220901-1"
    element: str | None = None  # e.g. "24921012"
    paint: str = ""  # paint operator for paths
    stroke: tuple[float, float, float] = (0.0, 0.0, 0.0)
    fill: tuple[float, float, float] = (0.0, 0.0, 0.0)
    width: float = 1.0  # line width in page units (CTM applied)
    dashed: bool = False  # explicit dash array set via `d`
    segments: list[Segment] = field(default_factory=list)  # page coords, y down
    curves: int = 0  # number of Bezier curve ops in the path (arcs, circles)

    @property
    def strokes(self) -> bool:
        return self.paint in {"S", "s", "B", "B*", "b", "b*"}

    @property
    def fills(self) -> bool:
        return self.paint in {"f", "F", "f*", "B", "B*", "b", "b*"}

    def bbox(self):
        if not self.segments:
            return None
        xs = [p[0] for s in self.segments for p in s]
        ys = [p[1] for s in self.segments for p in s]
        return (min(xs), min(ys), max(xs), max(ys))


@dataclass
class ParsedPage:
    # The instructions, as the text pikepdf writes for them, one per line: `code` holds them all
    # and `starts[i]` is where instruction i begins (len(names) + 1 entries). pikepdf's own
    # instruction objects take ~0.45 kB each, about 1 GB for a big sheet, too much to keep.
    code: bytes
    starts: array
    names: list[str]  # operator name per instruction
    items: list[Item]
    mediabox: tuple[float, float, float, float]
    has_annots: bool
    item_index: dict = field(default_factory=dict)  # id(item) -> index
    index: int = 0  # 0-based page number in the source PDF
    parts: dict = field(default_factory=dict)  # (view, element) -> {item index: part key}, see layers
    source: str | None = None  # the PDF file it came from, when there is one (for reading its text)
    dims: dict | None = None  # (annotation view, element) -> [DimText], see annotations; None: not read yet

    def __post_init__(self):
        self.item_index = {id(it): k for k, it in enumerate(self.items)}

    def op(self, i: int) -> bytes:
        """Instruction i as content-stream text, e.g. b"0.5 0.5 0.5 RG"."""
        return self.code[self.starts[i]:self.starts[i + 1] - 1]

    def op_range(self, a: int, b: int) -> bytes:
        """Instructions a..b (inclusive), one per line."""
        return self.code[self.starts[a]:self.starts[b + 1] - 1]


def _lines(ops) -> list[bytes]:
    """The instructions as text, one line each."""
    lines = pikepdf.unparse_content_stream(ops).split(b"\n")
    if len(lines) != len(ops):  # an instruction spans lines (inline image data): one at a time
        lines = [pikepdf.unparse_content_stream([ins]) for ins in ops]
    return lines


CHUNK = 2 << 20  # bytes of content stream parsed at a time
_BOUNDARY = re.compile(rb"\n(?:Q|EMC)[ \t\r]*\n")  # a line holding just Q or EMC: an instruction ends here
_INLINE_IMAGE = re.compile(rb"(?:^|\s)BI\s")


def _instruction_chunks(page: pikepdf.Page):
    """The page's instructions, a few MB of content stream at a time. pikepdf builds a Python
    object per instruction (~0.45 kB each); parsing a big sheet in one go would hold a million
    or more of them at once. Pages with inline images are parsed whole (their binary data could
    look like a split point)."""
    contents = page.obj.get("/Contents")
    streams = list(contents) if isinstance(contents, pikepdf.Array) else [contents] if contents is not None else []
    try:
        raw = b"\n".join(st.read_bytes() for st in streams)  # qpdf also joins them with a newline
    except (pikepdf.PdfError, AttributeError, TypeError):
        raw = None
    if raw is None or len(raw) <= 2 * CHUNK or _INLINE_IMAGE.search(raw):
        yield pikepdf.parse_content_stream(page)
        return
    scratch = pikepdf.new()
    pos = 0
    while pos < len(raw):
        m = _BOUNDARY.search(raw, pos + CHUNK) if pos + 2 * CHUNK < len(raw) else None
        end = m.end() if m else len(raw)
        yield pikepdf.parse_content_stream(pikepdf.Stream(scratch, raw[pos:end]))
        pos = end


def _mul(m, n):
    a, b, c, d, e, f = m
    A, B, C, D, E, F = n
    return (a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D,
            e * A + f * C + E, e * B + f * D + F)


def _cmyk_to_rgb(c, m, y, k):
    return ((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k))


def _color(operands):
    v = [float(x) for x in operands if _is_num(x)]  # pikepdf yields Decimal for reals
    if len(v) == 1:
        return (v[0], v[0], v[0])
    if len(v) == 3:
        return tuple(v)
    if len(v) == 4:
        return _cmyk_to_rgb(*v)
    return None


def _is_num(x):
    try:
        float(x)
        return True
    except (TypeError, ValueError):
        return False


def _bezier(p0, p1, p2, p3, n=6):
    pts = []
    for i in range(1, n + 1):
        t = i / n
        mt = 1 - t
        pts.append((
            mt**3 * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t**3 * p3[0],
            mt**3 * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t**3 * p3[1],
        ))
    return pts


def parse_page(pdf: pikepdf.Pdf, page_index: int = 0) -> ParsedPage:
    page = pdf.pages[page_index]
    mb = tuple(float(v) for v in page.MediaBox)
    x0, y1 = mb[0], mb[3]

    gs = {"ctm": (1, 0, 0, 1, 0, 0), "stroke": (0.0, 0.0, 0.0), "fill": (0.0, 0.0, 0.0),
          "w": 1.0, "dash": False}
    stack: list[dict] = []
    mc: list[tuple[str, str]] = []  # (kind, value)
    items: list[Item] = []

    path_start = None
    segs: list[Segment] = []
    cur = None
    sub_start = None
    text_start = None

    def tp(x, y):
        a, b, c, d, e, f = gs["ctm"]
        X, Y = a * x + c * y + e, b * x + d * y + f
        return (X - x0, y1 - Y)

    def current_tags():
        view = element = None
        for kind, val in mc:
            if kind == "view":
                view = val
            elif kind == "element":
                element = val
        return view, element

    code_parts: list[bytes] = []
    starts = array("Q", [0])
    names: list[str] = []
    interned: dict[str, str] = {}
    for ops in _instruction_chunks(page):
        lines = _lines(ops)
        starts.extend(itertools.islice(itertools.accumulate(lines, lambda pos, ln: pos + len(ln) + 1,
                                                            initial=starts[-1]), 1, None))
        code_parts.append(b"\n".join(lines) + b"\n")
        del lines
        base = len(names)
        names.extend(interned.setdefault(n, n) for n in (str(ins.operator) for ins in ops))
        for j in range(len(ops)):
            ins = ops[j]
            ops[j] = None  # free each pikepdf instruction once read
            i = base + j
            o = names[i]
            if text_start is not None:
                if o == "ET":
                    v, e = current_tags()
                    items.append(Item("text", text_start, i, v, e))
                    text_start = None
                continue
            if o == "BT":
                text_start = i
                continue
            operands = ins.operands

            if o in PATH_OPS:
                if path_start is None:
                    path_start = i
                    segs = []
                    ncurves = 0
                if o == "m":
                    cur = tp(float(operands[0]), float(operands[1]))
                    sub_start = cur
                elif o == "l":
                    p = tp(float(operands[0]), float(operands[1]))
                    if cur is not None:
                        segs.append((cur, p))
                    cur = p
                elif o in ("c", "v", "y"):
                    ncurves += 1
                    v = [float(x) for x in operands]
                    if o == "c":
                        p1, p2, p3 = tp(v[0], v[1]), tp(v[2], v[3]), tp(v[4], v[5])
                    elif o == "v":
                        p1, p2, p3 = cur, tp(v[0], v[1]), tp(v[2], v[3])
                    else:
                        p1, p2, p3 = tp(v[0], v[1]), tp(v[2], v[3]), tp(v[2], v[3])
                    if cur is not None:
                        prev = cur
                        for q in _bezier(cur, p1, p2, p3):
                            segs.append((prev, q))
                            prev = q
                    cur = p3
                elif o == "re":
                    x, y, w, h = (float(t) for t in operands)
                    c = [tp(x, y), tp(x + w, y), tp(x + w, y + h), tp(x, y + h)]
                    segs += [(c[0], c[1]), (c[1], c[2]), (c[2], c[3]), (c[3], c[0])]
                    cur = sub_start = c[0]
                elif o == "h":
                    if cur is not None and sub_start is not None and cur != sub_start:
                        segs.append((cur, sub_start))
                    cur = sub_start
                continue

            if o in PAINT_OPS:
                if path_start is not None:
                    v, e = current_tags()
                    a, b, c, d, _, _ = gs["ctm"]
                    scale = math.sqrt(abs(a * d - b * c)) or 1.0
                    items.append(Item("path", path_start, i, v, e, paint=o, stroke=gs["stroke"],
                                      fill=gs["fill"], width=gs["w"] * scale, dashed=gs["dash"],
                                      segments=segs, curves=ncurves))
                path_start = None
                segs = []
                cur = None
                continue

            if o in ("W", "W*"):
                # clip: belongs to the following `n`; treat as structural, keep the path ops
                continue

            if o == "q":
                stack.append(dict(gs))
            elif o == "Q":
                if stack:
                    gs = stack.pop()
            elif o == "cm":
                gs["ctm"] = _mul(tuple(float(x) for x in operands), gs["ctm"])
            elif o in ("RG", "G", "K"):
                col = _color(operands)
                if col:
                    gs["stroke"] = col
            elif o in ("rg", "g", "k"):
                col = _color(operands)
                if col:
                    gs["fill"] = col
            elif o in ("SC", "SCN"):
                col = _color(operands)
                if col:
                    gs["stroke"] = col
            elif o in ("sc", "scn"):
                col = _color(operands)
                if col:
                    gs["fill"] = col
            elif o == "w":
                gs["w"] = float(operands[0])
            elif o == "d":
                gs["dash"] = len(operands[0]) > 0
            elif o in ("BDC", "BMC"):
                tag = str(operands[0])
                m = VIEW_RE.match(tag)
                if m:
                    mc.append(("view", f"{m.group(1)}-{m.group(2)}"))
                else:
                    m = ELEMENT_RE.match(tag)
                    mc.append(("element", m.group(1)) if m else ("other", tag))
            elif o == "EMC":
                if mc:
                    mc.pop()
            elif o == "Do":
                v, e = current_tags()
                items.append(Item("image", i, i, v, e))

    code = b"".join(code_parts)
    del code_parts
    source = str(pdf.filename) if os.path.isfile(str(pdf.filename)) else None
    return ParsedPage(code=code, starts=starts, names=names, items=items, mediabox=mb, has_annots="/Annots" in page.obj,
                      index=page_index, source=source)
