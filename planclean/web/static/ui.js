"use strict";
// daniclean UI helpers shared by every screen: quick tooltips, sections that fold away with an
// arrow, and tabs that hide the side panels.

// ---------- tooltips ----------
// The browser's own tooltip waits a second or more and never shows on some controls, so the
// page's title attributes are shown here instead, quickly. data-tip works the same way.
(() => {
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.appendChild(tip);
  let on = null, timer = 0;
  const hide = () => { clearTimeout(timer); on = null; tip.hidden = true; };
  function show(el) {
    tip.textContent = el.dataset.tip;
    tip.hidden = false;
    const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect(), pad = 8;
    let x = r.left + r.width / 2 - t.width / 2, y = r.bottom + 6;
    if (y + t.height > innerHeight - pad) y = r.top - t.height - 6;  // no room below: above
    x = Math.max(pad, Math.min(x, innerWidth - t.width - pad));
    tip.style.left = `${x}px`;
    tip.style.top = `${Math.max(pad, y)}px`;
  }
  document.addEventListener("mouseover", (ev) => {
    const el = ev.target.closest && ev.target.closest("[title], [data-tip]");
    if (el === on) return;
    hide();
    if (!el) return;
    if (el.hasAttribute("title")) {  // take it over, so the browser's doesn't show as well
      const t = el.getAttribute("title");
      el.removeAttribute("title");
      if (t) el.dataset.tip = t;
      if (t && !el.getAttribute("aria-label") && !el.textContent.trim()) el.setAttribute("aria-label", t);
    }
    if (!el.dataset.tip) return;
    on = el;
    timer = setTimeout(() => show(el), el.classList.contains("info") ? 0 : 300);
  });
  document.addEventListener("mousedown", hide, true);
  document.addEventListener("scroll", hide, true);
  document.addEventListener("keydown", hide, true);
  window.addEventListener("blur", hide);
})();

// ---------- folding sections ----------
// A section with data-sec="key" and a heading with class "fold" folds to its heading when the
// heading is clicked. What's folded is remembered in this browser.
const FOLD_KEY = "daniclean:folded";
const folded = (() => { try { return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) || "[]")); } catch { return new Set(); } })();
function foldClass(key) { return folded.has(key) ? " collapsed" : ""; }
function applyFolds(root = document) {
  root.querySelectorAll("[data-sec]").forEach((sec) => {
    const on = folded.has(sec.dataset.sec), h = sec.querySelector(".fold");
    sec.classList.toggle("collapsed", on);
    if (!h) return;
    h.setAttribute("aria-expanded", String(!on)); h.tabIndex = 0; h.setAttribute("role", "button");
    // the arrow is its own element: some designs decorate headings with ::before
    if (!h.querySelector(":scope > .caret")) h.insertAdjacentHTML("afterbegin", '<i class="caret" aria-hidden="true"></i>');
  });
}
function toggleFold(sec) {
  const key = sec.dataset.sec;
  if (folded.has(key)) folded.delete(key); else folded.add(key);
  try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch { /* quota */ }
  applyFolds(sec.parentNode || document);
}
document.addEventListener("click", (ev) => {
  const h = ev.target.closest(".fold");
  if (!h || ev.target.closest("input, select, button, a, label, .info")) return;  // the heading's own controls
  const sec = h.closest("[data-sec]");
  if (sec) toggleFold(sec);
});
document.addEventListener("keydown", (ev) => {
  if ((ev.key === "Enter" || ev.key === " ") && ev.target.classList && ev.target.classList.contains("fold")) {
    ev.preventDefault();
    const sec = ev.target.closest("[data-sec]");
    if (sec) toggleFold(sec);
  }
});
// sections drawn later (the 3D panel is redrawn often) get their folds as they appear
new MutationObserver(() => applyFolds()).observe(document.body, { childList: true, subtree: true });
applyFolds();

// ---------- hiding the side panels ----------
// A tab on the panel's inner edge hides it; the same tab, now at the window's edge, brings it back.
function panelTab(btn, target, cls, key, labels) {
  const set = (on) => {
    target.classList.toggle(cls, on);
    btn.textContent = on ? labels.open : labels.close;
    btn.dataset.tip = on ? labels.showTip : labels.hideTip;
    btn.setAttribute("aria-label", btn.dataset.tip);
    btn.setAttribute("aria-expanded", String(!on));
    try { localStorage.setItem(key, on ? "1" : ""); } catch { /* quota */ }
  };
  set(localStorage.getItem(key) === "1");
  btn.addEventListener("click", () => set(!target.classList.contains(cls)));
}
panelTab(document.getElementById("sidefold"), document.querySelector("main"), "side-folded", "daniclean:sidefolded",
  { open: "›", close: "‹", showTip: "Show the sidebar", hideTip: "Hide the sidebar" });
panelTab(document.getElementById("v3fold"), document.getElementById("view3d"), "panel-folded", "daniclean:v3folded",
  { open: "‹", close: "›", showTip: "Show the 3D panel", hideTip: "Hide the 3D panel" });
