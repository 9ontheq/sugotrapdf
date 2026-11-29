// Sidebar: 目次 / サムネイル / 注釈, switched by an underlined segment row.
// "Where you are" (current chapter, current page) is marked in marker yellow,
// the one place besides selections that color appears.

import { tr } from "./i18n";
import { signatures, VERDICT_NAMES, type SigInfo } from "./certSign";
import { DocView } from "./viewer";
import { Bookmark, bookmarks, docProps, fileStamp, getToc, TocNode } from "./core";
import { showMenu } from "./menu";
import { renderAnnotPanel } from "./annots";
import { askAboutSelection, renderAiPanel } from "./ai";
import { onSettingsChange } from "./settings";
import { icon } from "./icons";
import { requestTile, TileTicket } from "./tilequeue";

export type Panel = "toc" | "thumbs" | "marks" | "annots" | "info" | "ai";

let PANELS: [Panel, string][] = [
  ["toc", tr("目次|tab")],
  ["thumbs", tr("ページ|tab")],
  ["marks", tr("しおり|tab")],
  ["annots", tr("注釈|tab")],
  ["info", tr("情報|tab")],
  ["ai", "AI"],
];
const THUMB_CSS_W = 96;
const THUMB_PRIO = 5e7; // after every page-view tile
const USER_SCROLL_MS = 1500; // don't follow the page while the reader scrolls the sidebar
const TOC_INDENT = 16;

interface TocRow {
  el: HTMLElement;
  page: number;
  // the nearest row above it that's showing when its parents are closed
  parent: TocRow | null;
  kids: HTMLElement | null; // its children's box, when it has children
}

// per-document sidebar state, kept while its tab lives
interface DocPanels {
  view: DocView;
  toc: TocNode[] | null; // null until loaded
  tocRows: TocRow[];
  tocEl: HTMLElement;
  thumbsEl: HTMLElement;
  thumbTickets: TileTicket[];
  thumbObs: IntersectionObserver | null;
  marks: Bookmark[] | null; // null until loaded
  editing: number; // id of the bookmark whose name is being edited, 0: none
}

const root = document.getElementById("side-inner")!;
const seg = document.createElement("div");
seg.className = "seg";
seg.role = "tablist";
const body = document.createElement("div");
body.className = "side-body";
root.append(seg, body);

let panel: Panel = "toc";
let current: DocPanels | null = null;
const perDoc = new Map<DocView, DocPanels>();
let userScrolledAt = 0;

body.addEventListener("wheel", () => (userScrolledAt = performance.now()), { passive: true });
body.addEventListener("pointerdown", () => (userScrolledAt = performance.now()));

// an attachment in the TOC was clicked ("open") or asked to be saved
let onAttachment: (view: DocView, no: number, name: string, how: "open" | "save") => void = () => {};
export function setAttachmentHandler(f: typeof onAttachment) {
  onAttachment = f;
}

export let onPanelChange: (p: Panel) => void = () => {};
export function setPanelChangeHandler(fn: (p: Panel) => void) {
  onPanelChange = fn;
}

function renderSeg() {
  seg.replaceChildren(
    ...PANELS.map(([id, label]) => {
      const b = document.createElement("button");
      b.role = "tab";
      b.textContent = label;
      b.className = id === panel ? "on" : "";
      b.ariaSelected = String(id === panel);
      b.addEventListener("click", () => setPanel(id));
      return b;
    }),
  );
}

export function setPanel(p: Panel) {
  panel = p;
  renderSeg();
  renderBody();
  onPanelChange(p);
}

export function getPanel() {
  return panel;
}

