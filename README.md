# daniclean

(Formerly *planclean*: the old `planclean` commands still work. The Python package is still
imported as `planclean`.)

Turn architectural sheet PDFs (plans, elevations, sections, one or many pages) into clean
drawing-only PDFs that import straight into AutoCAD (`PDFIMPORT`): the linework and its
dimensions, with no other text, tags, grids, title block, schedules, site lines, slope lines or
markups.

No AI and no network: it reads the vector drawing directly, in about 1–3 seconds per sheet.

## Install

```bash
python3 -m venv .venv
.venv/bin/pip install -e '.[preview]'     # [preview] adds PNG previews (pypdfium2)
```

## Use

```bash
daniclean set.pdf                         # every page -> set-plan.pdf (one page per sheet)
daniclean set.pdf --split                 # one output page per drawing, each cropped to itself
daniclean set.pdf --pages 1,3-5           # only some sheets
daniclean set.pdf --list-views            # what's on each sheet and what will be output
daniclean set.pdf --views largest         # only the biggest drawing per sheet
daniclean set.pdf --views 4087811,4095582 # exactly these views
daniclean set.pdf out.pdf --preview out.png --report out.json   # out-p1.png, out-p2.png, ...
daniclean set.pdf --drop 17272021,1220901:14915747   # remove leftover elements (ID or VIEW:ID)
daniclean set.pdf --keep 9109060          # force an element back in
daniclean set.pdf --disable dashed,faint  # turn rules off
```

**Which drawings are output** (`--views auto`, the default): every view on the sheet with model
linework, except:
- `sheet`: views with no model layer (title block, sheet frame)
- `table`: schedules and note boxes (only ruled lines, one element per line, no fills)
- `minor`: views with less than 10% of the sheet's largest drawing (small key plans, details
  beside a main plan)

Element and view ids are listed in the `--report` JSON, with bounding boxes and the rule that
removed each element.

**Scale:** the output keeps the sheet's drawing scale. After `PDFIMPORT`, scale by
`12 / (scale inches per foot)`. For 3/32" = 1'-0" that's ×128 in inch units. Then check it
against one of the dimensions, which are kept for exactly this (`--disable dimension` drops them).

## How it works

Revit tags its PDF exports. Every viewport is a `ViewRegionN` with a model layer (`-1`) and an
annotation layer (`-0`), and every drawn element is wrapped in `ElementN`. daniclean:

1. Parses the page's content stream into painted items, keeping each item's graphics state and tags.
2. Picks the drawing views on each sheet (see above).
3. Drops everything else: annotation layers (text, tags, grids, notes), other views, the title
   block, revision clouds, images and PDF comments (e.g. Bluebeam markups). Dimensions are the
   exception (below).
4. Scores every element in each drawing and removes non-drawing elements by rule:

