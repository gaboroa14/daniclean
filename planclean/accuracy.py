"""daniclean-accuracy: score daniclean against a plan someone cleaned by hand.

Give it the source sheet PDF, the page, and the hand-cleaned drawing as DXF or DWG (DWG needs
LibreDWG's `dwg2dxf`). It lines the two up on its own (scale and shift, the PDF's y axis
flipped), then checks every element daniclean saw on that page:

  missing  removed by daniclean, but drawn in the hand-cleaned plan (at least half of its ink)
  extra    kept by daniclean, but not in the hand-cleaned plan (less than a fifth of its ink)

and how much of the hand-cleaned plan's linework daniclean's output covers, counting only
linework the source page has (hand-drawn additions such as floor patterns can't be produced by
any cleanup, so they don't count against it).

A DWG often holds several plans, each in a frame (a rectangle on its own layer): pass
--frame-layer, and --frame to pick one (1 = top-most), or leave --frame out to use whichever
fits. Several comparisons can be kept in a JSON file and run together with --cases, with limits
that make the command fail when daniclean gets worse:

  {"cases": [{"name": "A-115 pool deck", "pdf": "A-115.pdf", "page": 1,
              "reference": "Drawing1.dwg", "frame_layer": "Cuadro", "frame": 2,
              "skip_layers": ["Notas", "*_Text"], "max_missing": 5, "min_coverage": 0.99}]}

Paths are relative to the JSON file. --save-transforms stores each case's alignment there, so
later runs skip the search and compare against the exact same placement.

Needs numpy, scipy and ezdxf (pip install 'daniclean[accuracy]'); pillow for --overlay.
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import pikepdf

from .classify import RULES, Options, classify
from .features import lum
from .parse import parse_page

MISSING_COV, EXTRA_COV = 0.5, 0.2  # share of an element's ink found in the reference
SKIP_TYPES = {"TEXT", "MTEXT", "ATTRIB", "ATTDEF", "DIMENSION", "ARC_DIMENSION", "LEADER", "MULTILEADER",
              "MLEADER", "IMAGE", "WIPEOUT", "VIEWPORT", "POINT", "OLE2FRAME", "TOLERANCE"}


def _need():
    try:
        import numpy  # noqa: F401
        import scipy  # noqa: F401
        import ezdxf  # noqa: F401
    except ImportError as e:
        raise SystemExit(f"daniclean-accuracy needs numpy, scipy and ezdxf ({e.name} is missing): "
                         "pip install 'daniclean[accuracy]'") from None


# --- the hand-cleaned drawing ------------------------------------------------------------------

@dataclass
class Reference:
    path: str
    lines: list  # polylines (n x 2 arrays, drawing units)
    frames: list[tuple[float, float, float, float]] = field(default_factory=list)  # top-most first

    def region(self, frame: int | None):
        """Polylines inside frame `frame` (1-based), or all of them."""
        if not frame:
            return self.lines
        if not 1 <= frame <= len(self.frames):
            raise SystemExit(f"{self.path}: no frame {frame} (found {len(self.frames)})")
        x0, y0, x1, y1 = self.frames[frame - 1]
        out = []
        for p in self.lines:
            cx, cy = p.mean(axis=0)
            if x0 <= cx <= x1 and y0 <= cy <= y1:
                out.append(p)
        return out


_dxf_cache: dict[tuple, str] = {}
_ref_cache: dict[tuple, Reference] = {}


def _as_dxf(path: str) -> str:
    if not path.lower().endswith(".dwg"):
        return path
    key = (os.path.abspath(path), os.path.getmtime(path))
    if key not in _dxf_cache:
        tool = shutil.which("dwg2dxf")
        if not tool:
            raise SystemExit(f"{path}: reading DWG needs LibreDWG's dwg2dxf (brew install libredwg), "
                             "or save the drawing as DXF")
        out = os.path.join(tempfile.mkdtemp(prefix="daniclean-dwg-"), Path(path).stem + ".dxf")
        r = subprocess.run([tool, "-y", "-o", out, path], capture_output=True, text=True)
        if not os.path.exists(out):
            raise SystemExit(f"{path}: dwg2dxf failed: {(r.stderr or r.stdout).strip()[-400:]}")
        _dxf_cache[key] = out
    return _dxf_cache[key]


def load_reference(path: str, skip_layers=(), frame_layer: str | None = None) -> Reference:
    """Every drawn line of the DXF/DWG model space (blocks exploded, text and dimensions left
    out), as polylines. Entities on `frame_layer` are frames, not linework."""
    import numpy as np
    import ezdxf
    from ezdxf import path as dxfpath, recover

    key = (os.path.abspath(path), os.path.getmtime(path), tuple(skip_layers), frame_layer)
    if key in _ref_cache:
        return _ref_cache[key]
    src = _as_dxf(path)
    try:
        doc = ezdxf.readfile(src)
    except ezdxf.DXFStructureError:
        doc, _ = recover.readfile(src)

    def skipped(layer: str) -> bool:
        return any(fnmatch.fnmatchcase(layer.lower(), pat.lower()) for pat in skip_layers)

    def entities(container, depth=0):
        for e in container:
            if e.dxftype() == "INSERT":
                if depth < 12:
                    try:
                        yield from entities(e.virtual_entities(), depth + 1)
                    except Exception:  # a broken block shouldn't stop the rest
                        continue
            else:
                yield e

    paths, frames = [], []
    for e in entities(doc.modelspace()):
        t = e.dxftype()
        layer = e.dxf.get("layer", "0")
        if t in SKIP_TYPES:
            continue
        try:
            ps = list(dxfpath.from_hatch(e)) if t == "HATCH" else [dxfpath.make_path(e)]
        except Exception:
            continue
        if frame_layer and layer.lower() == frame_layer.lower():
            for p in ps:
                v = np.array([(q.x, q.y) for q in p.control_vertices()])
                if len(v) >= 2:
                    frames.append((*v.min(axis=0), *v.max(axis=0)))
            continue
        if skipped(layer):
            continue
        paths.extend(p for p in ps if len(p) or p.has_curves)
    if not paths:
        raise SystemExit(f"{path}: no linework found")
    pts = np.array([(q.x, q.y) for p in paths for q in p.control_vertices()])
    span = float((pts.max(axis=0) - pts.min(axis=0)).max()) or 1.0
    lines = []
    for p in paths:
        try:
            v = np.array([(q.x, q.y) for q in p.flattening(span / 20000)])
        except Exception:
            continue
        if len(v) >= 2:
            lines.append(v)
    frames.sort(key=lambda f: (-round(f[3], 3), f[0]))
    ref = Reference(path, lines, frames)
    _ref_cache[key] = ref
    return ref


def sample_polylines(lines, step: float):
    """Points along polylines, about `step` apart."""
    import numpy as np
    if not lines:
        return np.zeros((0, 2))
    a = np.concatenate([p[:-1] for p in lines])
    b = np.concatenate([p[1:] for p in lines])
    return sample_segments(a, b, step)


def sample_segments(a, b, step: float, counts: bool = False):
    """Points along segments a[i]-b[i], ends included, about `step` apart. With `counts`, also
    how many points each segment got."""
    import numpy as np
    if not len(a):
        return (np.zeros((0, 2)), np.zeros(0, int)) if counts else np.zeros((0, 2))
    n = np.maximum(1, np.ceil(np.hypot(*(b - a).T) / step).astype(int))
    idx = np.repeat(np.arange(len(a)), n + 1)
    t = (np.arange(idx.size) - np.repeat(np.cumsum(n + 1) - (n + 1), n + 1)) / np.repeat(n, n + 1)
    pts = a[idx] + (b[idx] - a[idx]) * t[:, None]
    return (pts, n + 1) if counts else pts


# --- daniclean's side ---------------------------------------------------------------------------

@dataclass
class Ink:
    view: str
    key: str
    rule: str | None  # rule that removed it, None if kept
    fixture: bool
    pts: object  # points (page units, y down)
    kept: object  # per point: belongs to a kept item
    cov: float = 0.0  # share of its points found in the reference
    d: object = None


def _visible(it) -> bool:
    return it.kind == "path" and it.paint != "n" and (
        (it.strokes and lum(it.stroke) < 0.99) or (it.fills and lum(it.fill) < 0.95))


def source_ink(pdf_path: str, page: int, opt: Options) -> tuple[list[Ink], object]:
    import numpy as np
    pp = parse_page(pikepdf.open(pdf_path), page - 1)
    plan = classify(pp, opt)
    out = []
    for r in plan.results:
        for key, el in r.elements.items():
            if key in r.dims:  # dimensions are annotation: kept or not, they aren't the plan's linework
                continue
            a, b, kept = [], [], []
            for it in el.items:
                if not _visible(it) or not it.segments:
                    continue
                k = pp.item_index[id(it)]
                s = np.array(it.segments, dtype=float)
                a.append(s[:, 0])
                b.append(s[:, 1])
                kept.append(np.full(len(s), k in r.keep_items))
            if not a:
                continue
            pts, n = sample_segments(np.concatenate(a), np.concatenate(b), 0.5, counts=True)
            out.append(Ink(r.view.id, key, r.reasons.get(key), key in r.fixtures, pts, np.repeat(np.concatenate(kept), n)))
    return out, plan


# --- lining them up -----------------------------------------------------------------------------

def _raster(p, lo, cell, shape):
    import numpy as np
    img = np.zeros(shape, np.float32)
    ij = ((p - lo) / cell).astype(int)
    m = (ij[:, 0] >= 0) & (ij[:, 1] >= 0) & (ij[:, 0] < shape[0]) & (ij[:, 1] < shape[1])
    np.add.at(img, (ij[m, 0], ij[m, 1]), 1.0)
    return np.minimum(img, 1.0)


def coarse_fit(src, ref, n: int = 256):
    """Scale and shift (y flipped) that best overlay the source points on the reference: scales
    around the ratio of their sizes, the shift for each from an FFT cross-correlation."""
    import numpy as np
    lo, hi = ref.min(axis=0), ref.max(axis=0)
    span = float((hi - lo).max()) or 1.0
    cell = span / n
    shape = (2 * n, 2 * n)
    origin = lo - span / 2
    fm = np.fft.rfft2(_raster(ref, origin, cell, shape))
    msum = _raster(ref, origin, cell, shape).sum()
    q = np.c_[src[:, 0], -src[:, 1]]
    qlo, qhi = np.percentile(q, [1, 99], axis=0)
    s0 = float(((hi - lo) / np.maximum(qhi - qlo, 1e-9)).mean())
    best = (-1.0, None)
    for s in s0 * np.exp(np.linspace(math.log(0.5), math.log(2.0), 121)):
        r = _raster((q - q.min(axis=0)) * s, np.zeros(2), cell, shape)
        if not r.sum():
            continue
        c = np.fft.irfft2(fm * np.conj(np.fft.rfft2(r)), s=shape)
        k = np.unravel_index(np.argmax(c), c.shape)
        score = c[k] / math.sqrt(r.sum() * msum)
        if score > best[0]:
            off = origin + np.array(k) * cell - q.min(axis=0) * s
            best = (score, (float(s), float(off[0]), float(off[1])))
    return best[1]


def refine(src, tree, ref, transform, verbose=False):
    """ICP: least-squares scale and shift from nearest reference points, tightening the match
    distance as it goes. Returns the transform, matched share and median error (page units)."""
    import numpy as np
    s, tx, ty = transform
    m = np.zeros(len(src), bool)
    d = np.zeros(len(src))
    for thr in (40, 20, 10, 5, 3, 2, 1.5, 1.0, 1.0, 0.7, 0.7, 0.7):
        x = np.c_[s * src[:, 0] + tx, -s * src[:, 1] + ty]
        d, i = tree.query(x)
        m = d < thr * abs(s)
        if m.sum() < 10:
            break
        A = np.zeros((2 * m.sum(), 3))
        b = np.zeros(2 * m.sum())
        A[0::2, 0], A[0::2, 1], b[0::2] = src[m, 0], 1, ref[i[m], 0]
        A[1::2, 0], A[1::2, 2], b[1::2] = -src[m, 1], 1, ref[i[m], 1]
        s, tx, ty = (float(v) for v in np.linalg.lstsq(A, b, rcond=None)[0])
        if verbose:
            print(f"    fit within {thr:4.1f} pt: {m.mean():.1%} matched, scale {s:.5f}", file=sys.stderr)
    med = float(np.median(d[m]) / abs(s)) if m.any() else float("inf")
    return (s, tx, ty), float(m.mean()), med


# --- the comparison -----------------------------------------------------------------------------

@dataclass
class Result:
    name: str
    transform: tuple[float, float, float]
    matched: float  # share of kept ink within ~1 pt of the reference after fitting
    median_error: float  # pt
    coverage: float  # reference ink covered by the output / covered by the whole source view
    missing: list[Ink]
    extra: list[Ink]
    agree_removed: int
    kept: int
    removed: int
    frame: int | None = None
    ink: list[Ink] = field(default_factory=list, repr=False)
    ref_pts: object = field(default=None, repr=False)
    ref_by_out: object = field(default=None, repr=False)
    ref_by_view: object = field(default=None, repr=False)

    def summary(self) -> dict:
        def row(e):
            x0, y0 = e.pts.min(axis=0)
            x1, y1 = e.pts.max(axis=0)
            return {"view": e.view, "element": e.key, "rule": e.rule, "fixture": e.fixture, "cov": round(e.cov, 3),
                    "ink": len(e.pts), "bbox": [round(float(v), 1) for v in (x0, y0, x1, y1)]}
        return {"name": self.name, "frame": self.frame, "transform": list(self.transform),
                "matched": round(self.matched, 4), "median_error_pt": round(self.median_error, 3),
                "coverage": round(self.coverage, 4), "missing": len(self.missing), "extra": len(self.extra),
                "kept": self.kept, "removed": self.removed, "agree_removed": self.agree_removed,
                "missing_elements": [row(e) for e in self.missing], "extra_elements": [row(e) for e in self.extra]}


def compare(pdf_path: str, page: int, ref: Reference, frame: int | None = None, opt: Options | None = None,
            transform=None, tol: float = 1.2, name: str = "", verbose: bool = False) -> Result:
    """Score page `page` of `pdf_path` (as daniclean cleans it with `opt`) against the
    hand-cleaned drawing. `frame` None with frames present: the best-fitting frame."""
    import numpy as np
    from scipy.spatial import cKDTree

    ink, _ = source_ink(pdf_path, page, opt or Options())
    if not ink:
        raise SystemExit(f"{pdf_path} page {page}: no drawings found")
    every = np.vstack([e.pts for e in ink])
    kept = np.vstack([e.pts[e.kept] for e in ink if e.kept.any()]) if any(e.kept.any() for e in ink) else every
    rng = np.random.default_rng(0)
    sub = kept[rng.choice(len(kept), min(60000, len(kept)), replace=False)]

    frames = [frame] if frame or not ref.frames else list(range(1, len(ref.frames) + 1))
    best = None
    for f in frames:
        lines = ref.region(f)
        if not lines:
            continue
        coarse = sample_polylines(lines, _span(lines) / 4000)
        tree = cKDTree(coarse)
        if transform is not None:
            t = tuple(float(v) for v in transform)
            _, matched, med = refine_score(sub, tree, t)
        else:
            if verbose:
                print(f"  lining up{f' frame {f}' if f else ''}…", file=sys.stderr)
            # start from the kept linework (closest to a cleaned plan), and from everything
            # (when daniclean kept too little to go by); keep whichever ends up matching more
            t, matched, med = max((refine(sub, tree, coarse, coarse_fit(pts, coarse), verbose) for pts in (kept, every)),
                                  key=lambda fit: fit[1])
        if best is None or matched > best[2]:
            best = (f, t, matched, med, lines)
    if best is None:
        raise SystemExit(f"{ref.path}: no linework in the chosen frame")
    f, (s, tx, ty), matched, med, lines = best

    tol_units = tol * abs(s)
    ref_pts = sample_polylines(lines, tol_units / 2)
    tree = cKDTree(ref_pts)
    T = lambda p: np.c_[s * p[:, 0] + tx, -s * p[:, 1] + ty]  # noqa: E731
    for e in ink:
        e.d, _ = tree.query(T(e.pts))
        e.cov = float((e.d < tol_units).mean())
    by_out = cKDTree(T(kept)).query(ref_pts)[0] < tol_units
    by_view = cKDTree(T(every)).query(ref_pts)[0] < tol_units
    missing = sorted((e for e in ink if e.rule and e.cov >= MISSING_COV), key=lambda e: -len(e.pts))
    extra = sorted((e for e in ink if not e.rule and e.cov < EXTRA_COV), key=lambda e: -len(e.pts))
    return Result(name or f"{Path(pdf_path).name} p{page}", (s, tx, ty), matched, med,
                  float(by_out.sum() / max(1, by_view.sum())), missing, extra,
                  sum(1 for e in ink if e.rule and e.cov < MISSING_COV), sum(1 for e in ink if not e.rule),
                  sum(1 for e in ink if e.rule), f, ink, ref_pts, by_out, by_view)


def refine_score(src, tree, t):
    import numpy as np
    s, tx, ty = t
    d, _ = tree.query(np.c_[s * src[:, 0] + tx, -s * src[:, 1] + ty])
    m = d < 1.0 * abs(s)
    return t, float(m.mean()), float(np.median(d[m]) / abs(s)) if m.any() else float("inf")


def _span(lines) -> float:
    import numpy as np
    p = np.vstack(lines)
    return float((p.max(axis=0) - p.min(axis=0)).max()) or 1.0


def overlay_png(res: Result, path: str, width: int = 2400) -> None:
    """Picture of the comparison: black kept and matched, blue extra, red missing, orange removed
    (the reference agrees), light gray reference ink daniclean also drew, green reference ink
    the source page doesn't have (hand-drawn additions)."""
    import numpy as np
    from PIL import Image
    s, tx, ty = res.transform
    lo, hi = res.ref_pts.min(axis=0), res.ref_pts.max(axis=0)
    k = width / max(hi[0] - lo[0], 1e-9)
    h = max(1, int((hi[1] - lo[1]) * k))
    img = np.full((h + 1, width + 1, 3), 255, np.uint8)

    def plot(p, col):
        x = ((p[:, 0] - lo[0]) * k).astype(int)
        y = ((hi[1] - p[:, 1]) * k).astype(int)
        m = (x >= 0) & (x <= width) & (y >= 0) & (y <= h)
        img[y[m], x[m]] = col

    plot(res.ref_pts[~res.ref_by_view], (0, 170, 0))
    plot(res.ref_pts[res.ref_by_view & ~res.ref_by_out], (200, 200, 200))
    for e in res.ink:
        p = np.c_[s * e.pts[:, 0] + tx, -s * e.pts[:, 1] + ty]
        if not e.rule:
            plot(p, (0, 0, 0) if e.cov >= EXTRA_COV else (30, 90, 255))
        else:
            plot(p, (230, 0, 0) if e.cov >= MISSING_COV else (255, 190, 120))
    Image.fromarray(img).save(path)