function state(view: DocView): DocPanels {
  let s = perDoc.get(view);
  if (s) return s;

  s = {
    view,
    toc: null,
    tocRows: [],
    marks: null,
    editing: 0,
    tocEl: document.createElement("div"),
    thumbsEl: document.createElement("div"),
    thumbTickets: [],
    thumbObs: null,
  };
  s.tocEl.className = "toc";
  s.thumbsEl.className = "thumbs";
  perDoc.set(view, s);

  const st = s;
  getToc(view.info.id)
    .then((toc) => {
      st.toc = toc;
      buildToc(st);
      if (current === st) renderBody();
    })
    .catch(() => {
      st.toc = [];
      buildToc(st);
    });
  buildThumbs(st);
  return s;
}

// ---- TOC ----

function buildToc(s: DocPanels) {
  s.tocRows = [];
  const walk = (nodes: TocNode[], depth: number, parent: TocRow | null, into: HTMLElement) => {
    for (const n of nodes) {
      const row = document.createElement("div");
      row.className = "toc-row";
      row.tabIndex = -1;
      row.role = "treeitem";
      row.style.paddingLeft = `${4 + depth * TOC_INDENT}px`;
      // the arrow: a button of its own, so clicking the title still jumps
      const arrow = document.createElement("button");
      arrow.className = "toc-arrow";
      arrow.tabIndex = -1;
      const t = document.createElement("span");
      t.className = "toc-title";
      t.textContent = n.t;
      // the whole title on hover, only when it's cut off
      t.addEventListener("mouseenter", () => (t.title = t.scrollWidth > t.clientWidth ? n.t : ""));
      row.append(arrow, t);
      if (n.p > 0) {
        const pg = document.createElement("span");
        pg.className = "toc-page numeric";
        pg.textContent = String(n.p);
        row.append(pg);
      }
      const me: TocRow = { el: row, page: n.p, parent, kids: null };
      if (n.p > 0) s.tocRows.push(me);
      into.append(row);
      if (n.c.length > 0) {
        const kids = document.createElement("div");
        kids.role = "group";
        me.kids = kids;
        // closed unless the document opens it, or it's the only top entry
        setOpen(me, n.o === 1 || (depth === 0 && nodes.length === 1));
        arrow.append(icon("chevronDown"));
        arrow.ariaLabel = tr("開く / 閉じる");
        arrow.addEventListener("click", (e) => {
          e.stopPropagation();
          setOpen(me, kids.hidden);
          markToc(s);
        });
        into.append(kids);
        walk(n.c, depth + 1, me, kids);
      } else {
        arrow.classList.add("leaf");
      }
      const go = () => {
        if (n.a >= 0) return onAttachment(s.view, n.a, n.t, "open");
        if (n.p <= 0) return;
        // to the heading itself when the document says where it is
        const h = s.view.info.pages[n.p - 1]?.[1] ?? 0;
        s.view.navigateToSpot(n.p, n.y > 0 && h > 0 ? n.y / h : 0);
      };
      row.addEventListener("click", go);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter") go();
        else if (e.key === "ArrowRight" && me.kids?.hidden) setOpen(me, true);
        else if (e.key === "ArrowLeft") {
          if (me.kids && !me.kids.hidden) setOpen(me, false);
          else me.parent?.el.focus();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") moveFocus(s, row, e.key === "ArrowDown" ? 1 : -1);
        else return;
        e.preventDefault();
        e.stopPropagation();
        markToc(s);
      });
      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (n.a >= 0) {
          showMenu({ x: e.clientX, y: e.clientY }, [
            { label: tr("開く"), run: () => onAttachment(s.view, n.a, n.t, "open") },
            { label: tr("名前を付けて保存…"), icon: "copy", run: () => onAttachment(s.view, n.a, n.t, "save") },
          ]);
          return;
        }
        tocMenu(s, me, e.clientX, e.clientY);
      });
      if (n.a >= 0) {
        row.classList.add("attachment");
        row.title = tr("クリックで開く、右クリックで保存");
      }
    }
  };
  const root = document.createElement("div");
  root.role = "tree";
  walk(s.toc ?? [], 0, null, root);

  if (root.childElementCount === 0) {
    const empty = document.createElement("p");
    empty.className = "side-empty";
    empty.textContent = tr("この文書には目次がありません");
    s.tocEl.replaceChildren(empty);
    return;
  }
  s.tocEl.replaceChildren(root);
}