| rule      | removes                                    | test                                                    |
|-----------|--------------------------------------------|---------------------------------------------------------|
| `symbol`  | drains, small tags, marks, ceiling lights  | element smaller than 12 pt (`--symbol-size`), unless it's attached to the drawing (below) |
| `site`    | property / setback lines                   | saturated color and line width ≥ 1.2 pt                 |
| `dashed`  | overhead, hidden, beam and match lines     | ≥ 80% of ink in small disconnected pieces, and a single sparse run (ink < 1.2 × span), so hatching and double dashed lines (stair handrails) survive. Thin diagonal dashes (a door's opening lines in elevation) stay |
| `slope`   | roof/deck slope and drainage lines         | ≥ 40% of ink in straight runs off the building's grid directions, span ≥ 100 pt. Curves (curved walls, planters) and dashed diagonals don't count |
| `faint`   | light-gray reference lines                 | only light-gray strokes, no fills, and either thick (≥ 1 pt) and very light (≥ 80% white) or pure white. Thin light gray is Revit halftone (fixtures, furniture, door swings) and mid gray thick lines are often curbs: both stay |
| `outlier` | stray bits far from the building           | not connected (within 40 pt) to a piece holding ≥ 10% of the drawing |

   **Attached-piece guard** (`fixture`): a symbol-sized element fastened to kept linework is
   part of the drawing and is kept: mullions, wall joints, door hardware, furniture, sinks,
   toilets and door swings. Ceiling lights, drains and sprinklers float in the room and are still
   removed, and so are small marks in a saturated color (highlights, markups). `--disable fixture`
   turns it off. When in doubt daniclean keeps a piece: an extra line is one click to remove, a
   missing one has to be redrawn.

   **Dimensions guard** (`dimension`): the drawing's dimensions stay, measurements included, so
   the plan can be scaled and checked afterwards. A dimension is an annotation element whose text
   reads as feet and inches (`8' - 3"`, `349 1/2"`); the text is read with PDFium, so this needs
   `pypdfium2` (the web app always has it). Metric dimensions print bare numbers, like grid
   bubbles and door tags, and aren't recognized yet. `--disable dimension` removes them all.

   The building's grid directions are angles shared by several different elements, so one big
   slope element can't define a direction by itself.
5. Writes the output: lines turn grayscale, with anything darker than mid-gray going black
   (light halftone and dense surface patterns stay light so they don't turn into blobs). Fills
   keep their color (gray wall poché, white masking). `--keep-colors` opts out. Each page is
   cropped to its drawings with a 36 pt margin; the drawings keep their positions and scale.

## Web app: click to remove

```bash
.venv/bin/pip install -e '.[web]'
.venv/bin/daniclean-web                 # http://127.0.0.1:8000  (--port to change)
```

Use the theme icon for System, Light or Dark and a design saved in this browser. Alongside the default, choose Gothic (Chartres Cathedral),
Neo-Gothic (Pugin · Palace of Westminster),
Bauhaus (Walter Gropius · Dessau),
De Stijl (Rietveld · Schröder House),
Art Deco (William Van Alen · Chrysler Building),
Art Nouveau (Victor Horta · Hôtel Tassel),
Prairie (Frank Lloyd Wright · Robie House),
Brutalism (London’s Barbican Estate),
Nordic Modern (Alvar Aalto · Paimio Sanatorium),
Memphis (Ettore Sottsass · Carlton),
Minimalist (Dieter Rams · Less but better),
Maximalist (More is more) and Clown (Big top).
The 3D view follows the design too: its sky and the colours of walls, doors, windows
and the rest (also used when marking them on the plan) come from the design's palette.

Open a sheet PDF (or drop it on the page). You see the automatic result and fix it by hand:

- **Click** a line to remove it; with **Show removed** on (R), click a red one to bring it back.
  Red = removed by a rule, orange = removed by you.
- **Shift+drag** removes everything fully inside the box; **Alt+Shift+drag** restores.
- **Undo/Redo** (Ctrl+Z / Ctrl+Shift+Z). Each change is listed in the sidebar with its own ✕.
- **Drawings**: tick or untick views (plans, elevations, legends), listed by their
  title and scale as printed on the sheet. Hover a row to see where it is.
- **Check** runs `daniclean-audit` on the current result. Each flagged element is
  drawn in its box colour (blue = suspect, orange = review, green once restored) even with
  removed lines hidden; click a result to zoom to it and keep it highlighted (Esc to clear),
  and **Restore** brings it back.
- **Layers** (sidebar): the page's linework grouped by how the PDF draws it: line colour,
  weight and dashes, listed top-down in drawing order (what's drawn on top first). Names are the
  colours in the PDF; tick **Colors** to see them on the plan. The bin on a row removes that layer
  from the whole page (say, the pale-green underlay under a brick floor) and **Restore** brings it
  back; the arrow splits a layer into its **lines** and **small marks**, each with its own bin. Hover a
  row to see where it is on the plan, or its colour swatch for a close-up of just what the layer holds.
- **Use on other sheets…** (under Layers): clean one sheet, then apply the same cleanup to
  others. It carries the layers you hid or showed and the elements you removed or restored; pick
  which. Pick sheets from thumbnails, filtering by sheet name (`FLOOR PLAN`), number or range
  (`3-12`), then **Select shown**. Layers match by how they're drawn, so they apply to any sheet
  that has them; elements match by Revit element id, which stays the same on every sheet an
  element appears on (the same wall in the floor plan and the finish plan). Choices you make on a
  sheet afterwards still win, the bin and **Restore** work as usual, and one Ctrl+Z undoes the
  lot. In *Changes* each carried choice is one row, listing the sheets it went to.
- **Recipes**: in the same dialog, **Save as recipe** keeps a cleanup under a name ("Floor plans
  for takeoff") to apply to any sheet of any project later. Layers often match across sets from
  the same office; elements only match drawings from the same Revit model, such as a revised set.
  Recipes are kept in this browser, like projects.
- **Patterns** (a paving grid with speckle, say) come out of Revit as one element. A click on
  one takes only what's under the pointer: its lines (that colour and weight, so a heavier border
  stays) or its texture. Hover shows which.
- **What a click removes** (bar above the plan): the **Element**, or **Its layer**: only that kind
  of linework in that element (the grid of a paving pattern, keeping its speckle). Hover shows
  exactly what a click would take out.
- **Pages**: click "Page 3 / 41" in the top bar (or press G) for every sheet at a glance, with a
  thumbnail and the sheet name the PDF gives it (Revit: "A-101 - GROUND FLOOR PLAN"). Type a page
  number or part of a sheet name and press Enter to go there; PgUp / PgDn step through.
- **Empty pages** (covers, notes, blank sheets) are found in the background, skipped when paging
  and left out of downloads. "N empty hidden" in the pager shows them again.
- **3D**: builds the drawing in 3D (walls from poche fills and paired wall lines, doors from
  swings, windows from thin strips in walls, hatches flat on the floor) on a plain white floor cut to the outermost pieces. Orbit, top view, or
  **Walk** through it (W A S D, mouse to look; you start in an open spot inside the building, never in a wall). Each type is painted in its legend colour (**Paint by type** turns it off). Heights per type are editable, in feet or cm (the walk view's eye height comes from the person's height, 1.70 m by default); **Fix on plan** colours the plan by type and lets you click (or Shift+drag) to mark walls, low walls,
  columns, windows, doors, glass, counters, furniture, cabinets, or leave things out. **Click a
  piece** in the 3D view to select it (Shift+click for more, Esc to clear): you see its size,
  can mark it as another type, leave it out (Delete) or give it its own height (and sill / head
  for a window) instead of its type's. A type's height applies to every piece without its own;
  "N own" in Heights counts pinned pieces, and **Type height** or **Reset own heights** releases
  them. While walking, a crosshair picks what you aim at: a click selects it and frees the mouse
  so you can edit its card (scroll also raises or lowers it, Shift for bigger steps; 1–9 / 0 / −
  re-type it, Delete leaves it out); click the view again to keep walking. In Orbit, W A S D or
  the arrows fly the camera around (Q / E down / up, Shift faster). Click a type's swatch to recolour all of that type, or use **Colour** on a
  selected piece for just that piece; both carry into the SketchUp export unless you untick
  **My colours** there. **Save image** exports a PNG; **Download → SketchUp**
  saves a COLLADA (.dae) file (File ▸ Import in SketchUp, also Blender, Rhino, 3ds Max) where
  every wall, door, window… is its own group, named like "Door 3", inside one group per type
  ("Walls", "Doors"…), plus the floor and the floor lines. Each piece comes in as whole faces (a
  wall is one solid, not a pile of triangles): double-click a group to edit what's inside, and
  hide or delete a piece or a whole type from the Outliner (Window ▸ Outliner).
- Every sidebar and 3D panel section folds from its heading, and the edge arrows hide the whole
  sidebar or 3D panel. The shortcut bar at the bottom shows the keys for what you're doing
  (plan, marking types, 3D) and folds away with its arrow.
- **Rules** (sidebar): symbol size and per-rule switches, applied live. **Keep dimensions** is on
  by default; untick it to drop them all, or click a single dimension to remove just that one.
- **Download**: PDF (all pages or this one, one page per sheet or per drawing), DXF, or SketchUp (.dae).

The DXF is AutoCAD R12 with layers `PLAN`, `PLAN-LIGHT` (halftone), `POCHE` (fill outlines) and
`DIMS` (dimension lines, and their measurements as text),
in real-world units. The default scale, **Auto**, reads each drawing's scale from its title on
the sheet (`3/8" = 1'-0"`, `1:50`) and scales every drawing by its own: inches for imperial,
mm for metric. Drawings on a sheet that share a scale keep their arrangement; ones at different
scales are placed side by side. A drawing with no printed scale uses the most common one on its
page; if the sheet has none at all, the DXF stays in paper points and the app says so. You can
also pick one scale by hand for everything.

**Projects and autosave.** Every PDF you open becomes a project, and every change is saved
as you work (the dot by the name in the header turns green once saved). The start screen, and
the **Projects** button (folder icon) at any time, list your recent projects newest change first, with a thumbnail, when each was
last changed, its pages, size and number of changes. Click one to reopen it right where you
left off: same page, same edits, same settings. Click the name in the header, or the pencil
in the list, to rename a project; the bin removes it. A new PDF opens from the same dialog,
by dropping it on the page, or with Ctrl+O (⌘O).

Projects live in *this browser* (IndexedDB), PDF included, so reopening one doesn't ask you for the file again,
and nothing about them is kept on the server. The flip side: they don't follow you to
another computer or browser, and clearing the site's data deletes them. The list shows how
much space they use. A project is the file's content, not its name, so the same PDF under a
new name opens the same project. Edits saved by earlier versions are moved into the project
the first time you open that file.

### Hosting

Set `DANICLEAN_PASSWORD` to put a shared password in front of everything (a signed, HttpOnly
cookie; changing the password signs everyone out). Without it the app is open, which is fine on
your own computer. Uploads stay in a temp folder on the server and are deleted after an hour or
once more than 20 files are open (`DANICLEAN_TTL_S`, `DANICLEAN_MAX_DOCS`, `DANICLEAN_MAX_MB`,
`DANICLEAN_DATA_DIR`). Nothing is fetched from other sites (no CDNs, fonts or analytics).

**Docker**, the same image everywhere (Vercel, Render, Fly.io, Railway, Cloud Run, a VPS):

```bash
docker build -t daniclean .
docker run -p 8000:80 -e DANICLEAN_PASSWORD='pick-one' daniclean     # http://localhost:8000
# or: DANICLEAN_PASSWORD='pick-one' docker compose up -d
```

One process (open files live in memory) listening on `$PORT` (80 by default); put it behind the
host's HTTPS.

**Vercel** runs that Dockerfile as a container (`vercel.json`: `"framework": "container"`, Vercel's
Container Runtime, in beta). Big uploads go through Blob storage, handled by the app itself at
`/api/blob`.

1. Import the project in Vercel (root = this folder).
2. Storage → create a **Blob** store and connect it to the project (sets `BLOB_READ_WRITE_TOKEN`).
3. Settings → Environment Variables → `DANICLEAN_PASSWORD`.
4. Deploy (`vercel deploy`, or push: `main` goes to production, other branches get a preview URL).

The container gets requests on port 80; if you change the port, set `PORT` in the project's
environment variables to match.

How big sets work on Vercel, where a function takes at most 4.5 MB per request and runs for at
most 5 minutes (a container has the same limits as a function):

- **Uploads**: PDFs bigger than 4 MB go from the browser straight to *private* Blob storage
  (deleted when you open another file or leave, and automatically after a day). Every request
  tells the server where that upload is, so whichever serverless instance gets it can open the
  file itself. Reading from Blob counts against its monthly transfer allowance (10 GB on Hobby),
  so when the file is opened the server also stores it as runs of pages of about 8 MB
  (`DANICLEAN_PART_MB`), and another instance reads only the runs holding the pages it's asked
  for, not the whole file. Thumbnails and drawing previews load two at a time, so they mostly
  land on an instance that already has the file.
- **Downloads and checks** of more than one page are done a page at a time, four at once, and
  the browser joins the parts: PDF pages with [pdf-lib](https://pdf-lib.js.org), DXF parts side
  by side in one drawing (the first part fixes the unit and the scale for drawings without one),
  check results with the "same element kept on another page" signal applied across pages. The
  result is the same as doing it in one go. Big files are streamed, so there's no 4.5 MB cap on
  what comes back. The 41-sheet, 58 MB Rider set: whole-set PDF (44 MB) in about 80 s, DXF
  (490 MB) in about 100 s, check in about 100 s. `DANICLEAN_EXPORT_BATCH` sets the pages per
  request (default 1 on Vercel, 0 = everything at once elsewhere).
- **Memory**: a sheet is parsed a few MB of content stream at a time, and its drawing commands
  are kept as compact text, so the heaviest Rider sheet (2.2 million commands) peaks at about
  1 GB instead of 1.7 GB. Each file keeps its most recent parsed pages up to
  `DANICLEAN_CACHE_ITEMS` drawn items (800,000).

Docker on your own server has none of these limits and is still the simpler home for very big sets. Dependencies
are MPL (pikepdf) or permissive (FastAPI, uvicorn, qpdf, pdf-lib); there's no AGPL code, so
hosting it doesn't oblige you to publish the source.

## Checking the output: `daniclean-audit`

```bash
.venv/bin/daniclean-audit sheet.pdf sheet-plan.pdf      # or: daniclean sheet.pdf --audit
```

The audit doesn't trust the cleaner's bookkeeping. It re-reads both PDFs, matches every drawn
path by its Revit tags and exact drawing commands, and treats whatever is missing from the output
as removed. Each removed element is then scored on evidence that it was real building content:

| signal | score |
|---|---|
| no rule explains the removal (a bug, or the options stamp was changed) | +3 |
| the same element, at a similar size, survives in another view | +3 |
| a white masking fill it sat on was kept, leaving a visible hole | +3 |
| it has a solid fill (poché, fixtures, columns) | +2 |
| large, solid and orthogonal (≥ 15% of the view), the shape of walls and slabs | +2 |
| curved and attached to kept linework: door swings, toilets, sinks | +2 |
| a 2D object that touches kept linework | +1 |
| a thin piece whose ends meet kept lines with a gap between: thresholds, sills, frames | +1 |
| bigger than the default symbol size when `--symbol-size` was raised | +1 |
| close to the threshold of the rule that removed it | +1 |

Score 3 or more is **suspect**, 2 is **to review**. `--drop` removals are never flagged, and
neither are white-only elements (they can't change what you see). The audit also fails hard
(exit 2) if the output contains anything that isn't in the source, or any text, and it notes
views that lost more than 40% of their linework and smaller drawings that weren't output.

Outputs:
- a text report listing each suspect with its id and the reasons, plus a ready-made `--keep`
  list to put them back;
- `<output>-audit.pdf`, one page per source sheet. Gray is kept, red is removed as expected,
  orange is to review, blue is suspect. Flagged items get numbered dashed boxes that match the
  report;
- `--json findings.json` for scripts. `--all` also lists the intended removals. `--strict`
  exits 1 when anything is suspect (for CI).

How well the audit works (measured with the earlier, curved-only fixture guard; the attached-piece guard now keeps more of these): to test it, both sample sheets were cleaned with a deliberately bad
`--symbol-size 30`. On the first sample sheet that removes 118 extra elements, including doors, toilets and sinks.
The fixture guard now keeps 31 of those (every door, toilet and sink), and the audit flags 60 of
the 87 left (69%) as suspect or review, including the door thresholds. On a 5-sheet interior set the guard
keeps 10 and the audit flags 85 of the 134 left (63%). What it still misses is mostly stuff that
should go or can't be seen: stair "UP" arrows, ceiling lights in ceiling/lighting plans,
zero-width fills, short pieces lying on top of kept lines, and tiny wall-end caps. With default
settings it flags 1 suspect + 20 to review on the first sheet and 0 to 2 suspects per page of the set.

## Accuracy against hand-cleaned plans

Two sheets were also cleaned by hand in AutoCAD and used as the answer key: the A-115 pool deck
plan and a common-area floor plan from an interior set. daniclean's output was laid over each one
(fitted to within about 0.1 pt) and every element was scored: does the hand-cleaned plan have it?

| | before | now |
|---|---|---|
| elements the hand-cleaned plans kept but daniclean removed | 188 (two curved walls, stair handrails, mullions, door parts, curb lines) | 17, all specks of 1–9 pt |
| elements daniclean keeps that the hand-cleaned plans removed | 69 | 145 |
| share of the hand-cleaned linework that daniclean outputs (of what the source PDF has), A-115 / floor plan | 99.0% / 98.1% | 99.5% / 99.98% |

The trade is deliberate: more extras, almost nothing missing. Most extras are equipment, furniture
and small marks a person may or may not want; click them away in the web app. The biggest single
extras are the pool equipment cluster on A-115 and a parked car beside the floor plan (a
light-gray door swing now kept ties it to the building, so it no longer counts as a stray bit).

What the hand-cleaned plans have that no cleanup can produce: floor patterns redrawn by hand
(paver grids, herringbone) and door swings redrawn on top.

### `daniclean-accuracy`: run that comparison yourself

```bash
.venv/bin/pip install -e '.[accuracy]'          # numpy, scipy, ezdxf, pillow
daniclean-accuracy A-115.pdf 1 hand-cleaned.dwg --frame-layer Cuadro --skip-layer Notas --overlay a115.png
```

It reads the hand-cleaned drawing (DXF, or DWG through LibreDWG's `dwg2dxf`: `brew install
libredwg`), finds the scale and position on its own, and prints how much of the hand-cleaned
linework daniclean covers, plus every **missing** element (removed by daniclean, drawn by hand)
and **extra** element (kept by daniclean, not drawn by hand), with its rule and position on the
sheet. A drawing with several plans in frames: `--frame-layer` names the frames' layer, `--frame`
picks one (1 = top-most; default: the one that fits). `--overlay` draws the comparison: black
matched, red missing, blue extra, orange removed by both, green drawn by hand only. Only the
plan's linework is scored: dimensions are left out, kept or not.

To keep score over time, list the comparisons in a JSON file (see `daniclean-accuracy --help`)
with limits such as `"max_missing": 15` or `"min_coverage": 0.99`. `--save-transforms` stores
each alignment in it; then

```bash
daniclean-accuracy --cases hand-cleaned/cases.json                    # exits 1 if a limit is broken
PLANCLEAN_ACCURACY=hand-cleaned/cases.json .venv/bin/pytest           # same, as part of the tests
```

Client drawings don't belong in this repository: keep the cases file and its PDFs/DWGs elsewhere.

## Limits

- **Revit exports only, for the smart part.** Other PDFs get text, images and comments removed,
  but no view or element detection. AutoCAD/ArchiCAD exports usually carry PDF layers instead;
  layer support is a planned fallback.
- **Scanned sheets** (raster images) aren't supported.
- **Judgment calls** like pool-deck chamfer lines, equipment clutter and deck-edge lines aren't
  caught by the rules and need `--drop`. The planned web UI makes this click-to-remove.

## Tests

```bash
.venv/bin/pip install -e '.[dev]'
.venv/bin/pytest                                 # synthetic Revit-style sheet
PLANCLEAN_SAMPLES=/path/a.pdf:/path/b.pdf .venv/bin/pytest   # plus real sheets
PLANCLEAN_ACCURACY=/path/cases.json .venv/bin/pytest         # plus hand-cleaned comparisons
```

## License

MIT, see [LICENSE](LICENSE). The bundled files in `planclean/web/static/vendor/` keep their own
licenses: three.js and pdf-lib are MIT, and the `@vercel/blob` browser client is Apache-2.0. The Gothic
heading font (UnifrakturMaguntia) is SIL OFL. The Clown design uses "Dog Toy Squeaks",
"Funny Kid Giggle", "Goofy Laugh", "Funny Girl Laugh", "Kid Laugh", "Sad", "Whimper",
"Sad Male", "Baby Crying" and "Crying" by Mike Koenig, "Sad Woman Crying" and
"Baby Just Born" by Daniel Simon, and
"Evil Laugh 2" by Sound Explorer (all CC BY 3.0), "Sad Trombone" by Sad Tromboner
(CC BY 4.0). Recordings were
trimmed and levelled, with pitch and timing edits to the squeak and cackle. See
[the sound credits](planclean/web/static/vendor/sounds/CREDITS.txt).
