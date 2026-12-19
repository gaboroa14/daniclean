"""Decide what to keep on a page: choose the drawing views, then drop non-drawing elements."""
from __future__ import annotations

import math
from collections import defaultdict
from dataclasses import dataclass, field

from .annotations import find_dimensions
from .layers import element_parts, lookup
from .features import Element, PointGrid, attached_fixture, attached_part, compute, dominant_angles, saturation
from .parse import Item, ParsedPage

RULES = ("symbol", "site", "dashed", "slope", "faint", "outlier")
# exceptions that keep things: small pieces fastened to the drawing, and the drawing's dimensions
# (from its annotation layer, which otherwise goes). Turned off with --disable like rules.
GUARDS = ("fixture", "dimension")
MINOR_VIEW_SHARE = 0.10  # in auto mode, views with <10% of the page's largest view's linework are skipped


@dataclass
class Options:
    views: str = "auto"  # "auto" | "largest" | "all" | comma-separated view ids
    symbol_size: float = 12.0  # pt; elements smaller than this are symbols (drains, tags)
    fixture_size: float = 9.0  # pt; curved symbols at least this big that touch the drawing are kept
    attach_points: int = 1  # symbol-sized pieces with this many ends on kept linework are kept (0: off)
    disabled_rules: set[str] = field(default_factory=set)
    drop: set[str] = field(default_factory=set)  # "ELEMENT" or "VIEW:ELEMENT", forced out
    keep: set[str] = field(default_factory=set)  # "ELEMENT" or "VIEW:ELEMENT", forced in
    # layers: "VIEW:ELEMENT~PART" (part of one element) or "VIEW:*~PART" (that linework anywhere in
    # the view) -> "drop" | "keep". PART is a part or style key from planclean.layers.
    parts: dict[str, str] = field(default_factory=dict)


@dataclass
class View:
    id: str
    model_items: list[int]  # item indices in the model layer
    total_len: float
    bbox: tuple | None
    n_paths: int = 0
    n_elements: int = 0
    n_fills: int = 0
    orth_frac: float = 0.0
    skipped: str | None = None  # why the view isn't output: sheet | table | minor | unselected


@dataclass
class ViewResult:
    view: View
    elements: dict[str, Element]
    reasons: dict[str, str]  # element id -> rule that removed it
    keep_items: set[int]
    fixtures: set[str] = field(default_factory=set)  # symbol-sized elements kept as fixtures
    part_drops: set[int] = field(default_factory=set)  # items of kept elements removed by layers
    part_keeps: set[int] = field(default_factory=set)  # items of removed elements kept by layers
    dims: dict[str, list] = field(default_factory=dict)  # element key -> its text (DimText), dimensions only
    dim_items: set[int] = field(default_factory=set)  # every item of a dimension, its text included

    def bbox(self, page: ParsedPage):
        return _union(page.items[k].bbox() for k in self.keep_items)


@dataclass
class PagePlan:
    revit: bool
    views: list[View]  # every view on the page, largest first
    results: list[ViewResult]  # the views that are output
    clip_items: set[int]  # clipping paths, always kept so graphics state stays valid
    warnings: list[str] = field(default_factory=list)

    @property
    def keep_items(self) -> set[int]:
        out = set(self.clip_items)
        for r in self.results:
            out |= r.keep_items
        return out


def _union(boxes):
    bbs = [b for b in boxes if b]
    if not bbs:
        return None
    return (min(b[0] for b in bbs), min(b[1] for b in bbs),
            max(b[2] for b in bbs), max(b[3] for b in bbs))


def _seglen(s) -> float:
    return math.dist(s[0], s[1])


