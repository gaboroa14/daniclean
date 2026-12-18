"""planclean: turn architectural sheet PDFs into clean drawing-only PDFs for AutoCAD."""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections import Counter

import pikepdf

from .classify import GUARDS, RULES, Options, PagePlan
from .pipeline import classify_pages, options_meta, write_pdf


def _ids(s: str | None) -> set[str]:
    out = set()
    for x in (s or "").split(","):
        x = x.strip()
        if x:
            view, _, el = x.rpartition(":")
            el = el.removeprefix("Element")
            out.add(f"{view}:{el}" if view else el)
    return out


def _pages(spec: str | None, n: int) -> list[int]:
    if not spec:
        return list(range(n))
    out: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        a, _, b = part.partition("-")
        lo, hi = int(a), int(b) if b else int(a)
        if not (1 <= lo <= hi <= n):
            raise ValueError(f"page range {part!r} outside 1..{n}")
        out += [p - 1 for p in range(lo, hi + 1) if p - 1 not in out]
    return out


def _summary(pno: int, plan: PagePlan) -> str:
    if not plan.results:
        return f"page {pno}: nothing kept"
    parts = []
    for r in plan.results:
        c = Counter(why for key, why in r.reasons.items() if key not in r.dims)
        n = len(r.elements) - len(r.dims)
        kept = n - sum(c.values())
        dims_kept = sum(key not in r.reasons for key in r.dims)
        parts.append(f"view {r.view.id}: kept {kept}/{n}"
                     + (" (removed " + ", ".join(f"{n} {k}" for k, n in c.most_common()) + ")" if c else "")
                     + (f", {len(r.fixtures)} small attached piece(s) kept" if r.fixtures else "")
                     + (f", {dims_kept}/{len(r.dims)} dimension(s) kept" if r.dims else ""))
    skipped = Counter(v.skipped for v in plan.views if v.skipped)
    tail = ("; skipped " + ", ".join(f"{n} {k}" for k, n in skipped.items())) if skipped else ""
    return f"page {pno}: " + "; ".join(parts) + tail


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="daniclean", description=__doc__)
    ap.add_argument("input")
    ap.add_argument("output", nargs="?", help="output PDF (default: <input>-plan.pdf)")
    ap.add_argument("--pages", help="pages to process, e.g. 1,3-5 (default: all)")
    ap.add_argument("--views", default="auto",
                    help="auto (default: every real drawing), largest, all, or comma-separated view ids")
    ap.add_argument("--split", action="store_true", help="one output page per view instead of per sheet")
    ap.add_argument("--list-views", action="store_true", help="list the views on each page and exit")
    ap.add_argument("--drop", help="element ids to remove: ID or VIEW:ID, comma-separated")
    ap.add_argument("--keep", help="element ids to force-keep: ID or VIEW:ID, comma-separated")
    ap.add_argument("--disable", help=f"rules to turn off: {','.join(RULES + GUARDS)} "
                    "(fixture: stop keeping small pieces attached to the drawing; dimension: remove the dimensions)")
    ap.add_argument("--symbol-size", type=float, default=12.0,
                    help="elements smaller than this many points count as symbols (default 12)")
    ap.add_argument("--keep-colors", action="store_true", help="don't force linework to black")
    ap.add_argument("--margin", type=float, default=36.0, help="crop margin in points (default 36)")
    ap.add_argument("--report", help="write a JSON report of every decision")
    ap.add_argument("--audit", action="store_true",
                    help="afterwards, check the output against the input (see planclean-audit)")
    ap.add_argument("--preview", help="also render PNG previews: out.png -> out-p1.png, out-p2.png, ...")
    a = ap.parse_args(argv)

    t0 = time.time()
    src = pikepdf.open(a.input)
    try:
        pages = _pages(a.pages, len(src.pages))
    except ValueError as e:
        ap.error(str(e))
    opt = Options(views=a.views, symbol_size=a.symbol_size, disabled_rules=_ids(a.disable),
                  drop=_ids(a.drop), keep=_ids(a.keep))

    try:
        parsed = classify_pages(src, pages, opt)
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2

    if a.list_views:
        for pi, _, plan in parsed:
            print(f"page {pi + 1}" + ("" if plan.revit else "  (no Revit view tags)"))
            for v in plan.views:
                b = v.bbox and tuple(round(x) for x in v.bbox)
                state = f"skip: {v.skipped}" if v.skipped else "OUTPUT"
                print(f"  {v.id:>12}  {state:<16} linework={v.total_len:8.0f}pt  bbox={b}")
        return 0

    out_path = a.output or a.input.rsplit(".", 1)[0] + "-plan.pdf"
    for pi, page, plan in parsed:
        for w in plan.warnings:
            print(f"warning: page {pi + 1}: {w}", file=sys.stderr)
        print(_summary(pi + 1, plan))
    out_pages = write_pdf(src, parsed, out_path, options_meta(opt), split=a.split,
                          black=not a.keep_colors, margin=a.margin)
    if not out_pages:
        print("nothing to write", file=sys.stderr)
        return 1
    print(f"wrote {out_path}: {len(out_pages)} page(s) from {len(parsed)} sheet(s) in {time.time() - t0:.1f}s")

    if a.report:
        rep = {
            "input": a.input, "output": out_path, "output_pages": out_pages,
            "pages": [{
                "page": pi + 1, "revit": plan.revit, "warnings": plan.warnings,
                "views": [{"id": v.id, "skipped": v.skipped, "linework_pt": round(v.total_len),
                           "bbox": v.bbox} for v in plan.views],
                "elements": [{"view": r.view.id, "id": e.key, "removed": r.reasons.get(e.key),
                              "bbox": e.bbox, "extent": round(e.extent, 1), "length": round(e.total_len, 1),
                              "diag_frac": round(e.diag_frac, 3), "dash_frac": round(e.dash_frac, 3)}
                             for r in plan.results for e in r.elements.values()],
            } for pi, _, plan in parsed],
        }
        with open(a.report, "w") as f:
            json.dump(rep, f, indent=1)

    if a.preview:
        try:
            import pypdfium2 as pdfium
        except ImportError:
            print("warning: pip install pypdfium2 for --preview", file=sys.stderr)
        else:
            stem = a.preview.rsplit(".", 1)[0]
            pdoc = pdfium.PdfDocument(out_path)
            for i in range(len(pdoc)):
                pdoc[i].render(scale=1.0).to_pil().save(f"{stem}-p{i + 1}.png")

    if a.audit:
        from . import audit
        print()
        if audit.main([a.input, out_path]) == 2:
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
