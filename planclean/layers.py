"""Layers: split linework by how it is drawn, so a pattern can go while its texture stays.

Revit draws a floor's hatch, its surface pattern and its edges inside one element, all in the
same tag. Two things still tell them apart:

* the style each piece is painted with: stroke or fill colour, line weight, dashes;
* its shape: a piece that lies on a long straight run with others is a *line* (a pattern grid,
  brick courses, an edge, even when Revit breaks it into short bits), while a small piece on its
  own is a *mark* (concrete speckle, sand dots, the triangles of a stone hatch).

A part key combines the two, e.g. ``s|000000|0.28|-|line``. The same key means the same kind of
linework anywhere on the page, which is what the page-wide layer list groups by.
"""
from __future__ import annotations

import math
from collections import defaultdict

from .parse import Item

SHAPE_SIZE = 12.0  # pt; a multi-segment piece smaller than this is a mark (triangle, circle, squiggle)
RUN_LENGTH = 24.0  # pt; total length of collinear pieces that makes them a line
ANGLE_STEP = 1.0  # degrees, for grouping collinear pieces
OFFSET_STEP = 0.25  # pt, for grouping collinear pieces (neighbouring buckets merge too)
CHAIN_GAP = 1.5  # pt; collinear pieces closer than this are one line


def _hex(c) -> str:
    return "%02x%02x%02x" % tuple(max(0, min(255, round(v * 255))) for v in c)


def style_key(it: Item) -> str:
    if it.strokes:
        return f"s|{_hex(it.stroke)}|{it.width:.2f}|{'d' if it.dashed else '-'}"
    return f"f|{_hex(it.fill)}"


def _size(it: Item) -> float:
    b = it.bbox()
    return max(b[2] - b[0], b[3] - b[1]) if b else 0.0


def _line_of(seg):
    """(angle bucket, offset bucket, start, end along the line) for a segment; None for a dot."""
    (x1, y1), (x2, y2) = seg
    dx, dy = x2 - x1, y2 - y1
    if math.hypot(dx, dy) < 0.2:
        return None
    a = round(math.degrees(math.atan2(dy, dx) % math.pi) / ANGLE_STEP) % round(180 / ANGLE_STEP)
    th = math.radians(a * ANGLE_STEP)
    c, s = math.cos(th), math.sin(th)
    off = x1 * s - y1 * c
    t1, t2 = x1 * c + y1 * s, x2 * c + y2 * s
    return a, round(off / OFFSET_STEP), min(t1, t2), max(t1, t2)


def shape_classes(items: dict[int, Item]) -> dict[int, str]:
    """'line' or 'mark' for each stroked item.

    Collinear pieces of the same style are chained when the gaps between them are small; a piece
    on a chain at least RUN_LENGTH long is a line. Hatch patterns repeat, so marks in different
    tiles can be collinear too, but the gaps between tiles keep them from chaining.
    """
    out: dict[int, str] = {}
    lines: dict[tuple, list[tuple[float, float, int]]] = defaultdict(list)
    pieces: dict[int, list[tuple]] = {}
    for k, it in items.items():
        if not it.strokes:
            continue
        keys = []
        for seg in it.segments:
            ln = _line_of(seg)
            if ln is None:
                continue
            key = (style_key(it), ln[0], ln[1])
            lines[key].append((ln[2], ln[3], k))
            keys.append(key)
        pieces[k] = keys
        if not keys:
            out[k] = "mark"  # a dot
        elif len(keys) > 2:  # a shape: small ones (triangles, circles, squiggles) are marks
            out[k] = "mark" if _size(it) < SHAPE_SIZE else "line"
    # chain length per piece, merging neighbouring offset buckets (rounding can split a line)
    chain: dict[int, float] = defaultdict(float)
    merged: dict[tuple, list[tuple[float, float, int]]] = defaultdict(list)
    for (st, a, o), iv in lines.items():
        merged[(st, a, o)].extend(iv)
        for d in (-1, 1):
            if (st, a, o + d) in lines:
                merged[(st, a, o)].extend(lines[(st, a, o + d)])
    for iv in merged.values():
        iv.sort()
        run, lo, end = [], 0.0, -math.inf
        for t1, t2, k in iv + [(math.inf, math.inf, -1)]:
            if t1 - end > CHAIN_GAP:
                if run:
                    total = end - lo
                    for m in run:
                        chain[m] = max(chain[m], total)
                run, lo, end = [], t1, t2
            else:
                end = max(end, t2)
            if k >= 0:
                run.append(k)
    for k in pieces:
        if k not in out:
            out[k] = "line" if chain.get(k, 0.0) >= RUN_LENGTH else "mark"
    return out


def part_keys(items: dict[int, Item]) -> dict[int, str]:
    """Part key for each item of one element (or any group judged together)."""
    shapes = shape_classes(items)
    out = {}
    for k, it in items.items():
        if it.strokes:
            out[k] = f"{style_key(it)}|{shapes.get(k, 'line')}"
        else:
            out[k] = style_key(it)
    return out


def element_parts(page, view_id: str, key: str, items: list[Item]) -> dict[int, str]:
    """Part keys of one element's items, by page item index (cached on the parsed page)."""
    ck = (view_id, key)
    got = page.parts.get(ck)
    if got is None:
        got = part_keys({page.item_index[id(it)]: it for it in items})
        page.parts[ck] = got
    return got


def style_of(part: str) -> str:
    """The style half of a part key ('s|000000|0.28|-|mark' -> 's|000000|0.28|-')."""
    return part.rsplit("|", 1)[0] if part.endswith(("|line", "|mark")) else part


def lookup(overrides: dict[str, str], prefix: str, part: str) -> str | None:
    """Override for `part` under `prefix` ('VIEW:ELEMENT' or 'VIEW:*'); exact part beats style."""
    v = overrides.get(f"{prefix}~{part}")
    return v if v is not None else overrides.get(f"{prefix}~{style_of(part)}")