function setOpen(r: TocRow, open: boolean) {
  if (!r.kids) return;
  r.kids.hidden = !open;
  r.el.classList.toggle("open", open);
  r.el.ariaExpanded = String(open);
}

function allTocRows(s: DocPanels): TocRow[] {
  return s.tocRows;
}

// every entry with children (including those without a page)
function eachParent(s: DocPanels, f: (kids: HTMLElement, row: HTMLElement) => void) {
  for (const kids of s.tocEl.querySelectorAll<HTMLElement>("[role=group]")) {
    const row = kids.previousElementSibling as HTMLElement;
    f(kids, row);
  }
}

function openAll(s: DocPanels, open: boolean) {
  eachParent(s, (kids, row) => {
    kids.hidden = !open;
    row.classList.toggle("open", open);
    row.ariaExpanded = String(open);
  });
  markToc(s);
}

// opens the parents of the current chapter
function openToCurrent(s: DocPanels) {
  const cur = currentRow(s);
  for (let p = cur?.parent; p; p = p.parent) setOpen(p, true);
  markToc(s);
}

// every TOC entry's page, in order, for next / previous chapter
export function chapterPages(view: DocView): number[] {
  const s = perDoc.get(view);
  return [...new Set((s?.tocRows ?? []).map((r) => r.page))].sort((a, b) => a - b);
}

// for the palette: on the active document's TOC
export function tocExpand(view: DocView, how: "all" | "none" | "current") {
  const s = perDoc.get(view);
  if (!s) return;
  if (how === "current") openToCurrent(s);
  else openAll(s, how === "all");
}

function tocMenu(s: DocPanels, r: TocRow, x: number, y: number) {
  showMenu({ x, y }, [
    ...(r.kids
      ? [
          {
            label: r.kids.hidden ? tr("開く|toc") : tr("閉じる|toc"),
            note: r.kids.hidden ? "→" : "←",
            run: () => setOpen(r, r.kids!.hidden),
          },
        ]
      : []),
    { label: tr("すべて開く"), run: () => openAll(s, true) },
    { label: tr("すべて閉じる"), run: () => openAll(s, false) },
    { label: tr("今の章まで開く"), run: () => openToCurrent(s) },
  ]);
}

// the next / previous row that's showing
function moveFocus(s: DocPanels, from: HTMLElement, d: 1 | -1) {
  const rows = [...s.tocEl.querySelectorAll<HTMLElement>(".toc-row")].filter((r) => r.offsetParent !== null);
  const i = rows.indexOf(from);
  rows[i + d]?.focus();
}

// current chapter: the last entry (in document order) starting at or before the page
function currentRow(s: DocPanels): TocRow | null {
  const page = s.view.currentPage;
  let cur: TocRow | null = null;
  for (const r of allTocRows(s)) {
    if (r.page <= page && (!cur || r.page >= cur.page)) cur = r;
  }
  return cur;
}

// marked: the current chapter, or the nearest of its parents that shows
function markToc(s: DocPanels) {
  let cur = currentRow(s);
  const hidden = (r: TocRow) => {
    for (let p = r.parent; p; p = p.parent) if (p.kids?.hidden) return true;
    return false;
  };
  while (cur && hidden(cur)) cur = cur.parent;
  for (const r of s.tocRows) {
    const on = r === cur;
    if (on && !r.el.classList.contains("cur")) followInSidebar(r.el);
    r.el.classList.toggle("cur", on);
  }
  // a parent without a page of its own can be the one marked too
  for (const row of s.tocEl.querySelectorAll<HTMLElement>(".toc-row.cur")) {
    if (!cur || row !== cur.el) row.classList.remove("cur");
  }
}

