// The only module that talks to the Rust side. Everything else uses these
// functions and types, never invoke() or the sp:// scheme directly.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface DocInfo {
  id: number;
  path: string;
  title: string;
  // page sizes in page units (points for PDF), index 0 = page 1
  pages: [number, number][];
}

export interface TileReq {
  doc: number;
  page: number; // 1-based
  zoom: number; // device pixels per page unit
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number; // clockwise 0/90/180/270; x/y/w/h stay in unrotated page units
}

export interface TocNode {
  t: string; // title
  p: number; // 1-based page, 0 if none
  o: number; // 1: open at first (the document says so)
  y: number; // where on the page, page units from the top; -1 unknown
  a: number; // an attachment's number, -1 if the entry isn't one
  c: TocNode[];
}

const TILE_HEADER_LEN = 8;

// custom schemes are sp://localhost/ on Linux/macOS, http://sp.localhost/ on Windows
const tileBase = navigator.userAgent.includes("Windows") ? "http://sp.localhost/tile" : "sp://localhost/tile";

// rejects with a reason: not_found, unsupported, needs_password, wrong_password
export function openDoc(path: string, password?: string): Promise<DocInfo> {
  return invoke<DocInfo>("open_doc", { path, password: password ?? null });
}

// x, y, w, h in page units of the unrotated page, origin top-left
export type PageRect = [number, number, number, number];

export interface Link {
  r: PageRect;
  page: number; // target page, 0 if the link leaves the document
  y: number; // where on that page, page units from the top; -1 unknown
  url: string; // "" for links within it
}

export function getLinks(id: number, page: number): Promise<Link[]> {
  return invoke<string>("get_links", { id, page }).then((j) => JSON.parse(j));
}

// ---- text selection ----

export const enum SelUnit {
  Char = 0,
  Word = 1,
  Line = 2,
}

export interface SelRect {
  p: number;
  r: PageRect;
}

type SelOp =
  | { op: "overText"; page: number; x: number; y: number }
  | { op: "start"; page: number; x: number; y: number; unit: SelUnit }
  | { op: "extend"; page: number; x: number; y: number }
  | { op: "extendBy"; unit: number; delta: number }
  | { op: "pages"; first: number; last: number }
  | { op: "clear" }
  | { op: "text" };

function sel(id: number, op: SelOp): Promise<string> {
  return invoke<string>("selection", { id, op });
}

export const selection = {
  overText: (id: number, page: number, x: number, y: number) =>
    sel(id, { op: "overText", page, x, y }).then((r) => r === "true"),
  start: (id: number, page: number, x: number, y: number, unit: SelUnit) =>
    sel(id, { op: "start", page, x, y, unit }).then((j) => JSON.parse(j) as SelRect[]),
  extend: (id: number, page: number, x: number, y: number) =>
    sel(id, { op: "extend", page, x, y }).then((j) => JSON.parse(j) as SelRect[]),
  // unit 0 char, 1 word, 2 line
  extendBy: (id: number, unit: 0 | 1 | 2, delta: number) =>
    sel(id, { op: "extendBy", unit, delta }).then((j) => JSON.parse(j) as SelRect[]),
  pages: (id: number, first: number, last: number) =>
    sel(id, { op: "pages", first, last }).then((j) => JSON.parse(j) as SelRect[]),
  clear: (id: number) => sel(id, { op: "clear" }),
  text: (id: number) => sel(id, { op: "text" }),
};

// ---- search ----

export const FIND_MATCH_CASE = 1;
export const FIND_WHOLE_WORD = 2;

export interface Hit {
  p: number;
  r: PageRect[];
}

export interface FindSlice {
  tag: number;
  hits: Hit[];
  page: number; // searched up to here
  done: boolean;
}

// starts a search (cancelling any other); its slices arrive through
// onFindSlice with the tag given here
export function findStart(id: number, text: string, flags: number, tag: number): Promise<void> {
  return invoke("find_start", { id, text, flags, tag });
}

export function findCancel(): Promise<void> {
  return invoke("find_cancel");
}

export function onFindSlice(cb: (s: FindSlice) => void) {
  return listen<{ tag: number; json: string; done: boolean }>("find", (e) => {
    const { hits = [], page = 0 } = e.payload.json ? JSON.parse(e.payload.json) : {};
    cb({ tag: e.payload.tag, hits, page, done: e.payload.done });
  });
}