# --- command line -------------------------------------------------------------------------------

def _options(a) -> Options:
    disabled = {x.strip() for x in (a.disable or "").split(",") if x.strip()}
    unknown = disabled - set(RULES) - {"fixture"}
    if unknown:
        raise SystemExit(f"unknown rule(s): {', '.join(sorted(unknown))}")
    return Options(views=a.views, symbol_size=a.symbol_size, disabled_rules=disabled)


def _print(res: Result, top: int, src: str) -> None:
    f = f", frame {res.frame}" if res.frame else ""
    print(f"{res.name}  ({src}{f})")
    print(f"  lined up: scale {res.transform[0]:.5f} drawing units per pt, {res.matched:.1%} of kept ink within "
          f"1 pt, median error {res.median_error:.2f} pt")
    if res.matched < 0.5:
        print("  !! the drawings don't line up well: check --frame, or pass --transform")
    print(f"  daniclean's output covers {res.coverage:.2%} of the hand-cleaned linework the source page has")
    print(f"  missing: {len(res.missing):4d} element(s) removed by daniclean but drawn by hand")
    print(f"  extra:   {len(res.extra):4d} element(s) kept by daniclean but not drawn by hand")
    print(f"  ({res.kept} kept, {res.removed} removed, {res.agree_removed} of those removed by hand too)")
    for label, rows in (("missing", res.missing), ("extra", res.extra)):
        for e in rows[:top]:
            x0, y0 = e.pts.min(axis=0)
            x1, y1 = e.pts.max(axis=0)
            why = e.rule or ("kept as attached piece" if e.fixture else "kept")
            print(f"    {label:7s} {e.view}:{e.key:<10} {why:<22} {e.cov:4.0%} matched, {len(e.pts):6d} pts, "
                  f"at ({x0:.0f},{y0:.0f})-({x1:.0f},{y1:.0f})")


