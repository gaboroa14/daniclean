"use strict";
// Use a cleanup on other sheets, and saved recipes.
//
// A cleanup is the layers hidden or shown and the elements removed or restored on a sheet. Layers
// are named by how they're drawn (colour, weight, dashes), so they match on any sheet of the set,
// often across sets from the same office. Elements match by Revit element id, which stays the same
// on every sheet the element appears on (the same wall in a floor plan and a finish plan), and
// across revised sets exported from the same model.
//
// Carried choices are stored per sheet ("sheetN:*~PART", "sheetN:EL"), so a choice made later in
// a drawing itself still wins. Recipes live in this browser only, like projects.

const RECIPES_KEY = "daniclean:recipes";
const carryUI = { source: "", picked: new Set(), include: new Set(), cleanup: null };

function loadRecipes() {
  try { const r = JSON.parse(localStorage.getItem(RECIPES_KEY) || "[]"); return Array.isArray(r) ? r : []; } catch { return []; }
}
function storeRecipes(list) {
  try { localStorage.setItem(RECIPES_KEY, JSON.stringify(list)); return true; } catch { toast("Couldn't save the recipe in this browser", true); return false; }
}

// what was decided on the current sheet: {parts: {PART: v}, elements: {EL: v}}
function cleanupOfThisSheet() {
  const views = new Set((state.data ? state.data.views : []).map((v) => v.id));
  const sheet = sheetPrefix() + ":";
  const parts = {}, elements = {}, fromView = new Set();
  for (const [k, v] of state.overrides) {
    const [head, part] = k.split("~");
    const c = head.indexOf(":"), owner = head.slice(0, c), el = head.slice(c + 1);
    const mine = views.has(owner), carried = head.startsWith(sheet);
    if (!mine && !carried) continue;
    if (el === "*" && part) {
      // a drawing's own choice beats one carried to the sheet; across drawings, hiding wins
      if (mine) { if (!fromView.has(part) || v === "drop") parts[part] = v; fromView.add(part); }
      else if (!fromView.has(part)) parts[part] = v;
    } else if (!part && el !== "*") {
      if (mine || !(el in elements)) elements[el] = v;
    }
  }
  return { parts, elements };
}

function cleanupSize(c) { return Object.keys(c.parts).length + Object.keys(c.elements).length; }

function currentCleanup() {
  if (!carryUI.source) return carryUI.cleanup || { parts: {}, elements: {} };
  const r = loadRecipes().find((x) => x.id === carryUI.source);
  return r ? { parts: r.parts || {}, elements: r.elements || {} } : { parts: {}, elements: {} };
}

async function openCarry() {
  if (!state.doc || !state.data) return;
  carryUI.cleanup = cleanupOfThisSheet();
  const recipes = loadRecipes();
  if (carryUI.source && !recipes.some((r) => r.id === carryUI.source)) carryUI.source = "";
  if (!carryUI.source && !cleanupSize(carryUI.cleanup) && recipes.length) carryUI.source = recipes[0].id;
  carryUI.picked = new Set([...carryUI.picked].filter((n) => n !== state.page && n <= state.doc.pages));
  $("carry").hidden = false;
  $("carryFilter").value = "";
  renderRecipePick();
  renderCarryWhat();
  renderCarryPages();
  $("carryFilter").focus();
  await loadPageLabels();
  if (!$("carry").hidden) renderCarryPages();
}
function closeCarry() { $("carry").hidden = true; }

function renderRecipePick() {
  const recipes = loadRecipes();
  const here = cleanupSize(carryUI.cleanup);
  $("recipePick").innerHTML = `<option value="">This sheet's changes (${here || "none"})</option>`
    + (recipes.length ? `<optgroup label="Saved recipes">${recipes.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}</optgroup>` : "");
  $("recipePick").value = carryUI.source;
  document.querySelector(".carry-box").classList.toggle("from-recipe", !!carryUI.source);
  $("recipeDelete").hidden = !carryUI.source;
  $("recipeName").value = "";
  $("recipeName").placeholder = carryUI.source ? "Save a copy under a new name" : "Recipe name, e.g. Floor plans for takeoff";
}