export function closeDoc(id: number): Promise<void> {
  return invoke("close_doc", { id });
}

// [x, y, w, h] of what's drawn on a page, margins excluded (fit content)
export function contentBox(id: number, page: number): Promise<[number, number, number, number]> {
  return invoke<[number, number, number, number]>("content_box", { id, page });
}

export interface Prop {
  k: string; // engine's name: title, author, creationDate, …
  v: string;
}

export function docProps(id: number): Promise<Prop[]> {
  return invoke<string>("doc_props", { id }).then((j) => JSON.parse(j));
}

// [modified ms, size], null if the file is gone
export function fileStamp(path: string): Promise<[number, number] | null> {
  return invoke<[number, number] | null>("file_stamp", { path }).catch(() => null);
}

// the documents in path's folder, in name order
export function folderDocs(path: string): Promise<string[]> {
  return invoke<string[]>("folder_docs", { path }).catch(() => []);
}

// ---- annotations (PDF) ----

export type AnnotKind =
  | "highlight"
  | "underline"
  | "strikeout"
  | "squiggly"
  | "text"
  | "freetext"
  | "square"
  | "circle"
  | "line"
  | "ink"
  | "redact"
  | "stamp"
  | "polygon"
  | "polyline"
  | "caret";

export interface Annot {
  id: number;
  type: string; // AnnotKind, or the engine's name for other types
  p: number;
  r: PageRect;
  color: string; // "#rrggbb" or ""
  text: string;
  author: string;
  modified: number; // epoch seconds
  rr: PageRect; // its /Rect (what moving and resizing set)
  move: boolean;
  resize: boolean;
}

type AnnotOp =
  | { op: "list" }
  | { op: "supported" }
  | { op: "dirty" }
  | { op: "markup"; kind: string; color: string }
  | {
      op: "create";
      kind: string;
      page: number;
      rect: PageRect;
      color: string;
      text?: string;
      counts?: number[];
      pts?: number[];
    }
  | { op: "update"; id: number; color?: string; text?: string }
  | { op: "delete"; id: number }
  | { op: "setRect"; id: number; rect: PageRect }
  | { op: "formList"; page: number }
  | { op: "applyRedactions" }
  | { op: "attachFile"; page: number; x: number; y: number; path: string }
  | { op: "attachment"; id: number; dest: string | null }
  | { op: "copy"; id: number }
  | { op: "hasCopied" }
  | { op: "paste"; page: number; x: number; y: number }
  | { op: "createImage"; page: number; rect: PageRect; data: number[] }
  | { op: "formSet"; page: number; id: number; value: string }
  | { op: "formToggle"; page: number; id: number }
  | { op: "undo"; redo: boolean }
  | { op: "save"; path: string };

function annotOp(id: number, op: AnnotOp): Promise<string> {
  return invoke<string>("annot", { id, op });
}

const yes = (r: string) => r === "true";

export const annots = {
  list: (id: number) => annotOp(id, { op: "list" }).then((j) => JSON.parse(j) as Annot[]),
  supported: (id: number) => annotOp(id, { op: "supported" }).then(yes),
  dirty: (id: number) => annotOp(id, { op: "dirty" }).then(yes),
  // marks up the current text selection
  markup: (id: number, kind: AnnotKind, color: string) => annotOp(id, { op: "markup", kind, color }).then(yes),
  create: (
    id: number,
    kind: AnnotKind,
    page: number,
    rect: PageRect,
    color: string,
    extra: { text?: string; counts?: number[]; pts?: number[] } = {},
  ) => annotOp(id, { op: "create", kind, page, rect, color, ...extra }).then(yes),
  update: (id: number, annot: number, change: { color?: string; text?: string }) =>
    annotOp(id, { op: "update", id: annot, ...change }).then(yes),
  remove: (id: number, annot: number) => annotOp(id, { op: "delete", id: annot }).then(yes),
  setRect: (id: number, annot: number, rect: PageRect) => annotOp(id, { op: "setRect", id: annot, rect }).then(yes),
  applyRedactions: (id: number) => annotOp(id, { op: "applyRedactions" }).then(yes),
  attachFile: (id: number, page: number, x: number, y: number, path: string) =>
    annotOp(id, { op: "attachFile", page, x, y, path }).then(yes),
  // the attached file's name; with dest, also saved there
  attachment: (id: number, annot: number, dest: string | null) => annotOp(id, { op: "attachment", id: annot, dest }),
  copy: (id: number, annot: number) => annotOp(id, { op: "copy", id: annot }).then(yes),
  hasCopied: (id: number) => annotOp(id, { op: "hasCopied" }).then(yes),
  paste: (id: number, page: number, x: number, y: number) => annotOp(id, { op: "paste", page, x, y }).then(yes),
  createImage: (id: number, page: number, rect: PageRect, data: number[]) =>
    annotOp(id, { op: "createImage", page, rect, data }).then(yes),
  undo: (id: number, redo: boolean) => annotOp(id, { op: "undo", redo }).then(yes),
  // rejects with the reason when it can't
  save: (id: number, path: string) => annotOp(id, { op: "save", path }),
};

