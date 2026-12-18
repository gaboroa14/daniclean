"""Geometric features of drawing elements, used by the classification rules."""
from __future__ import annotations

import colorsys
import math
from collections import defaultdict
from dataclasses import dataclass, field

from .parse import Item


@dataclass
class Element:
    key: str  # element id, or a synthetic id for untagged paths
    view: str | None
    items: list[Item] = field(default_factory=list)
    # computed
    bbox: tuple[float, float, float, float] | None = None
    total_len: float = 0.0
    diag_frac: float = 0.0
    dash_frac: float = 0.0
    n_pieces: int = 0
    faint: bool = False
    min_lum: float = 0.0
    max_width: float = 0.0
    colors: set = field(default_factory=set)

    @property
    def extent(self) -> float:
        if not self.bbox:
            return 0.0
        return max(self.bbox[2] - self.bbox[0], self.bbox[3] - self.bbox[1])


class PointGrid:
    """Points sampled along kept linework, for 'does this touch the drawing?' queries."""

    def __init__(self, items: list[Item], step: float = 2.0, cell: float = 1.0):
        self.cell = cell
        self.cells: set[tuple[int, int]] = set()
        for it in items:
            for (ax, ay), (bx, by) in it.segments:
                n = max(1, int(math.hypot(bx - ax, by - ay) / step))
                for j in range(n + 1):
                    t = j / n
                    self.cells.add((int((ax + t * (bx - ax)) // cell), int((ay + t * (by - ay)) // cell)))

    def touches(self, p, r: int = 1) -> bool:
        cx, cy = int(p[0] // self.cell), int(p[1] // self.cell)
        return any((cx + dx, cy + dy) in self.cells for dx in range(-r, r + 1) for dy in range(-r, r + 1))


def arc_joints(el: Element) -> int:
    """Joints where a polyline bends gently: Revit tessellates arcs, so this is how curves show up."""
    n = 0
    for it in el.items:
        segs = it.segments
        for (a0, a1), (b0, b1) in zip(segs, segs[1:]):
            if abs(a1[0] - b0[0]) > 0.05 or abs(a1[1] - b0[1]) > 0.05:
                continue
            la, lb = math.dist(a0, a1), math.dist(b0, b1)
            if la < 0.05 or lb < 0.05 or max(la, lb) > 0.35 * max(el.extent, 1e-6):
                continue
            t = abs(math.degrees(math.atan2(a1[1] - a0[1], a1[0] - a0[0])
                                 - math.atan2(b1[1] - b0[1], b1[0] - b0[0]))) % 360
            t = min(t, 360 - t)
            if 2 <= t <= 40:
                n += 1
    return n


def attached_fixture(el: Element, grid: PointGrid, min_size: float) -> bool:
    """A curved object fastened to the drawing: door swings, sinks, toilets, rather than a symbol."""
    eb = el.bbox
    if not eb or el.extent < min_size or min(eb[2] - eb[0], eb[3] - eb[1]) < 3:
        return False
    ends = [p for it in el.items for s in it.segments for p in s]
    return sum(grid.touches(p) for p in ends) >= 2 and arc_joints(el) >= 4


def lum(c) -> float:
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def saturation(c) -> float:
    return colorsys.rgb_to_hsv(*c)[1]


def angle(seg) -> float:
    (ax, ay), (bx, by) = seg
    return math.degrees(math.atan2(by - ay, bx - ax)) % 180.0


def seglen(seg) -> float:
    return math.dist(seg[0], seg[1])


def dominant_angles(groups: list[list[Item]], min_elements: int = 2, min_frac: float = 0.05) -> list[float]:
    """The building's grid directions: angles that many *different* elements share.

    Counting elements (not ink length) keeps one big element - e.g. a roof's slope
    lines - from defining a "grid direction" on its own.
    """
    votes: dict[int, int] = defaultdict(int)
    n = 0
    for items in groups:
        angs = {round(angle(s)) % 180 for it in items for s in it.segments if seglen(s) > 20}
        if angs:
            n += 1
        for a in angs:
            votes[a] += 1
    need = max(min_elements, min_frac * n)
    peaks: list[float] = []
    for a, v in sorted(votes.items(), key=lambda kv: -kv[1]):
        if v < need:
            break
        if all(_adiff(a, p) > 3 for p in peaks):
            peaks.append(float(a))
    if not peaks:
        peaks = [0.0]
    for p in list(peaks):  # always include the perpendicular of every peak
        q = (p + 90) % 180
        if all(_adiff(q, x) > 3 for x in peaks):
            peaks.append(q)
    return peaks


def _adiff(a, b) -> float:
    d = abs(a - b) % 180
    return min(d, 180 - d)


def _pieces(segs, tol=0.35):
    """Group segments into connected pieces (shared endpoints within tol)."""
    parent = list(range(len(segs)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    # Every segment touching a cell is joined to that cell's representative, so one
    # representative per cell is enough: linear time even for dense stipple hatches.
    rep: dict[tuple[int, int], int] = {}
    for i, s in enumerate(segs):
        for p in s:
            key = (round(p[0] / tol), round(p[1] / tol))
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    j = rep.get((key[0] + dx, key[1] + dy))
                    if j is not None:
                        ri, rj = find(i), find(j)
                        if ri != rj:
                            parent[ri] = rj
            rep.setdefault(key, i)
    groups: dict[int, list[int]] = defaultdict(list)
    for i in range(len(segs)):
        groups[find(i)].append(i)
    return list(groups.values())


def compute(el: Element, peaks: list[float]) -> Element:
    segs = [s for it in el.items if it.kind == "path" for s in it.segments if seglen(s) > 0.05]
    if not segs:
        return el
    xs = [p[0] for s in segs for p in s]
    ys = [p[1] for s in segs for p in s]
    el.bbox = (min(xs), min(ys), max(xs), max(ys))
    lens = [seglen(s) for s in segs]
    el.total_len = sum(lens)

    diag = sum(L for s, L in zip(segs, lens) if L > 8 and min(_adiff(angle(s), p) for p in peaks) > 3)
    el.diag_frac = diag / el.total_len if el.total_len else 0.0

    # dashes: many small disconnected pieces spread over a much larger extent
    pieces = _pieces(segs)
    el.n_pieces = len(pieces)
    small_len = 0.0
    for g in pieces:
        gx = [p[0] for i in g for p in segs[i]]
        gy = [p[1] for i in g for p in segs[i]]
        ext = max(max(gx) - min(gx), max(gy) - min(gy))
        if ext < 30:
            small_len += sum(lens[i] for i in g)
    el.dash_frac = small_len / el.total_len if (len(pieces) >= 4 and el.extent > 60) else 0.0

    strokes = [it for it in el.items if it.kind == "path" and it.strokes]
    fills = [it for it in el.items if it.kind == "path" and it.fills]
    el.colors = {tuple(round(v, 3) for v in it.stroke) for it in strokes}
    el.min_lum = min((lum(it.stroke) for it in strokes), default=0.0)
    el.faint = bool(strokes) and not fills and el.min_lum >= 0.6
    el.max_width = max((it.width for it in strokes), default=0.0)
    return el