// ---- thumbnails ----

function buildThumbs(s: DocPanels) {
  const dpr = window.devicePixelRatio || 1;
  s.thumbObs = new IntersectionObserver(
    (items) => {
      for (const it of items) {
        if (!it.isIntersecting) continue;
        const el = it.target as HTMLElement;
        s.thumbObs!.unobserve(el);
        const i = Number(el.dataset.page) - 1;
        const [w, h] = s.view.info.pages[i];
        const zoom = (THUMB_CSS_W * dpr) / w;
        const t = requestTile({ doc: s.view.info.id, page: i + 1, zoom, x: 0, y: 0, w, h, rot: 0 }, THUMB_PRIO + i);
        s.thumbTickets.push(t);
        t.done.then((bmp) => {
          if (!bmp) return;
          const c = document.createElement("canvas");
          c.width = bmp.width;
          c.height = bmp.height;
          c.getContext("2d")!.drawImage(bmp, 0, 0);
          bmp.close();
          el.querySelector(".thumb-paper")!.replaceChildren(c);
        });
      }
    },
    { root: body, rootMargin: "300px 0px" },
  );

  s.view.info.pages.forEach(([w, h], i) => {
    const item = document.createElement("button");
    item.className = "thumb";
    item.dataset.page = String(i + 1);
    item.title = tr("{0}ページ", i + 1);
    // the paper frame shows at once; the render fills it later
    const paper = document.createElement("div");
    paper.className = "thumb-paper";
    paper.style.aspectRatio = `${w} / ${h}`;
    const n = document.createElement("span");
    n.className = "thumb-n numeric";
    n.textContent = String(i + 1);
    item.append(paper, n);
    item.addEventListener("click", () => s.view.navigateTo(i + 1));
    s.thumbsEl.append(item);
    s.thumbObs!.observe(item);
  });
}

function markThumb(s: DocPanels) {
  const page = String(s.view.currentPage);
  for (const el of s.thumbsEl.children as HTMLCollectionOf<HTMLElement>) {
    const on = el.dataset.page === page;
    if (on && !el.classList.contains("cur")) followInSidebar(el);
    el.classList.toggle("cur", on);
  }
}

// keep the current item in view, unless the reader is scrolling the sidebar
function followInSidebar(el: HTMLElement) {
  if (performance.now() - userScrolledAt < USER_SCROLL_MS) return;
  requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));
}

// ---- 情報: file and document properties ----

// the engine's property names, in the order shown; the rest are left out
const PROP_LABELS: [string, string][] = [
  ["title", tr("タイトル")],
  ["author", tr("作成者")],
  ["subject", tr("件名")],
  ["keywords", tr("キーワード")],
  ["creationDate", tr("作成日")],
  ["modDate", tr("更新日")],
  ["creatorApp", tr("作成アプリ")],
  ["pdfProducer", tr("PDF 変換")],
  ["pdfVersion", tr("PDF のバージョン")],
  ["pdfFileStructure", tr("構造")],
  ["encryption", tr("暗号化")],
  ["copyright", tr("著作権")],
  ["unsupportedFeatures", tr("未対応の機能")],
  ["fontList", tr("フォント")],
];

// "D:20260217025405-08'00'" -> "2026年2月17日 2:54"; other text as is
function pdfDate(v: string): string {
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(v);
  if (!m) return v;
  const [, y, mo = "01", d = "01", h, mi] = m;
  const date = tr("{0}年{1}月{2}日", +y, +mo, +d);
  return h ? `${date} ${+h}:${mi ?? "00"}` : date;
}

