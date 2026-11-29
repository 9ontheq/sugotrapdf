// Annotations: the document's list, the operations on it, and the sidebar's
// 注釈 panel.
//
//   selection --A / U / right-click color--> markup ─┐
//   tool (note, box, shape, ink) --drag-->  create ──┼─> engine ─> list again
//   panel / page click --> select --> color, memo, delete ┘    └─> re-render changed pages
//
// Ctrl+Z / Ctrl+Shift+Z undo and redo in the engine's journal; the tab shows
// unsaved changes until Ctrl+Shift+S (or Ctrl+S, save as) writes them.

import { tr } from "./i18n";
import { Annot, AnnotKind, annots } from "./core";
import { showMenu } from "./menu";
import type { DocView, Tool } from "./viewer";

// the highlight colors (design system hl-*), with names: color is never
// the only way to tell them apart
export const COLORS: { name: string; hex: string }[] = [
  { name: tr("黄"), hex: "#ffd43b" },
  { name: tr("緑"), hex: "#9be39b" },
  { name: tr("青"), hex: "#9ccff5" },
  { name: tr("ピンク"), hex: "#f5a9c8" },
];
// shapes, text boxes and ink: legible on paper
export const INK_COLORS: { name: string; hex: string }[] = [
  { name: tr("赤"), hex: "#d1242f" },
  { name: tr("青"), hex: "#1f6feb" },
  { name: tr("緑"), hex: "#1a7f37" },
  { name: tr("黒"), hex: "#1b1e24" },
];

export const KIND_NAMES: Record<string, string> = {
  highlight: tr("ハイライト"),
  underline: tr("下線"),
  strikeout: tr("取り消し線"),
  squiggly: tr("波線"),
  text: tr("メモ"),
  freetext: tr("テキスト"),
  square: tr("四角"),
  circle: tr("円"),
  line: tr("線"),
  ink: tr("手書き"),
  redact: tr("墨消し（未適用）"),
  stamp: tr("スタンプ"),
  polygon: tr("多角形"),
  polyline: tr("折れ線"),
  caret: tr("挿入記号"),
  attachment: tr("添付ファイル"),
};

export const TOOL_NAMES: Record<Tool, string> = {
  note: tr("メモ"),
  freetext: tr("テキストボックス"),
  square: tr("四角"),
  circle: tr("円"),
  line: tr("線"),
  ink: tr("手書き"),
  redact: tr("墨消しの範囲"),
  stamp: tr("スタンプ"),
  sign: tr("署名"),
  polygon: tr("多角形"),
  polyline: tr("折れ線"),
  caret: tr("挿入記号"),
  measure: tr("計測"),
  snip: tr("範囲を画像に"),
  certsign: tr("電子署名"),
};

// stamps mupdf draws (the words on them are its own, in English)
export const STAMPS: { icon: string; name: string }[] = [
  { icon: "Approved", name: tr("承認") },
  { icon: "NotApproved", name: tr("不承認") },
  { icon: "Draft", name: tr("下書き") },
  { icon: "Final", name: tr("最終版") },
  { icon: "Confidential", name: tr("社外秘") },
  { icon: "ForComment", name: tr("確認用|stamp") },
  { icon: "ForPublicRelease", name: tr("公開用") },
  { icon: "Expired", name: tr("期限切れ") },
];

export function colorName(hex: string) {
  const h = hex.toLowerCase();
  return [...COLORS, ...INK_COLORS].find((c) => c.hex === h)?.name ?? hex;
}

interface DocAnnots {
  view: DocView;
  supported: boolean;
  list: Annot[];
  dirty: boolean;
  editing: number; // annotation whose memo is open, 0: none
}

const perDoc = new Map<DocView, DocAnnots>();
let onChange: (view: DocView) => void = () => {};
// panel order: by page, or newest first
let order: "page" | "added" = "page";

export function setAnnotChangeHandler(fn: (view: DocView) => void) {
  onChange = fn;
}

export function annotState(view: DocView): DocAnnots | undefined {
  return perDoc.get(view);
}

export function isDirty(view: DocView) {
  return perDoc.get(view)?.dirty ?? false;
}

export function supportsAnnots(view: DocView) {
  return perDoc.get(view)?.supported ?? false;
}

// a document opened: learn whether it takes annotations and what it has
export async function loadAnnots(view: DocView) {
  const id = view.info.id;
  const s: DocAnnots = { view, supported: false, list: [], dirty: false, editing: 0 };
  perDoc.set(view, s);
  s.supported = await annots.supported(id).catch(() => false);
  if (!s.supported) return;
  s.list = await annots.list(id).catch(() => []);
  view.setAnnots(s.list);
  onChange(view);
}

export function forgetAnnots(view: DocView) {
  perDoc.delete(view);
}