// ---- form fields (PDF) ----

export interface Field {
  id: number;
  kind: "text" | "checkbox" | "radio" | "combo" | "list" | "button" | "signature" | "unknown";
  r: PageRect;
  value: string;
  options: string[];
  readonly: boolean;
  multiline: boolean;
  maxlen: number;
  fontsize: number; // 0: auto
}

export const forms = {
  list: (id: number, page: number) => annotOp(id, { op: "formList", page }).then((j) => JSON.parse(j) as Field[]),
  set: (id: number, page: number, field: number, value: string) =>
    annotOp(id, { op: "formSet", page, id: field, value }).then(yes),
  toggle: (id: number, page: number, field: number) => annotOp(id, { op: "formToggle", page, id: field }).then(yes),
};

// ---- bookmarks (しおり), kept in library.db ----

export interface Bookmark {
  id: number;
  path: string;
  page: number;
  y: number; // how far down the page, 0..1
  name: string;
  note: string;
  created: number;
}

export const bookmarks = {
  // a file's, in page order (they follow it if it was moved)
  list: (path: string) => invoke<Bookmark[]>("bm_list", { path }).catch(() => [] as Bookmark[]),
  all: () => invoke<Bookmark[]>("bm_all").catch(() => [] as Bookmark[]),
  add: (b: Omit<Bookmark, "id" | "created">) =>
    invoke<number>("bm_add", { bookmark: { ...b, id: 0, fp: "", created: 0 } }),
  edit: (id: number, name: string, note: string) => invoke("bm_edit", { id, name, note }),
  remove: (id: number) => invoke("bm_delete", { id }),
  import: (items: { path: string; page: number; name: string; created: number }[]) =>
    invoke<number>("bm_import", {
      items: items.map((b) => ({ ...b, id: 0, fp: "", y: 0, note: "" })),
    }).catch(() => 0),
};

export async function getToc(id: number): Promise<TocNode[]> {
  return JSON.parse(await invoke<string>("get_toc", { id }));
}

// page 1 of a file that need not be open, width device px wide
export async function renderCover(path: string, width: number): Promise<ImageBitmap> {
  const base = tileBase.replace(/\/tile$/, "/cover");
  return decodeTile(await fetch(`${base}?path=${encodeURIComponent(path)}&w=${Math.round(width)}`));
}

async function decodeTile(resp: Response): Promise<ImageBitmap> {
  if (!resp.ok) {
    throw new Error(`tile ${resp.status}`);
  }
  // [u32 LE width][u32 LE height][RGBA8]
  const buf = await resp.arrayBuffer();
  const dv = new DataView(buf);
  const w = dv.getUint32(0, true);
  const h = dv.getUint32(4, true);
  const pixels = new Uint8ClampedArray(buf, TILE_HEADER_LEN, w * h * 4);
  return createImageBitmap(new ImageData(pixels, w, h));
}

export async function renderTile(r: TileReq, signal?: AbortSignal): Promise<ImageBitmap> {
  const q = `doc=${r.doc}&page=${r.page}&zoom=${r.zoom}&x=${r.x}&y=${r.y}&w=${r.w}&h=${r.h}&rot=${r.rot}`;
  return decodeTile(await fetch(`${tileBase}?${q}`, { signal }));
}
