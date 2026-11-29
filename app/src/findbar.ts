// Find in document. Ctrl+F widens the toolbar's search field to 420px; the
// page area doesn't shrink.
//
//   [🔍 query            3 / 17   ↑ ↓  Aa 単語  ×]
//
// Searches as you type, through the whole document in slices on the core
// thread. Every match is painted hl-blue, the current one marker yellow
// with an ink border. While it runs: "120 / 348ページを検索済み".
// F3 / Shift+F3 / Enter / Shift+Enter move; Esc closes. The highlights stay
// after closing until the reader next clicks the page.

import { tr } from "./i18n";
import { findCancel, findStart, FIND_MATCH_CASE, FIND_WHOLE_WORD, Hit, onFindSlice } from "./core";
import { icon } from "./icons";
import { DocView } from "./viewer";

const TYPE_DELAY_MS = 200;

const field = document.getElementById("search")!;
const input = field.querySelector("input")!;

const count = document.createElement("span");
count.className = "find-count numeric";
const prevBtn = button("chevronUp", tr("前を検索 (Shift+F3)"), () => step(-1));
const nextBtn = button("chevronDown", tr("次を検索 (F3)"), () => step(1));
const caseBtn = toggle("Aa", tr("大文字と小文字を区別"), () => (matchCase = !matchCase));
const wordBtn = toggle(tr("単語"), tr("単語単位"), () => (wholeWord = !wholeWord));
const closeBtn = button("dismiss", tr("閉じる (Esc)"), () => closeFind(true));
const extras = document.createElement("span");
extras.className = "find-extras";
extras.append(count, prevBtn, nextBtn, caseBtn, wordBtn, closeBtn);
field.append(extras);

let view: DocView | null = null;
let tag = 0; // of the search whose results we want
let hits: Hit[] = [];
let cur = -1;
let searchedTo = 0;
let done = true;
let matchCase = false;
let wholeWord = false;
let typeTimer = 0;
let lastQuery = "";

function button(name: "chevronUp" | "chevronDown" | "dismiss", title: string, run: () => void) {
  const b = document.createElement("button");
  b.className = "find-btn";
  b.title = title;
  b.ariaLabel = title;
  b.append(icon(name));
  b.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the field
  b.addEventListener("click", run);
  return b;
}

function toggle(label: string, title: string, flip: () => void) {
  const b = document.createElement("button");
  b.className = "find-btn find-toggle";
  b.textContent = label;
  b.title = title;
  b.ariaPressed = "false";
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", () => {
    flip();
    b.classList.toggle("on");
    b.ariaPressed = String(b.classList.contains("on"));
    restart();
  });
  return b;
}

function render() {
  const q = input.value;
  count.classList.remove("none");
  if (!q) {
    count.textContent = "";
  } else if (hits.length === 0 && done) {
    count.textContent = tr("見つかりません");
    count.classList.add("none");
  } else if (!done && view) {
    // "3 / 17+" while it's still looking, and how far it has got
    const n = hits.length > 0 ? `${cur + 1} / ${hits.length}  ` : "";
    count.textContent = tr("{0}{1} / {2}ページを検索済み", n, searchedTo, view.pageCount);
  } else {
    count.textContent = `${cur + 1} / ${hits.length}`;
  }
  prevBtn.disabled = hits.length === 0;
  nextBtn.disabled = hits.length === 0;
}

// first hit at or after the page being read
function firstFromHere(): number {
  const page = view?.currentPage ?? 1;
  const i = hits.findIndex((h) => h.p >= page);
  return i;
}

function restart() {
  clearTimeout(typeTimer);
  const q = input.value;
  hits = [];
  cur = -1;
  searchedTo = 0;
  view?.setHits([]);
  if (!view || q.trim() === "") {
    done = true;
    findCancel().catch(() => {});
    tag++;
    render();
    return;
  }
  done = false;
  render();
  const flags = (matchCase ? FIND_MATCH_CASE : 0) | (wholeWord ? FIND_WHOLE_WORD : 0);
  tag++;
  findStart(view.docId, q, flags, tag).catch(() => {});
  lastQuery = q;
}

onFindSlice((s) => {
  if (s.tag !== tag || !view) return;
  if (s.hits.length > 0) {
    hits = hits.concat(s.hits);
    view.setHits(hits);
    if (cur < 0) {
      const i = firstFromHere();
      if (i >= 0) {
        cur = i;
        view.setCurrentHit(cur);
      }
    }
  }
  searchedTo = s.page;
  done = s.done;
  // nothing after the current page: start from the top
  if (done && cur < 0 && hits.length > 0) {
    cur = 0;
    view.setCurrentHit(0);
  }
  render();
});

function step(d: 1 | -1) {
  if (!view || hits.length === 0) return;
  cur = cur < 0 ? (d > 0 ? 0 : hits.length - 1) : (cur + d + hits.length) % hits.length;
  view.setCurrentHit(cur);
  render();
}

input.addEventListener("input", () => {
  clearTimeout(typeTimer);
  typeTimer = window.setTimeout(restart, TYPE_DELAY_MS);
});
input.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "Enter") {
    e.preventDefault();
    // a changed query searches at once; otherwise move to the next hit
    if (input.value !== lastQuery) restart();
    else step(e.shiftKey ? -1 : 1);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeFind(true);
  }
});
input.addEventListener("focus", () => field.classList.add("open"));

export function openFind(v: DocView, initial?: string) {
  if (view !== v) {
    view = v;
    restart();
  }
  field.classList.add("open");
  if (initial) {
    input.value = initial;
    restart();
  }
  input.focus();
  input.select();
}

export function findNext(d: 1 | -1) {
  if (hits.length === 0 && input.value) {
    restart();
    return;
  }
  step(d);
}

// closes the field; the highlights stay until the page is clicked
export function closeFind(refocus: boolean) {
  field.classList.remove("open");
  input.blur();
  if (refocus) view?.el.focus();
}

// the page was clicked, or the document changed: drop the highlights
export function clearFind() {
  view?.setHits([]);
  hits = [];
  cur = -1;
  render();
}

// the active document changed
export function setFindView(v: DocView | null) {
  if (v === view) return;
  view?.setHits([]);
  view = v;
  if (v && field.classList.contains("open") && input.value) restart();
  else {
    hits = [];
    cur = -1;
    render();
  }
}

export function findIsOpen() {
  return field.classList.contains("open");
}