// a change made elsewhere (form fields): re-render pages, update dirty state
export function changed(view: DocView, pages: number[]) {
  return refresh(view, pages);
}

// after any change: list again, re-render the pages whose annotations moved
async function refresh(view: DocView, alsoPages: number[] = []) {
  const s = perDoc.get(view);
  if (!s) return;
  const before = new Map(s.list.map((a) => [a.id, a]));
  s.list = await annots.list(view.info.id).catch(() => s.list);
  s.dirty = await annots.dirty(view.info.id).catch(() => true);
  const pages = new Set(alsoPages);
  const after = new Map(s.list.map((a) => [a.id, a]));
  for (const [id, a] of before) {
    const b = after.get(id);
    if (!b || JSON.stringify(a) !== JSON.stringify(b)) pages.add(a.p);
  }
  for (const [id, b] of after) if (!before.has(id)) pages.add(b.p);
  view.setAnnots(s.list);
  view.refreshPages(pages);
  onChange(view);
}

// ---- operations ----

// marks up the text selection; false when there's no selection
export async function markup(view: DocView, kind: AnnotKind, color: string) {
  if (!supportsAnnots(view) || !view.hasSelection) return false;
  const ok = await annots.markup(view.info.id, kind, color).catch(() => false);
  view.clearSelection();
  await refresh(view);
  return ok;
}

export async function create(
  view: DocView,
  kind: AnnotKind,
  page: number,
  rect: [number, number, number, number],
  color: string,
  extra: { text?: string; counts?: number[]; pts?: number[] } = {},
) {
  const ok = await annots.create(view.info.id, kind, page, rect, color, extra).catch(() => false);
  await refresh(view, [page]);
  if (!ok) return null;
  // the new one: the newest on that page (opaque monotonic id)
  const s = perDoc.get(view);
  if (!s) return null;
  const mine = s.list.filter((a) => a.p === page).sort((a, b) => b.id - a.id);
  return s.list.find((a) => a.p === page && a.type === (kind === "text" ? "text" : kind)) ? (mine[0] ?? null) : null;
}

// an image (the signature) filling rect
export async function createImage(view: DocView, page: number, rect: [number, number, number, number], data: number[]) {
  const ok = await annots.createImage(view.info.id, page, rect, data).catch(() => false);
  await refresh(view, [page]);
  return ok;
}

export async function setColor(view: DocView, a: Annot, color: string) {
  await annots.update(view.info.id, a.id, { color }).catch(() => false);
  await refresh(view, [a.p]);
}

export async function setText(view: DocView, a: Annot, text: string) {
  await annots.update(view.info.id, a.id, { text }).catch(() => false);
  await refresh(view, [a.p]);
}

// moves or resizes to rect (its /Rect)
export async function setRect(view: DocView, a: Annot, rect: [number, number, number, number]) {
  await annots.setRect(view.info.id, a.id, rect).catch(() => false);
  await refresh(view, [a.p]);
}

export async function remove(view: DocView, a: Annot) {
  await annots.remove(view.info.id, a.id).catch(() => false);
  if (view.selectedAnnot?.id === a.id) view.selectAnnot(null);
  await refresh(view, [a.p]);
}

export function hasRedactions(view: DocView) {
  return (perDoc.get(view)?.list ?? []).some((a) => a.type === "redact");
}

// removes what's under the redaction marks; undoable until saved
export async function applyRedactions(view: DocView) {
  const s = perDoc.get(view);
  const pages = s ? [...new Set(s.list.filter((a) => a.type === "redact").map((a) => a.p))] : [];
  const ok = await annots.applyRedactions(view.info.id).catch(() => false);
  await refresh(view, pages);
  return ok;
}

export async function undo(view: DocView, redo: boolean) {
  const ok = await annots.undo(view.info.id, redo).catch(() => false);
  await refresh(view);
  return ok;
}

// writes the changes; rejects with the reason
export async function save(view: DocView, path: string) {
  await annots.save(view.info.id, path);
  await refresh(view);
}

// ---- the 注釈 panel ----

function excerpt(a: Annot) {
  return a.text.replace(/\s+/g, " ").trim();
}

export function renderAnnotPanel(body: HTMLElement, view: DocView, rerender: () => void) {
  const s = perDoc.get(view);
  if (!s || !s.supported) {
    body.replaceChildren(empty(tr("この形式には注釈を付けられません（PDF のみ）")));
    return;
  }
  if (s.list.length === 0) {
    body.replaceChildren(empty(tr("テキストを選んで右クリックでハイライト")));
    return;
  }

  const head = document.createElement("div");
  head.className = "filter caption";
  const count = document.createElement("span");
  count.textContent = tr("{0}件", s.list.length);
  const sort = document.createElement("button");
  sort.className = "link-btn caption";
  sort.textContent = order === "page" ? tr("ページ順") : tr("追加した順");
  sort.title = tr("並び順を切り替える");
  sort.addEventListener("click", () => {
    order = order === "page" ? "added" : "page";
    rerender();
  });
  head.append(count, sort);

  const items = [...s.list].sort((a, b) => (order === "page" ? a.p - b.p || a.r[1] - b.r[1] : b.modified - a.modified));
  const list = document.createElement("ul");
  list.className = "notes";
  for (const a of items) list.append(annotRow(s, a, rerender));
  body.replaceChildren(head, list);
}