def run_cases(path: str, opt: Options, save: bool, top: int, as_json: bool, overlay_dir: str | None,
              verbose: bool) -> int:
    base = Path(path).resolve().parent
    spec = json.loads(Path(path).read_text())
    results, failed = [], []
    for case in spec.get("cases", []):
        ref = load_reference(str(base / case["reference"]), case.get("skip_layers", []), case.get("frame_layer"))
        res = compare(str(base / case["pdf"]), int(case.get("page", 1)), ref, case.get("frame"), opt,
                      case.get("transform"), float(case.get("tolerance", 1.2)), case.get("name", ""), verbose)
        if save:
            case["transform"] = list(res.transform)
            if res.frame and not case.get("frame"):
                case["frame"] = res.frame
        if overlay_dir:
            Path(overlay_dir).mkdir(parents=True, exist_ok=True)
            overlay_png(res, str(Path(overlay_dir) / (_slug(res.name) + ".png")))
        problems = []
        if "max_missing" in case and len(res.missing) > case["max_missing"]:
            problems.append(f"{len(res.missing)} missing > {case['max_missing']}")
        if "max_extra" in case and len(res.extra) > case["max_extra"]:
            problems.append(f"{len(res.extra)} extra > {case['max_extra']}")
        if "min_coverage" in case and res.coverage < case["min_coverage"]:
            problems.append(f"coverage {res.coverage:.4f} < {case['min_coverage']}")
        if problems:
            failed.append(f"{res.name}: {'; '.join(problems)}")
        results.append(res)
        if not as_json:
            _print(res, top, f"page {case.get('page', 1)} of {case['pdf']} vs {case['reference']}")
            print()
    if save:
        Path(path).write_text(json.dumps(spec, indent=2) + "\n")
    if as_json:
        print(json.dumps({"cases": [r.summary() for r in results], "failed": failed}, indent=1))
    elif results:
        print(f"total: {sum(len(r.missing) for r in results)} missing, {sum(len(r.extra) for r in results)} extra, "
              f"coverage {sum(r.coverage for r in results) / len(results):.2%} (average)")
        for f in failed:
            print(f"FAILED {f}")
    return 1 if failed else 0


