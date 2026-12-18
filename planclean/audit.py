"""planclean-audit: compare a cleaned PDF with its source and flag removals that look wrong.

It doesn't trust the cleaner's bookkeeping. It re-parses both files, matches drawn items by
their Revit tags and exact geometry, and treats whatever is missing from the output as removed.
Each removed element is then scored on signals that suggest real building content.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field, replace

import pikepdf

from .classify import Options, PagePlan, classify
from .features import Element, PointGrid, arc_joints, compute, dominant_angles, lum
from .parse import Item, ParsedPage, parse_page
from .write import OutputDoc

FLAG, REVIEW = 3, 2  # score thresholds
DEFAULT_SYMBOL = Options().symbol_size


@dataclass
class Removed:
    page: int  # 1-based source page
    view: str
    element: str
    items: list[int]
    rule: str  # rule that explains the removal (re-run), "manual", or "unexplained"
    el: Element
    score: int = 0
    signals: list[str] = field(default_factory=list)
    number: int = 0  # label in the review PDF
    seq: int = 0  # order found in, within its page (ties in score keep this order)

    @property
    def ref(self) -> str:
        return f"{self.view}:{self.element}"

    @property
    def level(self) -> str:
        return "suspect" if self.score >= FLAG else "review" if self.score >= REVIEW else "ok"


@dataclass
class PageAudit:
    page: int
    views: list[str]
    plan: PagePlan
    parsed: ParsedPage
    status: dict[int, str]  # item index -> kept | removed | review | suspect
    removed: list[Removed]
    unexpected_in_output: int
    output_text_ops: int
    view_notes: list[str]


def _sig(pp: ParsedPage, it: Item) -> tuple:
    """Exact identity of a drawn item: its tags plus the raw path instructions.

    The writer copies kept instructions verbatim, so this matches without any floating-point
    rounding, and is independent of each page's crop box.
    """
    return (it.view, it.element, pp.op_range(it.start, it.end))


def _bbox_union(bbs):
    bbs = [b for b in bbs if b]
    return (min(b[0] for b in bbs), min(b[1] for b in bbs),
            max(b[2] for b in bbs), max(b[3] for b in bbs)) if bbs else None


def _bbox_area(b) -> float:
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1]) if b else 0.0


def _overlap(a, b) -> float:
    if not a or not b:
        return 0.0
    return _bbox_area((max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])))


def _bridges(items: list[Item], eb: tuple, grid: PointGrid) -> bool:
    """Both ends of a thin element meet kept linework but its middle runs free: it closes an
    opening (door threshold, window sill, frame). One lying on top of kept lines is a duplicate."""
    pts = [p for it in items for s in it.segments for p in s]
    if not pts:
        return False
    axis = 0 if eb[2] - eb[0] >= eb[3] - eb[1] else 1
    lo, hi = min(p[axis] for p in pts), max(p[axis] for p in pts)
    if not (any(grid.touches(p) for p in pts if p[axis] <= lo + 0.5)
            and any(grid.touches(p) for p in pts if p[axis] >= hi - 0.5)):
        return False
    mids = [(a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))
            for it in items for a, b in it.segments for t in (0.25, 0.5, 0.75)
            if math.dist(a, b) >= 0.25 * (hi - lo)]
    return bool(mids) and sum(grid.touches(p) for p in mids) < 0.75 * len(mids)


KEPT_ELSEWHERE = "the same Revit element, at a similar size, is kept in another view"
TWIN_MIN, TWIN_TOL = 6.0, 0.3  # twins: element at least this big, sizes within this fraction


def twin_candidate(r: Removed) -> bool:
    """Would a kept copy of this element elsewhere raise its score? (see _score)"""
    return r.rule != "manual" and r.el.extent >= TWIN_MIN and any(
        (it.strokes and lum(it.stroke) < 0.99) or (it.fills and lum(it.fill) < 0.99) for it in r.el.items)


def _score(r: Removed, view_extent: float, opt: Options, kept_masks: list[tuple],
           grid: PointGrid, kept_elsewhere: set[str]) -> None:
    el, sig = r.el, r.signals
    if r.rule == "manual":
        return  # the user asked for it
    visible = [it for it in el.items if (it.strokes and lum(it.stroke) < 0.99) or (it.fills and lum(it.fill) < 0.99)]
    if not visible:
        return  # only white strokes/fills: removing them can't change what the drawing looks like
    if r.rule == "unexplained":
        r.score += 3
        sig.append("removed, but no rule explains it (writer bug or different options)")
    if r.element in kept_elsewhere:
        r.score += 3
        sig.append(KEPT_ELSEWHERE)
    eb = el.bbox
    if eb and _bbox_area(eb) > 4 and any(
            _overlap(eb, m) >= 0.4 * max(_bbox_area(eb), _bbox_area(m)) for m in kept_masks):
        r.score += 3
        sig.append("a white masking fill was left behind where it was (visible hole)")
    if any(it.fills and lum(it.fill) < 0.95 and _bbox_area(it.bbox()) >= 25 for it in el.items):
        r.score += 2
        sig.append("has solid/poché fill (fixtures, columns, walls usually do)")
    if (el.extent >= 0.15 * view_extent and el.dash_frac < 0.3 and el.diag_frac < 0.2
            and r.rule not in ("site", "outlier")):
        r.score += 2
        sig.append(f"large solid orthogonal element ({el.extent:.0f} pt, {el.extent / view_extent:.0%} of view)")
    is_2d = bool(eb) and min(eb[2] - eb[0], eb[3] - eb[1]) >= 3  # an object, not a tick or line
    if r.rule in ("symbol", "faint") and is_2d and el.extent <= 0.25 * view_extent:
        ends = [p for it in el.items for s in it.segments for p in s]
        touching = sum(grid.touches(p) for p in ends)
        if ends and touching >= max(2, 0.2 * len(ends)):
            r.score += 1
            sig.append("touches kept linework (attached fixture/hardware?)")
        if touching >= 2 and el.extent >= 0.75 * DEFAULT_SYMBOL and arc_joints(el) >= 4:
            r.score += 2
            sig.append("curved object attached to kept linework (door swing, plumbing fixture?)")
    if r.rule in ("symbol", "faint") and eb and not is_2d and el.extent >= 0.75 * DEFAULT_SYMBOL \
            and _bridges(visible, eb, grid):
        r.score += 1
        sig.append("thin piece spanning a gap between kept lines (threshold, sill, frame?)")
    if r.rule == "symbol" and opt.symbol_size > DEFAULT_SYMBOL and el.extent >= DEFAULT_SYMBOL:
        r.score += 1
        sig.append(f"larger than the default symbol size ({DEFAULT_SYMBOL:g} pt); --symbol-size "
                   f"{opt.symbol_size:g} was used")
    borderline = {
        "symbol": el.extent >= 0.75 * opt.symbol_size,
        "slope": el.diag_frac < 0.5,
        "dashed": el.dash_frac < 0.9,
        "faint": el.max_width < 1.3 and el.min_lum < 0.99,
    }.get(r.rule, False)
    if borderline:
        r.score += 1
        sig.append(f"close to the '{r.rule}' rule's threshold")


def _options(out: pikepdf.Pdf) -> tuple[Options, list[str]]:
    raw = out.docinfo.get("/PlancleanOptions")
    if raw is None:
        return Options(), ["output has no planclean options stamp; assuming defaults"]
    o = json.loads(str(raw))
    return Options(views=o.get("views", "auto"), symbol_size=o.get("symbol_size", 12.0),
                   disabled_rules=set(o.get("disable", [])), drop=set(o.get("drop", [])),
                   keep=set(o.get("keep", [])), parts=dict(o.get("parts", {}))), []


def audit(input_path: str, output_path: str,
          classified: dict[int, tuple[ParsedPage, PagePlan]] | None = None) -> tuple[list[PageAudit], list[str]]:
    """`classified`: source pages already parsed and classified with the output's options (the
    web app has them at hand), to save parsing and classifying them again. What was removed is
    still found by comparing the output with the source, not taken from the classification."""
    src, out = pikepdf.open(input_path), pikepdf.open(output_path)
    opt, warnings = _options(out)

    # pair output pages with their source page
    by_source: dict[int, list[tuple[int, list[str]]]] = defaultdict(list)
    for oi, page in enumerate(out.pages):
        meta = page.obj.get("/PlancleanSource")
        if meta is None:
            warnings.append(f"output page {oi + 1} has no provenance stamp; pairing by page number")
            by_source[oi].append((oi, []))
        else:
            by_source[int(meta.Page) - 1].append((oi, [str(v) for v in meta.Views]))

    # first pass: diff every page, remember which elements survive anywhere
    staged = []
    kept_ids: dict[str, dict[str, list[Item]]] = defaultdict(lambda: defaultdict(list))  # el -> view -> items
    for pi in sorted(by_source):
        stamped = sorted({v for _, vs in by_source[pi] for v in vs})
        have = (classified or {}).get(pi)
        reused = bool(have and stamped and sorted(r.view.id for r in have[1].results) == stamped)
        if reused:
            pp, plan = have
        else:
            pp = parse_page(src, pi)
            # re-run with the views that were actually output, so every removal has its reason
            plan = classify(pp, replace(opt, views=",".join(stamped)) if stamped else opt)
        views = stamped or [r.view.id for r in plan.results]
        out_sigs: Counter = Counter()
        text_ops = 0
        for oi, _ in by_source[pi]:
            op = parse_page(out, oi)
            # a kept dimension's measurement is the only text that belongs in the output
            text_ops += sum(1 for it in op.items if it.kind == "text" and (it.view, it.element) not in (pp.dims or {}))
            out_sigs.update(_sig(op, it) for it in op.items
                            if it.kind == "path" and it.paint != "n")
        model = {f"{v}-1" for v in views}
        status: dict[int, str] = {}
        remaining = Counter(out_sigs)
        for k, it in enumerate(pp.items):
            if it.kind != "path" or it.paint == "n":
                continue
            s = _sig(pp, it)
            if remaining[s] > 0:
                remaining[s] -= 1
                if it.view in model:
                    status[k] = "kept"
                    if it.element:
                        kept_ids[it.element][f"{pi}/{it.view}"].append(it)
            elif it.view in model:
                status[k] = "removed"
        staged.append((pi, pp, plan, views, status, sum(remaining.values()), text_ops, reused))

    pages: list[PageAudit] = []
    number = 0
    for pi, pp, plan, views, status, unexpected, text_ops, reused in staged:
        reasons = {(r.view.id, e): why for r in plan.results for e, why in r.reasons.items()}
        rerun_keep = plan.keep_items
        part_drops = set().union(*(r.part_drops for r in plan.results)) if plan.results else set()
        groups: dict[tuple[str, str], list[int]] = defaultdict(list)
        for k, st in status.items():
            if st == "removed":
                it = pp.items[k]
                groups[(it.view.rsplit("-", 1)[0], it.element or f"p{k}")].append(k)

        removed: list[Removed] = []
        view_notes: list[str] = []
        for vid in views:
            v = next((x for x in plan.views if x.id == vid), None)
            v_items = [k for k, st in status.items() if pp.items[k].view == f"{vid}-1"]
            kept = [pp.items[k] for k in v_items if status[k] == "kept"]
            all_items = [pp.items[k] for k in v_items]
            by_el: dict[str, list[Item]] = defaultdict(list)
            for k in v_items:
                by_el[pp.items[k].element or f"p{k}"].append(pp.items[k])
            peaks = dominant_angles(list(by_el.values()))
            vb = v.bbox if v else None
            view_extent = max(vb[2] - vb[0], vb[3] - vb[1]) if vb else 1.0
            masks = [it.bbox() for it in kept if it.paint in ("f", "F", "f*") and lum(it.fill) >= 0.95]
            grid = PointGrid(kept)
            total = sum(math.dist(*s) for it in all_items for s in it.segments) or 1.0
            gone = 0.0
            for (gv, ge), idx in groups.items():
                if gv != vid:
                    continue
                el = compute(Element(ge, vid, [pp.items[k] for k in idx]), peaks)
                gone += el.total_len
                if part_drops and all(k in part_drops for k in idx):
                    rule = "manual"  # taken out with a layer: the user asked for it
                elif all(k in rerun_keep for k in idx):
                    rule = "unexplained"  # the rules would have kept every one of these items
                else:
                    rule = reasons.get((vid, ge), "outlier")  # partial removals come from `outlier`
                r = Removed(pi + 1, vid, ge, idx, rule, el, seq=len(removed))
                twins = []  # the same element kept in another view at a similar size
                for key, its in kept_ids.get(ge, {}).items():
                    if key == f"{pi}/{vid}-1":
                        continue
                    b = _bbox_union([x.bbox() for x in its])
                    ext = max(b[2] - b[0], b[3] - b[1]) if b else 0
                    if el.extent >= TWIN_MIN and abs(ext - el.extent) <= TWIN_TOL * el.extent:
                        twins.append(key)
                _score(r, view_extent, opt, masks, grid, {ge} if twins else set())
                removed.append(r)
            if gone / total > 0.4:
                view_notes.append(f"view {vid} lost {gone / total:.0%} of its linework")
        # (a re-run with the output's views marks the others "not selected", not "minor": same here)
        minor = [] if reused else [v.id for v in plan.views if v.skipped == "minor" and v.n_fills > 0 and v.n_elements >= 5]
        if minor:
            view_notes.append(f"{len(minor)} smaller drawing(s) on this sheet were not output: "
                              f"{', '.join(minor)} (add them with --views all or --views <ids>)")
        removed.sort(key=lambda r: -r.score)
        for r in removed:
            if r.level != "ok":
                number += 1
                r.number = number
                for k in r.items:
                    status[k] = r.level
        pages.append(PageAudit(pi + 1, views, plan, pp, status, removed, unexpected, text_ops, view_notes))
    return pages, warnings


def write_review_pdf(src_path: str, pages: list[PageAudit], path: str, margin: float = 36.0) -> None:
    """Vector overlay per source page: kept gray, removed red, review orange, suspect blue."""
    src = pikepdf.open(src_path)
    doc = OutputDoc()
    font = doc.pdf.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Font, Subtype=pikepdf.Name.Type1,
                                                    BaseFont=pikepdf.Name.Helvetica))
    style = {
        "kept": "q 0.65 0.65 0.65 RG",
        "removed": "q 0.9 0.15 0.15 RG 1 0.82 0.82 rg",
        "review": "q 1 0.55 0 RG 1 0.88 0.7 rg 0.9 w",
        "suspect": "q 0 0.35 1 RG 0.75 0.85 1 rg 1.2 w",
    }
    for pa in pages:
        pp = pa.parsed
        start_of = {pp.items[k].start: k for k in pa.status}
        skip: set[int] = set()
        for k, it in enumerate(pp.items):
            if k not in pa.status and not (it.kind == "path" and it.paint == "n"):
                skip.update(range(it.start, it.end + 1))
        chunks: list[bytes] = []
        i, n = 0, len(pp.names)
        while i < n:
            if i in start_of:
                k = start_of[i]
                it = pp.items[k]
                chunks.append(style[pa.status[k]].encode() + b"\n")
                chunks.append(pp.op_range(it.start, it.end))
                chunks.append(b"\nQ\n")
                i = it.end + 1
                continue
            if i not in skip and pp.names[i] not in ("BT", "ET", "Tj", "TJ", "Do"):
                chunks.append(pp.op(i) + b"\n")
            i += 1

        mb = pp.mediabox
        boxes = [v.bbox for v in pa.plan.views if v.id in pa.views and v.bbox]
        x0, y0 = min(b[0] for b in boxes), min(b[1] for b in boxes)
        x1, y1 = max(b[2] for b in boxes), max(b[3] for b in boxes)
        box = [mb[0] + x0 - margin, mb[3] - y1 - margin - 30, mb[0] + x1 + margin, mb[3] - y0 + margin]

        def T(x, y):  # top-left page coords -> user space
            return mb[0] + x, mb[3] - y

        labels = [b"q"]
        for r in pa.removed:
            if not r.number or not r.el.bbox:
                continue
            bx0, by0, bx1, by1 = r.el.bbox
            ux, uy = T(bx0 - 3, by1 + 3)
            w, h = (bx1 - bx0) + 6, (by1 - by0) + 6
            col = b"0 0.35 1" if r.level == "suspect" else b"1 0.55 0"
            labels.append(col + b" RG [3 2] 0 d 0.8 w %.2f %.2f %.2f %.2f re S [] 0 d" % (ux, uy, w, h))
            tx, ty = T(bx0, by0 - 4)
            labels.append(b"BT /PCHelv 9 Tf " + col + b" rg %.2f %.2f Td (%d) Tj ET" % (tx, ty, r.number))
        n_sus = sum(r.level == "suspect" for r in pa.removed)
        n_rev = sum(r.level == "review" for r in pa.removed)
        head = (f"Source page {pa.page}: {len(pa.removed)} elements removed, {n_sus} suspect (blue), "
                f"{n_rev} to review (orange). Gray = kept, red = removed as expected.")
        hx, hy = box[0] + 8, box[1] + 12
        labels.append(b"BT /PCHelv 11 Tf 0 0 0 rg %.2f %.2f Td (%s) Tj ET" % (hx, hy, head.encode("latin-1", "replace")))
        labels.append(b"Q")

        res = doc._copy(src.pages[pa.page - 1].resources)
        res = pikepdf.Dictionary({k: v for k, v in res.items() if k not in ("/Font", "/XObject")})
        res.Font = pikepdf.Dictionary(PCHelv=font)
        content = b"".join(chunks) + b"\n" + b"\n".join(labels)
        doc.pdf.pages.append(pikepdf.Page(pikepdf.Dictionary(
            Type=pikepdf.Name.Page, MediaBox=pikepdf.Array(box), CropBox=pikepdf.Array(box),
            Resources=res, Contents=doc.pdf.make_stream(content))))
    doc.save(path)


def report(pages: list[PageAudit], warnings: list[str], verbose: bool = False) -> str:
    lines = [f"warning: {w}" for w in warnings]
    suspects = []
    for pa in pages:
        c = Counter(r.level for r in pa.removed)
        lines.append(f"page {pa.page}: {len(pa.removed)} removed elements in {len(pa.views)} view(s): "
                     f"{c['suspect']} suspect, {c['review']} to review, {c['ok']} look intended")
        if pa.unexpected_in_output:
            lines.append(f"  ERROR: {pa.unexpected_in_output} drawn items in the output don't exist in the input")
        if pa.output_text_ops:
            lines.append(f"  ERROR: output still has {pa.output_text_ops} text blocks")
        for note in pa.view_notes:
            lines.append(f"  note: {note}")
        for r in pa.removed:
            if r.level == "ok" and not verbose:
                continue
            b = r.el.bbox and "(%d,%d)-(%d,%d)" % tuple(round(x) for x in r.el.bbox)
            lines.append(f"  #{r.number or '-'} {r.level:<7} {r.ref:<22} rule={r.rule:<11} score={r.score} at {b}")
            for s in r.signals:
                lines.append(f"       - {s}")
            if r.level == "suspect":
                suspects.append(r.ref)
    if suspects:
        lines.append("")
        lines.append("to restore every suspect, re-run planclean with:")
        lines.append("  --keep " + ",".join(suspects))
    return "\n".join(lines)


def to_json(pages: list[PageAudit], warnings: list[str]) -> dict:
    return {"warnings": warnings, "pages": [{
        "page": pa.page, "views": pa.views, "unexpected_in_output": pa.unexpected_in_output,
        "output_text_ops": pa.output_text_ops, "notes": pa.view_notes,
        "removed": [{"ref": r.ref, "number": r.number, "level": r.level, "score": r.score,
                     "rule": r.rule, "signals": r.signals, "bbox": r.el.bbox,
                     "extent": round(r.el.extent, 1), "length": round(r.el.total_len, 1)}
                    for r in pa.removed],
    } for pa in pages]}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="daniclean-audit", description=__doc__.splitlines()[0])
    ap.add_argument("input", help="the original sheet PDF")
    ap.add_argument("output", help="the PDF planclean produced from it")
    ap.add_argument("--review", help="write the visual review PDF here (default: <output>-audit.pdf)")
    ap.add_argument("--json", help="write findings as JSON")
    ap.add_argument("--all", action="store_true", help="also list removals that look intended")
    ap.add_argument("--strict", action="store_true", help="exit 1 if anything is suspect (for CI)")
    a = ap.parse_args(argv)

    pages, warnings = audit(a.input, a.output)
    print(report(pages, warnings, verbose=a.all))
    review = a.review or a.output.rsplit(".", 1)[0] + "-audit.pdf"
    write_review_pdf(a.input, pages, review)
    print(f"\nreview PDF: {review}")
    if a.json:
        with open(a.json, "w") as f:
            json.dump(to_json(pages, warnings), f, indent=1)
    broken = any(pa.unexpected_in_output or pa.output_text_ops for pa in pages)
    suspect = any(r.level == "suspect" for pa in pages for r in pa.removed)
    return 2 if broken else 1 if (a.strict and suspect) else 0


if __name__ == "__main__":
    sys.exit(main())