function renderCarryWhat() {
  const c = currentCleanup();
  const parts = Object.entries(c.parts), els = Object.entries(c.elements);
  carryUI.include = new Set([...parts.map(([k]) => "p:" + k), ...(els.length ? ["elements"] : [])]);
  const box = $("carryWhat");
  if (!parts.length && !els.length) {
    box.innerHTML = `<span class="muted">${carryUI.source ? "This recipe is empty." : "Nothing changed on this sheet yet. Remove some layers or lines first, or pick a saved recipe."}</span>`;
  } else {
    const nDrop = els.filter(([, v]) => v === "drop").length, nKeep = els.length - nDrop;
    box.innerHTML = parts.map(([pk, v]) => `<label title="${esc(pk)}"><input type="checkbox" checked data-k="p:${esc(pk)}">
        ${v === "drop" ? "Hide" : "Show"} <i class="swatch" style="${swatchStyle(pk)}"></i>${esc(partName(pk))}</label>`).join("")
      + (els.length ? `<label title="Matched by Revit element id: the same element on other sheets of this set (or a revised set from the same model)"><input type="checkbox" checked data-k="elements">
        ${[nDrop ? `Remove ${nDrop} element${nDrop > 1 ? "s" : ""}` : "", nKeep ? `restore ${nKeep}` : ""].filter(Boolean).join(", ")} wherever they appear</label>` : "");
    box.querySelectorAll("input").forEach((i) => i.addEventListener("change", () => {
      if (i.checked) carryUI.include.add(i.dataset.k); else carryUI.include.delete(i.dataset.k);
      updateCarryFoot();
    }));
  }
  $("recipeSave").disabled = !parts.length && !els.length;
  updateCarryFoot();
}

// a number or "3-12" picks pages; other text matches sheet names
function carryMatches() {
  const q = $("carryFilter").value.trim().toLowerCase(), labels = pagesUI.labels || [];
  const range = q.match(/^(\d+)\s*[-–]\s*(\d+)$/);
  const out = [];
  for (let n = 1; n <= state.doc.pages; n++) {
    if (range ? n >= +range[1] && n <= +range[2] : !q || String(n) === q || (labels[n - 1] || "").toLowerCase().includes(q)) out.push(n);
  }
  return out;
}

function renderCarryPages() {
  const grid = $("carryPages"), labels = pagesUI.doc === state.doc.id && pagesUI.labels || [];
  const show = new Set(carryMatches());
  let html = "";
  for (let n = 1; n <= state.doc.pages; n++) {
    const why = state.empty.get(n), name = labels[n - 1] || "", cur = n === state.page;
    const picked = carryUI.picked.has(n);
    html += `<button class="pagecard${why ? " pempty" : ""}${cur ? " current" : ""}${picked ? " picked" : ""}" data-n="${n}" ${show.has(n) ? "" : "hidden"}
        title="${esc(`Page ${n}${name ? ": " + name : ""}${why ? ` (empty: ${why})` : ""}`)}" aria-pressed="${picked}">
      <input type="checkbox" tabindex="-1" ${picked ? "checked" : ""} aria-hidden="true">
      <span class="pthumb"><img decoding="async" alt="" data-src="${thumbUrl(n)}" onerror="this.remove()"></span>
      <span class="pmeta"><b>${n}</b><span class="pname">${esc(name || (why ? `empty: ${why}` : ""))}</span></span></button>`;
  }
  grid.innerHTML = html;
  lazyThumbs(grid);
  grid.dataset.none = show.size ? "" : "No page or sheet name matches";
  grid.querySelectorAll(".pagecard").forEach((c) => c.addEventListener("click", () => togglePick(c)));
  updateCarryFoot();
}
function togglePick(card, on) {
  const n = +card.dataset.n;
  if (!carryUI.source && n === state.page) return;  // this sheet's own changes are already here
  const want = on ?? !carryUI.picked.has(n);
  if (want) carryUI.picked.add(n); else carryUI.picked.delete(n);
  card.classList.toggle("picked", want);
  card.setAttribute("aria-pressed", want);
  card.querySelector("input").checked = want;
}
function filterCarryPages() {
  const show = new Set(carryMatches());
  $("carryPages").querySelectorAll(".pagecard").forEach((c) => { c.hidden = !show.has(+c.dataset.n); });
  $("carryPages").dataset.none = show.size ? "" : "No page or sheet name matches";
}

