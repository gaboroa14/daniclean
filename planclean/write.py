"""Assemble the cleaned output document."""
from __future__ import annotations

import pikepdf

from .features import lum
from .parse import ParsedPage, _color

# only these resource kinds can still be referenced once text and images are gone
_RESOURCE_KEYS = ("/ExtGState", "/ColorSpace", "/Pattern", "/Shading", "/Properties")


def content_stream(page: ParsedPage, keep: set[int], black: bool = True) -> bytes:
    drop = bytearray(len(page.names))  # 1 = instruction belongs to a removed item
    for k, it in enumerate(page.items):
        if k not in keep:
            drop[it.start:it.end + 1] = b"\x01" * (it.end - it.start + 1)
    out = []
    for i, o in enumerate(page.names):
        if drop[i] or o in _STRAY:  # stray text/image ops
            continue
        line = page.op(i)
        # Lines go grayscale, and anything darker than mid-gray goes black. Light grays
        # (Revit halftone, dense surface patterns) stay light so they don't turn into blobs.
        # Fills keep their color (gray wall poché, white masking regions).
        if black and o in _STROKE_COLOR and (col := _color(line.split()[:-1])) is not None:
            g = lum(col)
            g = "0" if g < 0.5 else f"{round(g, 3):g}"
            line = f"{g} {g} {g} RG".encode()
        out.append(line)
    return b"\n".join(out)


_STRAY = frozenset(("BT", "ET", "Tj", "TJ", "Do", "BI", "ID", "EI"))
_STROKE_COLOR = frozenset(("RG", "G", "K", "SC", "SCN"))


class OutputDoc:
    def __init__(self):
        self.pdf = pikepdf.new()
        self._res_cache: dict[int, pikepdf.Dictionary] = {}

    def _resources(self, src: pikepdf.Pdf, page_index: int) -> pikepdf.Dictionary:
        if page_index not in self._res_cache:
            src_res = src.pages[page_index].resources
            res = pikepdf.Dictionary()
            for key in _RESOURCE_KEYS:
                if key in src_res:
                    res[key] = self._copy(src_res[key])
            self._res_cache[page_index] = res
        return self._res_cache[page_index]

    def _copy(self, obj):
        """Deep-copy a (possibly direct) object from another PDF into the output."""
        if isinstance(obj, pikepdf.Object) and obj.is_indirect:
            return self.pdf.copy_foreign(obj)
        if isinstance(obj, pikepdf.Dictionary):
            return pikepdf.Dictionary({k: self._copy(v) for k, v in obj.items()})
        if isinstance(obj, pikepdf.Array):
            return pikepdf.Array([self._copy(v) for v in obj])
        return obj

    def add_page(self, src: pikepdf.Pdf, page_index: int, page: ParsedPage, keep: set[int],
                 bbox, black: bool = True, margin: float = 36.0, views: list[str] | None = None) -> None:
        mb = page.mediabox
        if bbox is None:  # nothing kept: emit the page frame so page numbering still lines up
            box = list(mb)
        else:
            x0, y0, x1, y1 = bbox
            box = [mb[0] + x0 - margin, mb[3] - y1 - margin, mb[0] + x1 + margin, mb[3] - y0 + margin]
        d = pikepdf.Dictionary(
            Type=pikepdf.Name.Page,
            MediaBox=pikepdf.Array(box), CropBox=pikepdf.Array(box),
            Resources=self._resources(src, page_index),
            Contents=self.pdf.make_stream(content_stream(page, keep, black)),
        )
        # provenance for `planclean-audit`: which source page and views this page came from
        d["/PlancleanSource"] = pikepdf.Dictionary(
            Page=page_index + 1, Views=pikepdf.Array([pikepdf.String(v) for v in (views or [])]))
        rot = src.pages[page_index].obj.get("/Rotate")
        if rot:
            d.Rotate = rot
        self.pdf.pages.append(pikepdf.Page(d))

    def save(self, path: str, options_json: str | None = None) -> None:
        if options_json:
            self.pdf.docinfo["/PlancleanOptions"] = options_json
        self.pdf.docinfo["/Producer"] = "planclean"
        self.pdf.save(path, compress_streams=True,
                      object_stream_mode=pikepdf.ObjectStreamMode.generate)