def _slug(s: str) -> str:
    return "".join(c if c.isalnum() or c in "-_." else "_" for c in s).strip("_") or "case"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="daniclean-accuracy", description=__doc__.split("\n\n")[0],
                                 formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog="\n\n".join(__doc__.split("\n\n")[1:]))
    ap.add_argument("pdf", nargs="?", help="source sheet PDF")
    ap.add_argument("page", nargs="?", type=int, help="page number (1-based)")
    ap.add_argument("reference", nargs="?", help="hand-cleaned drawing: .dxf or .dwg")
    ap.add_argument("--cases", help="JSON file with several comparisons (see above)")
    ap.add_argument("--frame-layer", help="layer whose rectangles frame separate plans in the reference")
    ap.add_argument("--frame", type=int, help="which frame (1 = top-most); default: the best fit")
    ap.add_argument("--skip-layer", action="append", default=[], metavar="PATTERN",
                    help="reference layers to leave out (notes, title block); wildcards allowed; repeatable")
    ap.add_argument("--transform", help="s,tx,ty: skip the search and place the page with this transform")
    ap.add_argument("--tolerance", type=float, default=1.2, help="match distance in PDF points (1.2)")
    ap.add_argument("--save-transforms", action="store_true", help="with --cases: write the alignments back")
    ap.add_argument("--views", default="auto", help="which drawings daniclean outputs (as in daniclean)")
    ap.add_argument("--disable", help="daniclean rules to turn off, comma-separated")
    ap.add_argument("--symbol-size", type=float, default=12.0)
    ap.add_argument("--top", type=int, default=15, help="list this many missing and extra elements")
    ap.add_argument("--overlay", help="write a PNG of the comparison here (or a folder, with --cases)")
    ap.add_argument("--json", action="store_true", help="print the results as JSON")
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args(argv)
    _need()
    opt = _options(a)
    if a.cases:
        return run_cases(a.cases, opt, a.save_transforms, a.top, a.json, a.overlay, a.verbose)
    if not (a.pdf and a.page and a.reference):
        ap.error("give PDF PAGE REFERENCE, or --cases FILE")
    ref = load_reference(a.reference, a.skip_layer, a.frame_layer)
    t = [float(v) for v in a.transform.split(",")] if a.transform else None
    res = compare(a.pdf, a.page, ref, a.frame, opt, t, a.tolerance, verbose=a.verbose)
    if a.overlay:
        overlay_png(res, a.overlay)
    if a.json:
        print(json.dumps(res.summary(), indent=1))
    else:
        _print(res, a.top, f"page {a.page} of {a.pdf} vs {a.reference}")
        print(f"  transform: --transform {res.transform[0]!r},{res.transform[1]!r},{res.transform[2]!r}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