function bytesText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function renderInfo(s: DocPanels) {
  const info = s.view.info;
  const [props, stamp] = await Promise.all([docProps(info.id).catch(() => []), fileStamp(info.path)]);
  if (current !== s || panel !== "info") return;

  const rows: [string, string][] = [];
  const path = info.path;
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  rows.push([tr("ファイル名"), path.slice(cut + 1)]);
  rows.push([tr("場所"), path.slice(0, Math.max(cut, 0))]);
  if (stamp) rows.push([tr("サイズ"), bytesText(stamp[1])]);
  rows.push([tr("ページ数"), info.pages.length.toLocaleString()]);
  const [w, h] = info.pages[s.view.currentPage - 1];
  rows.push([tr("ページサイズ"), `${Math.round((w / 72) * 25.4)} × ${Math.round((h / 72) * 25.4)} mm`]);

  const byKey = new Map(props.map((p) => [p.k, p.v]));
  for (const [k, label] of PROP_LABELS) {
    const v = byKey.get(k);
    if (!v) continue;
    const shown = k.endsWith("Date") ? pdfDate(v) : k === "encryption" && v === "None" ? tr("なし") : v;
    rows.push([label, shown]);
  }

  const dl = document.createElement("dl");
  dl.className = "props";
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    dl.append(dt, dd);
  }
  const sigs = /\.pdf$/i.test(path) ? (await signatures(info.id)).filter((x) => !x.ts) : [];
  if (current !== s || panel !== "info") return;
  body.replaceChildren(...(sigs.length ? [sigList(s.view, sigs)] : []), dl);
}

// 電子署名: who signed, whether it holds, and why
function sigList(view: DocView, sigs: SigInfo[]): HTMLElement {
  const box = document.createElement("section");
  box.className = "sig-list";
  const h = document.createElement("h3");
  h.className = "sig-head caption";
  h.textContent = tr("電子署名");
  box.append(h);
  for (const x of sigs) {
    const item = document.createElement("div");
    item.className = "sig-item";
    item.dataset.verdict = x.verdict;
    const who = document.createElement("div");
    who.className = "sig-who";
    who.textContent = x.signer || tr("（名前なし）");
    const state = document.createElement("div");
    state.className = "sig-state caption";
    state.textContent = x.page ? tr("{0}・{1} ページ", VERDICT_NAMES[x.verdict], x.page) : VERDICT_NAMES[x.verdict];
    item.append(who, state);
    const why = localizeSigText([x.status, x.details].filter(Boolean).join("\n"));
    if (why) {
      const d = document.createElement("div");
      d.className = "sig-why caption";
      d.textContent = why;
      item.append(d);
    }
    if (x.page) {
      item.classList.add("link");
      item.addEventListener("click", () => view.navigateTo(x.page));
    }
    box.append(item);
  }
  return box;
}

function localizeSigText(raw: string): string {
  if (!raw) return "";
  const map: [RegExp, string][] = [
    [/^Valid signature\.?$/i, tr("有効な署名です")],
    [
      /^Invalid: the signed part of the document doesn't match the signature\.?$/i,
      tr("無効：署名後に文書が変更されています"),
    ],
    [/^User certificate:$/i, tr("ユーザー証明書:")],
    [/^(\s*)Signed by:\s*(.*)$/i, `$1${tr("署名者:")} $2`],
    [/^(\s*)Signature time:\s*(.*)$/i, `$1${tr("署名日時:")} $2`],
    [/^(\s*)Certificate issued by:\s*(.*)$/i, `$1${tr("発行元:")} $2`],
    [/^(\s*)The time and date displayed is from the user device\.?$/i, `$1${tr("日時は端末の時計による")}`],
    [/^(\s*)The signature was validated as of the current time\.?$/i, `$1${tr("現在時刻で検証")}`],
    [/^unable to get local issuer certificate$/i, tr("発行元の証明書を確認できませんでした")],
    [/^self-?signed certificate$/i, tr("自己署名証明書です")],
    [/^certificate has expired$/i, tr("証明書の有効期限が切れています")],
  ];
  return raw
    .split("\n")
    .map((line) => {
      for (const [re, rep] of map) {
        if (re.test(line)) return line.replace(re, rep);
      }
      return line;
    })
    .join("\n");
}

