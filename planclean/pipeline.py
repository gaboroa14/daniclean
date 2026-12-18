"""Shared steps between the CLI and the web app: classify pages, write the output PDF."""
from __future__ import annotations

import dataclasses
import json

import pikepdf

from .classify import Options, PagePlan, ViewResult, _views, classify
from .features import lum
from .parse import ParsedPage, parse_page
from .write import OutputDoc

Parsed = tuple[int, ParsedPage, PagePlan]  # (0-based page index, parsed page, plan)


def classify_pages(src: pikepdf.Pdf, pages: list[int], opt: Options,
                   page_views: dict[int, str] | None = None,
                   cache: dict[int, ParsedPage] | None = None) -> list[Parsed]:
    """Classify each page. page_views overrides opt.views per page (0-based index -> spec)."""
    out = []
    for pi in pages:
        page = cache.get(pi) if cache is not None else None
        if page is None:
            page = parse_page(src, pi)
            if cache is not None:
                cache[pi] = page
        o = opt
        if page_views and page_views.get(pi) not in (None, ""):
            o = dataclasses.replace(opt, views=page_views[pi])
        try:
            out.append((pi, page, classify(page, o)))
        except ValueError as e:
            raise ValueError(f"page {pi + 1}: {e}") from None
    return out


def page_is_empty(page: ParsedPage) -> str | None:
    """Why a page has nothing to clean (cover, notes, schedules, blank), or None if it has a drawing.

    Cheap: looks at the view outlines only, no cleaning. Matches what the automatic view choice
    would output.
    """
    views = _views(page)
    if views:
        drawings = [v for v in views if not v.skipped]
        if drawings:
            return None
        return "schedules or notes only" if any(v.skipped == "table" for v in views) else "title block or text only"
    visible = any(it.kind == "path" and it.paint != "n" and it.segments and (
        (it.strokes and lum(it.stroke) < 0.99) or (it.fills and lum(it.fill) < 0.99)) for it in page.items)
    return None if visible else "no linework"


def output_groups(plan: PagePlan, split: bool) -> list[list[ViewResult]]:
    return [[r] for r in plan.results] if split else ([plan.results] if plan.results else [])


def group_bbox(page: ParsedPage, group: list[ViewResult]):
    boxes = [b for b in (r.bbox(page) for r in group) if b]
    if not boxes:
        return None
    return (min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes))


def options_meta(opt: Options, page_views: dict[int, str] | None = None) -> dict:
    meta = {"views": opt.views, "symbol_size": opt.symbol_size, "disable": sorted(opt.disabled_rules),
            "drop": sorted(opt.drop), "keep": sorted(opt.keep)}
    if opt.parts:
        meta["parts"] = dict(sorted(opt.parts.items()))
    if page_views:
        meta["page_views"] = {str(pi + 1): v for pi, v in sorted(page_views.items())}
    return meta


def write_pdf(src: pikepdf.Pdf, parsed: list[Parsed], out, meta: dict, split: bool = False,
              black: bool = True, margin: float = 36.0) -> list[dict]:
    """Write the cleaned PDF to `out` (path or binary file). Returns one record per output page."""
    doc = OutputDoc()
    out_pages: list[dict] = []
    for pi, page, plan in parsed:
        for group in output_groups(plan, split):
            keep = set(plan.clip_items)
            for r in group:
                keep |= r.keep_items
            bbox = group_bbox(page, group)
            views = [r.view.id for r in group]
            doc.add_page(src, pi, page, keep, bbox, black=black, margin=margin, views=views)
            out_pages.append({"source_page": pi + 1, "views": views, "bbox": bbox})
    if out_pages:
        doc.save(out, json.dumps(meta))
    return out_pages