def _views(page: ParsedPage) -> list[View]:
    """Revit tags each viewport as ViewRegionN-1 (model linework) and -0 (annotations)."""
    model: dict[str, list[int]] = defaultdict(list)
    seen: set[str] = set()
    for k, it in enumerate(page.items):
        if it.view:
            vid, layer = it.view.rsplit("-", 1)
            seen.add(vid)
            if layer == "1":
                model[vid].append(k)
    views = []
    for vid in seen:
        idx = model.get(vid, [])
        paths = [page.items[k] for k in idx if page.items[k].kind == "path" and page.items[k].paint != "n"]
        segs = [s for i in paths for s in i.segments]
        total = sum(_seglen(s) for s in segs)
        orth = sum(_seglen(s) for s in segs
                   if abs(s[0][0] - s[1][0]) < 0.01 or abs(s[0][1] - s[1][1]) < 0.01)
        v = View(vid, idx, total, _union(i.bbox() for i in paths), n_paths=len(paths),
                 n_elements=len({i.element for i in paths}), n_fills=sum(i.fills for i in paths),
                 orth_frac=orth / total if total else 0.0)
        if not paths:
            v.skipped = "sheet"  # annotation-only: title block, sheet frame, drafting/legend text
        elif v.n_fills == 0 and v.orth_frac > 0.99 and v.n_paths <= 1.5 * v.n_elements:
            v.skipped = "table"  # schedules and note boxes: one element per ruled line
        views.append(v)
    views.sort(key=lambda v: -v.total_len)
    return views


def _select(views: list[View], mode: str) -> None:
    drawings = [v for v in views if not v.skipped]
    if mode == "all":
        return
    if mode == "largest":
        for v in drawings[1:]:
            v.skipped = "unselected"
        return
    if mode == "auto":
        if drawings:
            floor = MINOR_VIEW_SHARE * drawings[0].total_len
            for v in drawings:
                if v.total_len < floor:
                    v.skipped = "minor"
        return
    wanted = {x.strip() for x in mode.split(",") if x.strip()}
    unknown = wanted - {v.id for v in views}
    if unknown:
        raise ValueError(f"view(s) not on this page: {', '.join(sorted(unknown))}")
    for v in views:
        if v.id in wanted:
            v.skipped = None
        elif not v.skipped:
            v.skipped = "unselected"


def _rule(el: Element, opt: Options) -> str | None:
    on = lambda r: r not in opt.disabled_rules  # noqa: E731
    if on("symbol") and el.extent < opt.symbol_size:
        return "symbol"
    strokes = [it for it in el.items if it.kind == "path" and it.strokes]
    if on("site") and any(it.width >= 1.2 and saturation(it.stroke) >= 0.5 for it in strokes):
        return "site"
    # Dashed overhead/hidden lines: one sparse run of dashes along the grid. Two runs side by side
    # (ink >= 1.2 x span) are a stair handrail or similar; thin diagonal dashes are a door's swing
    # in elevation. Both stay.
    if on("dashed") and el.dash_frac >= 0.8 and el.total_len < 1.2 * el.extent and not (
            el.diag_frac >= 0.5 and el.max_width < 1.0):
        return "dashed"
    # slope arrows are solid; dashed diagonals are door openings in elevation (see above)
    if on("slope") and el.diag_frac >= 0.4 and el.extent >= 100 and not (el.dash_frac >= 0.8 and el.max_width < 1.0):
        return "slope"
    # light-gray *thick* lines are reference/site lines; thin light gray is Revit halftone
    # (fixtures, furniture, door swings) and stays. Pure white strokes are invisible anyway.
    # Only very light ones go: mid-light gray (~0.75) thick lines are often curbs and edges.
    if on("faint") and el.faint and all(saturation(it.stroke) < 0.15 for it in strokes) and (
            (el.max_width >= 1.0 and el.min_lum >= 0.8) or el.min_lum >= 0.99):
        return "faint"
    return None


def _fate(opt: Options, view: str, el: str, sheet: str) -> str | None:
    """'keep', 'drop' or None for an element. The most exact choice wins: one made in this drawing
    (VIEW:EL), then one carried to this sheet from another (sheetN:EL; Revit gives an element the
    same id on every sheet it appears on), then one for the whole document (EL)."""
    for k in (f"{view}:{el}", f"{sheet}:{el}", el):
        if k in opt.keep:
            return "keep"
        if k in opt.drop:
            return "drop"
    return None