// ---- しおり ----

async function renderMarks(s: DocPanels) {
  if (!s.marks) s.marks = await bookmarks.list(s.view.info.path);
  if (current !== s || panel !== "marks") return;

  const add = document.createElement("button");
  add.className = "mark-add";
  add.append(icon("bookmarkAdd"), tr("しおりを付ける"));
  const key = document.createElement("span");
  key.className = "caption";
  key.textContent = "Ctrl+B";
  add.append(key);
  add.addEventListener("click", () => addBookmark(s.view));

  if (s.marks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "side-empty";
    empty.textContent = tr("しおりはまだありません");
    body.replaceChildren(add, empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "marks";
  for (const b of s.marks) list.append(markRow(s, b));
  body.replaceChildren(add, list);
  markMarks(s);
}

function markRow(s: DocPanels, b: Bookmark): HTMLElement {
  const row = document.createElement("div");
  row.className = "mark";
  row.dataset.id = String(b.id);
  row.tabIndex = 0;

  const pg = document.createElement("span");
  pg.className = "mark-page numeric";
  pg.textContent = String(b.page);
  const text = document.createElement("div");
  text.className = "mark-text";

  if (s.editing === b.id) {
    // inline: name, then note; Enter saves, Esc keeps what was there
    const name = document.createElement("input");
    name.className = "field mark-input";
    name.value = b.name;
    name.ariaLabel = tr("しおりの名前");
    const note = document.createElement("textarea");
    note.className = "field mark-note-input";
    note.value = b.note;
    note.placeholder = tr("メモ（任意）");
    note.rows = 2;
    note.ariaLabel = tr("メモ");
    const done = (keep: boolean) => {
      if (s.editing !== b.id) return;
      s.editing = 0;
      if (keep && (name.value !== b.name || note.value !== b.note)) {
        b.name = name.value.trim() || b.name;
        b.note = note.value.trim();
        bookmarks.edit(b.id, b.name, b.note).catch(() => {});
      }
      renderBody();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(false);
      } else if (e.key === "Enter" && (e.target === name || e.ctrlKey)) {
        e.preventDefault();
        done(true);
      }
    };
    name.addEventListener("keydown", onKey);
    note.addEventListener("keydown", onKey);
    text.addEventListener("focusout", (e) => {
      if (!text.contains(e.relatedTarget as Node)) done(true);
    });
    text.append(name, note);
    row.append(pg, text);
    requestAnimationFrame(() => {
      name.focus();
      name.select();
    });
    return row;
  }

  const name = document.createElement("div");
  name.className = "mark-name";
  name.textContent = b.name;
  text.append(name);
  if (b.note) {
    const note = document.createElement("div");
    note.className = "mark-note";
    note.textContent = b.note;
    text.append(note);
  }
  row.append(pg, text);

  const edit = () => {
    s.editing = b.id;
    renderBody();
  };
  const remove = () => {
    bookmarks.remove(b.id).catch(() => {});
    s.marks = (s.marks ?? []).filter((x) => x.id !== b.id);
    renderBody();
  };
  row.addEventListener("click", () => s.view.navigateToSpot(b.page, b.y));
  row.addEventListener("dblclick", edit);
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter") s.view.navigateToSpot(b.page, b.y);
    else if (e.key === "F2") edit();
    else if (e.key === "Delete") remove();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  row.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showMenu({ x: e.clientX, y: e.clientY }, [
      { label: tr("名前とメモを編集"), note: "F2", run: edit },
      "separator",
      { label: tr("削除"), icon: "delete", note: "Delete", run: remove },
    ]);
  });
  return row;
}