function empty(text: string) {
  const p = document.createElement("p");
  p.className = "side-empty";
  p.textContent = text;
  return p;
}

function annotRow(s: DocAnnots, a: Annot, rerender: () => void): HTMLElement {
  const view = s.view;
  const li = document.createElement("li");
  li.tabIndex = 0;
  li.dataset.id = String(a.id);
  if (view.selectedAnnot?.id === a.id) li.classList.add("cur");

  const sw = document.createElement("span");
  sw.className = "annot-sw";
  sw.style.background = a.color || "transparent";
  const main = document.createElement("div");
  const meta = document.createElement("div");
  meta.className = "meta";
  const kind = KIND_NAMES[a.type] ?? a.type;
  meta.textContent = tr(
    "{0}ページ・{1}{2}",
    a.p,
    a.color ? colorName(a.color) : kind,
    a.color ? tr("・{0}", kind) : "",
  );
  main.append(meta);

  // markup: the marked text; notes and boxes: their text is the memo
  const isMarkup = ["highlight", "underline", "strikeout", "squiggly"].includes(a.type);
  if (isMarkup && excerpt(a)) {
    const ex = document.createElement("div");
    ex.className = "ex";
    ex.textContent = excerpt(a);
    main.append(ex);
  }

  if (s.editing === a.id) {
    const ta = document.createElement("textarea");
    ta.className = "field memo-input";
    ta.rows = 3;
    ta.placeholder = tr("メモ");
    ta.value = a.text;
    const done = (keep: boolean) => {
      if (s.editing !== a.id) return;
      s.editing = 0;
      if (keep && ta.value !== a.text) setText(view, a, ta.value);
      else rerender();
    };
    ta.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(false);
      } else if (e.key === "Enter" && e.ctrlKey) {
        e.preventDefault();
        done(true);
      }
    });
    ta.addEventListener("blur", () => done(true));
    main.append(ta);
    requestAnimationFrame(() => ta.focus());
  } else if (!isMarkup && a.text) {
    const memo = document.createElement("div");
    memo.className = "memo";
    memo.textContent = a.text;
    main.append(memo);
  }
  li.append(sw, main);

  const go = () => {
    view.selectAnnot(a, true);
    rerender();
  };
  const editMemo = () => {
    s.editing = a.id;
    rerender();
  };
  li.addEventListener("click", go);
  li.addEventListener("dblclick", editMemo);
  li.addEventListener("keydown", (e) => {
    if (e.key === "Enter") go();
    else if (e.key === "F2") editMemo();
    else if (e.key === "Delete") remove(view, a);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  li.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    annotMenu(view, a, e.clientX, e.clientY, editMemo);
  });
  return li;
}

// right-click on an annotation (panel or page): color, memo, delete
// a file attachment annotation's file: opened (a temp copy) or saved
let onAttachedFile: (view: DocView, a: Annot, how: "open" | "save") => void = () => {};
export function setAttachedFileHandler(f: typeof onAttachedFile) {
  onAttachedFile = f;
}

export function annotMenu(view: DocView, a: Annot, x: number, y: number, editMemo: () => void) {
  if (a.type === "attachment") {
    showMenu({ x, y }, [
      { label: tr("名前を付けて保存…"), icon: "copy", run: () => onAttachedFile(view, a, "save") },
      { label: tr("添付ファイルを開く"), run: () => onAttachedFile(view, a, "open") },
      "separator",
      { label: tr("削除"), icon: "delete", note: "Ctrl+Delete", run: () => remove(view, a) },
    ]);
    return;
  }
  const isMarkup = ["highlight", "underline", "strikeout", "squiggly"].includes(a.type);
  const palette = a.type === "highlight" ? COLORS : INK_COLORS;
  showMenu({ x, y }, [
    {
      swatches: palette.map((c) => ({
        ...c,
        on: c.hex === a.color.toLowerCase(),
        run: () => setColor(view, a, c.hex),
      })),
    },
    "separator",
    { label: isMarkup ? tr("メモを付ける") : tr("テキストを編集"), note: "F2", run: editMemo },
    "separator",
    { label: tr("削除"), icon: "delete", note: "Ctrl+Delete", run: () => remove(view, a) },
  ]);
}