def _clean_view(page: ParsedPage, view: View, opt: Options, tag: bool) -> ViewResult:
    view_id = view.id
    sheet = f"sheet{page.index + 1}"
    path_idx = [k for k in view.model_items if page.items[k].kind == "path" and page.items[k].paint != "n"]
    elements: dict[str, Element] = {}
    item_el: dict[int, str] = {}
    for k in path_idx:
        it = page.items[k]
        key = it.element if (tag and it.element) else f"p{k}"
        elements.setdefault(key, Element(key, view_id)).items.append(it)
        item_el[k] = key
    peaks = dominant_angles([el.items for el in elements.values()])
    for el in elements.values():
        compute(el, peaks)
    dims, dim_texts = _dimensions(page, view_id, elements) if tag else ({}, {})
    for el in dims.values():
        compute(el, peaks)

    reasons: dict[str, str] = {}
    for key, el in elements.items():
        fate = _fate(opt, view_id, key, sheet)
        if fate == "keep":
            continue
        if fate == "drop":
            reasons[key] = "manual"
        elif r := _rule(el, opt):
            reasons[key] = r
    for key in dims:  # rules are for linework; dimensions only go when asked
        fate = _fate(opt, view_id, key, sheet)
        if fate == "keep":
            continue
        if fate == "drop":
            reasons[key] = "manual"
        elif "dimension" in opt.disabled_rules:
            reasons[key] = "dimension"

    # Small objects fastened to the drawing are part of it, not symbols: sinks, toilets and door
    # swings (curved, touching at two points), and mullions, door hardware and planter lights
    # (any end on kept linework). Ceiling lights, drains and sprinklers float in the room and stay
    # removed. Repeated so that a piece fastened to another rescued piece is kept too.
    fixtures: set[str] = set()
    if "fixture" not in opt.disabled_rules and any(r == "symbol" for r in reasons.values()):
        grid = PointGrid([page.items[k] for k in path_idx if item_el[k] not in reasons])
        fine = PointGrid([page.items[k] for k in path_idx if item_el[k] not in reasons], step=0.25, cell=0.5)
        for _ in range(3):
            found = [key for key, r in reasons.items() if r == "symbol" and (
                attached_fixture(elements[key], grid, opt.fixture_size)
                or (opt.attach_points and attached_part(elements[key], fine, opt.attach_points)))]
            if not found:
                break
            for key in found:
                del reasons[key]
                fixtures.add(key)
            rescued = [it for key in found for it in elements[key].items]
            grid = PointGrid(rescued, cells=grid.cells)
            fine = PointGrid(rescued, step=0.25, cell=0.5, cells=fine.cells)

    keep = {k for k in path_idx if item_el[k] not in reasons}
    if "outlier" not in opt.disabled_rules:
        pinned = {k for k in keep if _fate(opt, view_id, item_el[k], sheet) == "keep"}
        keep -= _outliers(page, keep - pinned)
        for key, el in elements.items():
            if key not in reasons and all(page.item_index[id(it)] not in keep for it in el.items):
                reasons[key] = "outlier"
    dim_items = {page.item_index[id(it)] for el in dims.values() for it in el.items}
    for key, el in dims.items():
        dim_items.update(dim_texts[key])
        if key not in reasons:
            keep.update(page.item_index[id(it)] for it in el.items)
            keep.update(dim_texts[key])
    elements.update(dims)
    res = ViewResult(view, elements, reasons, keep, fixtures,
                     dims={key: page.dims[(f"{view_id}-0", dims[key].src)] for key in dims}, dim_items=dim_items)
    if opt.parts:
        _apply_parts(page, res, opt.parts)
    return res


def _dimensions(page: ParsedPage, view_id: str, model: dict[str, Element]) -> tuple[dict[str, Element], dict[str, list[int]]]:
    """The view's dimensions as elements (their lines), plus each one's text items."""
    if page.dims is None:
        page.dims = find_dimensions(page.source, page.index) if page.source else {}
    annot = f"{view_id}-0"
    if not any(v == annot for v, _ in page.dims):
        return {}, {}
    els: dict[str, Element] = {}
    texts: dict[str, list[int]] = {}
    for k, it in enumerate(page.items):
        if it.view != annot or (annot, it.element) not in page.dims:
            continue
        key = it.element if it.element not in model else f"d{it.element}"  # never shadow a model element
        if it.kind == "text":
            texts.setdefault(key, []).append(k)
        elif it.kind == "path" and it.paint != "n":
            el = els.get(key)
            if el is None:
                el = els[key] = Element(key, view_id, src=it.element)
            el.items.append(it)
    for key in [k for k in texts if k not in els]:  # text with no lines isn't a dimension
        del texts[key]
    for key in els:
        texts.setdefault(key, [])
    return els, texts