// "where you are": the last bookmark at or before the reading spot
function markMarks(s: DocPanels) {
  if (!s.marks) return;
  const here = s.view.spot;
  let cur: Bookmark | null = null;
  for (const b of s.marks) if (b.page + b.y <= here.page + here.y + 0.01) cur = b;
  for (const el of body.querySelectorAll<HTMLElement>(".mark")) {
    const on = cur !== null && el.dataset.id === String(cur.id) && cur.page === here.page;
    if (on && !el.classList.contains("cur")) followInSidebar(el);
    el.classList.toggle("cur", on);
  }
}

// ---- panel body ----

function renderBody() {
  if (!current) {
    body.replaceChildren();
    return;
  }
  if (panel === "toc") {
    body.replaceChildren(current.tocEl);
    markToc(current);
  } else if (panel === "thumbs") {
    body.replaceChildren(current.thumbsEl);
    markThumb(current);
  } else if (panel === "info") {
    renderInfo(current);
  } else if (panel === "marks") {
    renderMarks(current);
  } else if (panel === "ai") {
    renderAiPanel(body, current.view, renderBody);
  } else {
    renderAnnotPanel(body, current.view, renderBody);
  }
}

// the AI panel follows the connection chosen in settings
onSettingsChange(() => {
  if (panel === "ai") renderBody();
});

// ---- API for main ----

// a panel turned off by policy.json
export function hidePanel(p: Panel) {
  PANELS = PANELS.filter(([id]) => id !== p);
  if (panel === p) setPanel("toc");
  else renderSeg();
}

// the AI panel, with a question about the selection started
export function askAi(view: DocView, text: string) {
  setPanel("ai");
  askAboutSelection(view, text, renderBody);
}

export function showDoc(view: DocView | null) {
  current = view ? state(view) : null;
  renderSeg();
  renderBody();
}

// the current page changed
export function syncSidebar() {
  if (!current) return;
  if (panel === "toc") markToc(current);
  if (panel === "thumbs") markThumb(current);
  if (panel === "marks") markMarks(current);
}

// the annotations changed: the 注釈 panel shows them again
export function refreshAnnotPanel() {
  if (current && panel === "annots") renderBody();
}

// ---- bookmarks (しおり) for main ----

// the chapter a page is in, for naming a new bookmark: "2.3 キャッシュ"
export function chapterAt(view: DocView, page: number): string {
  const s = perDoc.get(view);
  let best: TocNode | null = null;
  const walk = (nodes: TocNode[]) => {
    for (const n of nodes) {
      if (n.p > 0 && n.p <= page && (!best || n.p >= best.p)) best = n;
      walk(n.c);
    }
  };
  walk(s?.toc ?? []);
  return (best as TocNode | null)?.t ?? "";
}

// adds a bookmark where reading is and shows it, name ready to edit
export async function addBookmark(view: DocView) {
  const s = state(view);
  const { page, y } = view.spot;
  const name = chapterAt(view, page) || tr("{0}ページ", page);
  const id = await bookmarks.add({ path: view.info.path, page, y, name, note: "" });
  s.marks = await bookmarks.list(view.info.path);
  s.editing = id;
  setPanel("marks");
}

// the next / previous bookmark after the reading spot (wrapping around)
export async function stepBookmark(view: DocView, d: 1 | -1) {
  const s = state(view);
  if (!s.marks) s.marks = await bookmarks.list(view.info.path);
  const list = s.marks;
  if (list.length === 0) return false;
  const here = view.spot;
  const pos = (b: Bookmark) => b.page + b.y;
  const cur = here.page + here.y;
  const EPS = 0.01;
  const next =
    d > 0
      ? (list.find((b) => pos(b) > cur + EPS) ?? list[0])
      : ([...list].reverse().find((b) => pos(b) < cur - EPS) ?? list[list.length - 1]);
  view.navigateToSpot(next.page, next.y);
  return true;
}

export function forgetDoc(view: DocView) {
  const s = perDoc.get(view);
  if (!s) return;
  s.thumbObs?.disconnect();
  s.thumbTickets.forEach((t) => t.cancel());
  perDoc.delete(view);
  if (current === s) current = null;
}