function carryChanges() {
  const c = currentCleanup(), out = [];
  const parts = Object.entries(c.parts).filter(([k]) => carryUI.include.has("p:" + k));
  const els = carryUI.include.has("elements") ? Object.entries(c.elements) : [];
  for (const n of carryUI.picked) {
    // carrying this sheet's own changes onto itself would only duplicate them
    if (!carryUI.source && n === state.page) continue;
    const p = sheetPrefix(n);
    for (const [pk, v] of parts) out.push([`${p}:*~${pk}`, v]);
    for (const [el, v] of els) out.push([`${p}:${el}`, v]);
  }
  return out;
}

function updateCarryFoot() {
  const n = [...carryUI.picked].filter((p) => carryUI.source || p !== state.page).length;
  const what = [...carryUI.include].length;
  $("carryApply").disabled = !n || !what;
  $("carryApply").textContent = n ? `Apply to ${n} sheet${n > 1 ? "s" : ""}` : "Apply";
  $("carryNote").textContent = !what ? "Nothing selected to apply."
    : !n ? "Pick the sheets to apply it to. Filter by sheet name (e.g. FLOOR PLAN) and use Select shown."
    : "Layers a sheet doesn't have are skipped. You can still change anything per sheet afterwards, and Ctrl+Z undoes it all.";
}

function applyCarry() {
  const changes = carryChanges();
  if (!changes.length) return;
  const sheets = new Set(changes.map(([k]) => k.split(":")[0])).size;
  apply(changes, "carry");
  closeCarry();
  toast(`Applied to ${sheets} sheet${sheets > 1 ? "s" : ""} · Ctrl+Z to undo`);
}

function saveRecipe() {
  const c = currentCleanup();
  const parts = Object.fromEntries(Object.entries(c.parts).filter(([k]) => carryUI.include.has("p:" + k)));
  const elements = carryUI.include.has("elements") ? c.elements : {};
  if (!Object.keys(parts).length && !Object.keys(elements).length) { toast("Nothing selected to save", true); return; }
  const name = $("recipeName").value.trim() || `Recipe ${new Date().toLocaleDateString()}`;
  const list = loadRecipes();
  const same = list.find((r) => r.name.toLowerCase() === name.toLowerCase());
  const r = { id: same ? same.id : `r${Date.now().toString(36)}`, name, parts, elements, saved: Date.now() };
  const next = [r, ...list.filter((x) => x.id !== r.id)];
  if (!storeRecipes(next)) return;
  carryUI.source = r.id;
  renderRecipePick(); renderCarryWhat();
  toast(`${same ? "Updated" : "Saved"} recipe "${name}"`);
}

function deleteRecipe() {
  const list = loadRecipes(), r = list.find((x) => x.id === carryUI.source);
  if (!r || !confirm(`Delete the recipe "${r.name}"? Sheets it was applied to keep their changes.`)) return;
  storeRecipes(list.filter((x) => x.id !== r.id));
  carryUI.source = "";
  renderRecipePick(); renderCarryWhat();
}

$("carryOpen").addEventListener("click", openCarry);
$("carryclose").addEventListener("click", closeCarry);
$("carry").addEventListener("click", (ev) => { if (ev.target === $("carry")) closeCarry(); });
window.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !$("carry").hidden) { closeCarry(); ev.stopPropagation(); ev.preventDefault(); } }, true);
$("recipePick").addEventListener("change", () => {
  carryUI.source = $("recipePick").value;
  if (!carryUI.source) carryUI.picked.delete(state.page);
  renderRecipePick(); renderCarryWhat(); renderCarryPages();
});
$("carryApply").addEventListener("click", applyCarry);
$("recipeSave").addEventListener("click", saveRecipe);
$("recipeName").addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); saveRecipe(); } });
$("recipeDelete").addEventListener("click", deleteRecipe);
$("carryFilter").addEventListener("input", filterCarryPages);
$("carryFilter").addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); $("carryAll").click(); } });
$("carryAll").addEventListener("click", () => {
  $("carryPages").querySelectorAll(".pagecard:not([hidden])").forEach((c) => {
    const n = +c.dataset.n;
    if (state.empty.has(n) || (!carryUI.source && n === state.page)) return;  // skip empty sheets and this one
    togglePick(c, true);
  });
  updateCarryFoot();
});
$("carryNone").addEventListener("click", () => { $("carryPages").querySelectorAll(".pagecard").forEach((c) => togglePick(c, false)); updateCarryFoot(); });
$("carryPages").addEventListener("click", updateCarryFoot);
$("carry").addEventListener("keydown", (ev) => ev.stopPropagation());  // keep the plan's shortcuts out of the dialog