def _apply_parts(page: ParsedPage, res: ViewResult, parts: dict[str, str]) -> None:
    """Layer overrides: a part of an element beats the element's own fate, which beats a layer
    in its drawing (VIEW:*~PART), which beats a layer for the whole sheet (sheetN:*~PART, set when
    a cleanup is carried over from another sheet or a saved recipe)."""
    vid = res.view.id
    sheet = f"sheet{page.index + 1}:*"
    mine = [k for k in parts if k.startswith(vid + ":")]
    layer_wide = any(k.startswith(vid + ":*~") for k in mine) or any(k.startswith(sheet + "~") for k in parts)
    if not mine and not layer_wide:
        return
    touched = {k.split("~", 1)[0].split(":", 1)[1] for k in mine}
    for key, el in res.elements.items():
        if not layer_wide and key not in touched:
            continue
        pk = element_parts(page, vid, key, el.items)
        whole_gone = key in res.reasons
        for k, part in pk.items():
            own = lookup(parts, f"{vid}:{key}", part)
            if own is not None:
                kept = own == "keep"
            elif whole_gone:
                kept = False
            else:
                layer = lookup(parts, f"{vid}:*", part)
                kept = (layer if layer is not None else lookup(parts, sheet, part)) != "drop"
            if kept and k not in res.keep_items:
                if whole_gone:
                    res.part_keeps.add(k)
                    res.keep_items.add(k)
            elif not kept and k in res.keep_items:
                res.keep_items.discard(k)
                res.part_drops.add(k)


def classify(page: ParsedPage, opt: Options | None = None) -> PagePlan:
    opt = opt or Options()
    clip = {k for k, it in enumerate(page.items) if it.kind == "path" and it.paint == "n"}
    views = _views(page)
    if not views:
        # a page-specific pseudo view keeps ids like "page2:p17" unique across the document
        whole = View(f"page{page.index + 1}", list(range(len(page.items))), 0, None)
        res = _clean_view(page, whole, opt, tag=False)
        return PagePlan(False, [], [res], clip, [
            "No Revit view tags on this page: kept all linework; removed text, images, comments "
            "and rule-matched lines only."])

    _select(views, opt.views)
    results = []
    for v in views:
        if v.skipped:
            continue
        results.append(_clean_view(page, v, opt, tag=True))
    warnings = [] if results else ["No drawing views selected on this page."]
    return PagePlan(True, views, results, clip, warnings)


def _outliers(page: ParsedPage, keep: set[int], cell: float = 40.0, min_share: float = 0.10) -> set[int]:
    """Items not connected (within ~cell pt) to a substantial part of the drawing."""
    item_cells: dict[int, set] = {}
    cell_w: dict[tuple, float] = defaultdict(float)
    for k in keep:
        cs: set = set()
        for (ax, ay), (bx, by) in page.items[k].segments:
            L = math.hypot(bx - ax, by - ay)
            n = max(1, int(L / (cell / 2)))
            seg_cells = {(int((ax + j / n * (bx - ax)) // cell), int((ay + j / n * (by - ay)) // cell))
                         for j in range(n + 1)}
            for c in seg_cells:
                cell_w[c] += L / len(seg_cells)
            cs |= seg_cells
        if cs:
            item_cells[k] = cs
    comp: dict[tuple, int] = {}
    weights: list[float] = []
    for start in cell_w:
        if start in comp:
            continue
        cid = len(weights)
        weights.append(0.0)
        comp[start] = cid
        stack = [start]
        while stack:
            c = stack.pop()
            weights[cid] += cell_w[c]
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nb = (c[0] + dx, c[1] + dy)
                    if nb in cell_w and nb not in comp:
                        comp[nb] = cid
                        stack.append(nb)
    if not weights:
        return set()
    good = {i for i, w in enumerate(weights) if w >= min_share * max(weights)}
    return {k for k, cs in item_cells.items() if not any(comp[c] in good for c in cs)}
