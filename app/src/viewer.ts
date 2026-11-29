// DocView: one document laid out as a continuous vertical strip of pages.
//
//   scroller (overflow: auto, bg-canvas)
//   └─ strip (height = all pages + gaps)
//      ├─ page 1 (absolutely positioned, paper)
//      │   ├─ tile canvas  (positioned in % of the page, so a tile rendered
//      │   └─ tile canvas   at an old zoom just stretches until replaced)
//      └─ page 2 …
//
// Tiles are TILE_PX device pixels square. On zoom, the page boxes resize at
// once (old tiles stretch), new tiles are requested after scrolling settles,
// and a page drops its old-zoom tiles once its new ones cover the viewport.
//
// Rotation turns the page boxes; tiles are laid out in the rotated page and
// each one is mapped back to the unrotated page for the engine.
//
// Above the tiles, each page near the viewport has an overlay (.ov) with
// search hits, the text selection and link areas, all placed in % of the
// page from rects in unrotated page units.
//
// Mouse: drag over text selects it (double-click: words, triple: lines),
// drag elsewhere pans, click on a link follows it.

import { tr } from "./i18n";
import {
  Annot,
  contentBox,
  DocInfo,
  Field,
  forms,
  getLinks,
  Hit,
  Link,
  PageRect,
  selection,
  SelRect,
  SelUnit,
} from "./core";
import { requestTile, TileTicket } from "./tilequeue";

const TILE_PX = 512;
// canvas top to the first page, and between pages (and the side margin):
// space-6 / space-5, or tighter in compact density
let PAGE_TOP = 24;
const SYNC_SHOW_MS = 1500;
const PEEK_DELAY_MS = 400;
const CLICK_MS = 500; // a double click: the next press within this
const CLICK_SLOP = 5; // px // resting on a link this long shows where it goes
const PEEK_W = 420;
const PEEK_H = 220;
const PEEK_ABOVE = 24; // pt shown above the target // forward search mark: shown, then faded out
const SYNC_FADE_MS = 400;
const SYNC_PAD = 2; // pt around each box
let PAGE_GAP = 20;

export function setCompactSpacing(compact: boolean) {
  const top = compact ? 8 : 24;
  const gap = compact ? 8 : 20;
  if (top === PAGE_TOP && gap === PAGE_GAP) return;
  PAGE_TOP = top;
  PAGE_GAP = gap;
  for (const v of views) v.relayoutKeepingPlace();
}
const PT_TO_CSS = 96 / 72; // 100% zoom shows a PDF point as 1/72 inch
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 32;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 6, 8, 12, 16, 24, 32];
const TILE_SETTLE_MS = 90;
const CHIP_HIDE_MS = 1200;
// keep tiles this many viewport heights above and below the visible area
const PREFETCH_SCREENS = 1;
const KEEP_SCREENS = 3;

// fitContent: the width of what's drawn on the current page, margins cut off
export type ZoomMode = "fitWidth" | "fitPage" | "fitContent" | number;

// how pages are arranged. Pages sit in rows: one page per row, or two side
// by side (facing); book view puts page 1 alone like a cover. Continuous
// scrolls through all rows; otherwise one row is shown at a time and
// scrolling past its end turns to the next. Manga reads right to left.
export interface PageLayout {
  columns: 1 | 2;
  cover: boolean;
  continuous: boolean;
  rtl: boolean;
}

export interface ViewState {
  layout: PageLayout;
  zoom: ZoomMode;
  rot: number;
}

const FLIP_WHEEL = 120; // wheel delta past a row's end that turns the page

interface PageBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Tile {
  canvas: HTMLCanvasElement | null;
  ticket: TileTicket | null;
}

interface PageState {
  el: HTMLDivElement;
  scaleKey: string; // device scale + rotation the page's current tiles target
  tiles: Map<string, Tile>; // "<scaleKey>:<tx>:<ty>"
  ov: HTMLDivElement | null; // overlay: hits, selection, links
  ovVer: number; // overlay drawn for this view version (-1: redraw)
  links: Link[] | null | undefined; // undefined: not asked; null: loading
  ver: number; // bumped when the page's content changed (annotations): re-render
  fields: Field[] | null | undefined; // form fields, as links
}

// a point on the page, in unrotated page units
interface PagePoint {
  i: number; // page index, -1 when the point is between pages
  x: number;
  y: number;
}

// drawing tools: a note is a click, the rest are drags
export type Tool =
  | "note"
  | "freetext"
  | "square"
  | "circle"
  | "line"
  | "ink"
  | "redact"
  | "stamp"
  | "sign"
  | "polygon"
  | "polyline"
  | "caret"
  | "measure"
  | "snip"
  | "certsign";

// what a tool drew, in unrotated page units
export interface Drawn {
  tool: Tool;
  page: number;
  rect: PageRect;
  strokes?: number[][]; // ink: x,y,x,y… per stroke
}

type Drag =
  | { kind: "select"; startX: number; startY: number }
  | { kind: "pan"; startX: number; startY: number; scrollX: number; scrollY: number; moved: boolean }
  | { kind: "link"; startX: number; startY: number; link: Link }
  | { kind: "draw"; startX: number; startY: number; page: number; from: PagePoint; pts: number[] }
  // dragging the selected annotation: corner -1 moves it, 0..3 resizes
  // (top-left, top-right, bottom-right, bottom-left)
  | { kind: "annot"; startX: number; startY: number; page: number; from: PagePoint; corner: number; a: Annot };

const HANDLE_PX = 7; // grab distance around a resize handle

const DRAG_SLOP = 4; // px of movement that still counts as a click

// where the reader is: page index plus fraction into the page
interface Anchor {
  page: number;
  fx: number;
  fy: number;
  // viewport-relative point it should land on
  vx: number;
  vy: number;
}

// a rect in the unrotated page (w x h) as shown rotated clockwise by rot
function rotate(r: Rect, rot: number, w: number, h: number): Rect {
  switch (rot) {
    case 90:
      return { x: h - (r.y + r.h), y: r.x, w: r.h, h: r.w };
    case 180:
      return { x: w - (r.x + r.w), y: h - (r.y + r.h), w: r.w, h: r.h };
    case 270:
      return { x: r.y, y: w - (r.x + r.w), w: r.h, h: r.w };
    default:
      return r;
  }
}

const toRect = ([x, y, w, h]: PageRect): Rect => ({ x, y, w, h });

// a rect in the page as shown (rotated clockwise by rot) back to the
// unrotated page of size w x h, e.g. rot 90: the shown top-left corner is
// the page's bottom-left
function unrotate(r: Rect, rot: number, w: number, h: number): Rect {
  switch (rot) {
    case 90:
      return { x: r.y, y: h - (r.x + r.w), w: r.h, h: r.w };
    case 180:
      return { x: w - (r.x + r.w), y: h - (r.y + r.h), w: r.w, h: r.h };
    case 270:
      return { x: w - (r.y + r.h), y: r.x, w: r.h, h: r.w };
    default:
      return r;
  }
}

// ---- the rendered-tile budget, across all views (settings: パフォーマンス) ----
// Over budget, hidden tabs give up their tiles first, then the active view
// keeps only what's on screen.

let cacheBytes = 256 * 1024 * 1024;
let liveBytes = 0;
const views = new Set<DocView>();

export function setTileCacheMB(mb: number) {
  cacheBytes = Math.max(32, mb) * 1024 * 1024;
  enforceBudget();
}

function enforceBudget() {
  if (liveBytes <= cacheBytes) return;
  for (const v of views) if (v.el.hidden) v.dropAllTiles();
  if (liveBytes <= cacheBytes) return;
  for (const v of views) if (!v.el.hidden) v.dropOffscreenTiles();
}

// hidden tabs free their tiles after this long
const HIDDEN_RELEASE_MS = 30_000;

export class DocView {
  readonly info: DocInfo;
  readonly el: HTMLDivElement;
  private strip: HTMLDivElement;
  private chip: HTMLDivElement;
  private pages: PageState[] = [];
  private boxes: PageBox[] = [];
  private lay: PageLayout = { columns: 1, cover: false, continuous: true, rtl: false };
  private rows: number[][] = []; // page indexes per row, in reading order
  private rowOf: number[] = []; // row of each page
  private rowTops: number[] = [];
  private curRow = 0; // the row shown when not continuous
  private flipWheel = 0;
  private mode: ZoomMode = "fitWidth";
  private zoom = 1; // effective, as a factor of 100%
  private rot = 0;
  private settleTimer = 0;
  private chipTimer = 0;
  private resizeObs: ResizeObserver;
  private lastPage = -1;
  // a page asked for before the first layout, applied by it
  private pendingPage = 0;
  // pages to go back / forward to (1-based)
  private back: number[] = [];
  private fwd: number[] = [];

  // search hits (set by the find bar) and which one is current
  private hits: Hit[] = [];
  private hitsByPage = new Map<number, number[]>();
  private curHit = -1;
  private selRects: SelRect[] = [];
  private ovVer = 0; // bumped when anything on the overlays changes
  private drag: Drag | null = null;
  private hoverText = false;
  private hoverBusy = false;
  private hoverNext: PagePoint | null = null;
  private extendBusy = false;
  private extendNext: PagePoint | null = null;

  private hiddenTimer = 0;
  private lastSize = "";
  // content boxes asked of the engine (fitContent), by page index
  private content = new Map<number, Rect | null>();

  private annotsByPage = new Map<number, Annot[]>();
  private selAnnot: Annot | null = null;
  private tool: Tool | null = null;
  private drawEl: SVGSVGElement | null = null;
  // while dragging an annotation: where its outline is shown
  private dragBox: PageRect | null = null;

  // a form field was clicked (not read-only)
  onFieldClick: (f: Field, page: number, e: PointerEvent) => void = () => {};
  // while a shape is being dragged (the measure tool shows its length)
  onDrawing: (tool: Tool, pts: number[]) => void = () => {};
  // a double click on a page; true when it was taken (SyncTeX inverse
  // search), which then selects nothing
  onPageDoubleClick: (page: number, x: number, y: number) => boolean = () => false;
  // SyncTeX forward search: where the source line landed, marked for a moment
  private syncMark: { p: number; r: PageRect[]; fading: boolean } | null = null;
  private syncMarkTimer = 0;
  // read aloud: the sentence being spoken
  private readMark: { p: number; r: PageRect[] } | null = null;
  showFields = true;
  private fieldEditor: HTMLElement | null = null;

  // the selected annotation was dragged to rect (its /Rect)
  onAnnotRect: (a: Annot, rect: PageRect) => void = () => {};

  // an annotation was clicked (null: clicked off one)
  onAnnotSelect: (a: Annot | null) => void = () => {};
  // a drawing tool finished
  onDrawn: (d: Drawn) => void = () => {};

  onChange: () => void = () => {};
  onSelectionChange: () => void = () => {};
  // a link was clicked
  onLink: (link: Link) => void = () => {};
  // the reader clicked the page (not text, not a link): the find bar drops
  // its highlights then
  onPageClick: () => void = () => {};

  constructor(info: DocInfo) {
    this.info = info;
    this.el = document.createElement("div");
    this.el.className = "doc-view";
    this.el.tabIndex = 0;
    this.strip = document.createElement("div");
    this.strip.className = "strip";
    this.el.append(this.strip);

    this.chip = document.createElement("div");
    this.chip.className = "page-chip numeric";

    for (let i = 0; i < info.pages.length; i++) {
      const el = document.createElement("div");
      el.className = "page";
      el.dataset.page = String(i + 1);
      this.strip.append(el);
      this.pages.push({
        el,
        scaleKey: "",
        tiles: new Map(),
        ov: null,
        ovVer: -1,
        links: undefined,
        ver: 0,
        fields: undefined,
      });
    }

    this.el.addEventListener("scroll", () => this.onScroll(), { passive: true });
    this.el.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    // the link preview goes on leaving, scrolling or clicking
    for (const ev of ["pointerleave", "scroll", "pointerdown", "wheel"]) {
      this.el.addEventListener(ev, () => this.peek(null, 0, 0), { passive: true });
    }
    this.el.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.el.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.el.addEventListener("pointerup", (e) => this.onPointerUp(e));
    this.el.addEventListener("pointercancel", () => {
      this.drag = null;
      this.el.classList.remove("panning");
      this.drawEl?.remove();
      this.drawEl = null;
      this.dragBox = null;
    });
    // only real size changes relayout; a layout that changes the size it
    // depends on would otherwise keep calling itself
    this.resizeObs = new ResizeObserver(() => {
      const size = `${this.el.clientWidth}x${this.el.clientHeight}`;
      if (size === this.lastSize) return;
      this.lastSize = size;
      this.relayout(this.anchorAtCenter());
    });
  }

  // called once the view is in the DOM (it needs its size)
  relayoutKeepingPlace() {
    this.relayout(this.anchorAtCenter());
  }

  dropAllTiles() {
    for (const p of this.pages) this.dropTiles(p, () => true);
  }

  // keeps only tiles of pages on screen
  dropOffscreenTiles() {
    const top = this.el.scrollTop;
    const bot = top + this.el.clientHeight;
    this.pages.forEach((p, i) => {
      const b = this.boxes[i];
      if (!b || !this.isShown(i) || b.top + b.height < top || b.top > bot) this.dropTiles(p, () => true);
    });
  }

  mount(parent: HTMLElement) {
    views.add(this);
    parent.append(this.el, this.chip);
    this.resizeObs.observe(this.el);
  }

  show(visible: boolean) {
    this.el.hidden = !visible;
    this.chip.hidden = !visible;
    clearTimeout(this.hiddenTimer);
    if (!visible) this.hiddenTimer = window.setTimeout(() => this.dropAllTiles(), HIDDEN_RELEASE_MS);
    if (visible) {
      this.el.focus({ preventScroll: true });
      this.scheduleTiles(0);
    }
  }

  destroy() {
    clearTimeout(this.hiddenTimer);
    clearTimeout(this.settleTimer);
    clearTimeout(this.chipTimer);
    clearTimeout(this.syncMarkTimer);
    clearTimeout(this.peekTimer);
    this.hidePeek();
    this.drawEl?.remove();
    this.drawEl = null;
    views.delete(this);
    this.resizeObs.disconnect();
    for (const p of this.pages) {
      this.dropTiles(p, () => true);
    }
    this.el.remove();
    this.chip.remove();
  }

  // ---- public state ----

  get pageCount() {
    return this.info.pages.length;
  }

  get zoomMode(): ZoomMode {
    return this.mode;
  }

  get zoomPercent() {
    return Math.round(this.zoom * 100);
  }

  get rotation() {
    return this.rot;
  }

  get canGoBack() {
    return this.back.length > 0;
  }

  get canGoForward() {
    return this.fwd.length > 0;
  }

  // 1-based page whose area covers the viewport's upper third
  get currentPage(): number {
    if (this.rows.length === 0) return 1;
    const y = this.el.scrollTop + this.el.clientHeight / 3;
    return this.rows[this.rowAtY(y)][0] + 1;
  }

  // ---- navigation ----

  goToPage(pageNo: number) {
    if (this.boxes.length === 0) {
      this.pendingPage = pageNo;
      return;
    }
    const i = Math.min(Math.max(pageNo, 1), this.pageCount) - 1;
    const row = this.rowOf[i];
    if (!this.lay.continuous && row !== this.curRow) {
      this.curRow = row;
      this.relayout(null);
      this.el.scrollTop = 0;
      this.onChange();
      return;
    }
    this.el.scrollTo({ top: this.rowTops[row] - PAGE_TOP });
  }

  private goToRow(row: number, atBottom = false) {
    if (row < 0 || row >= this.rows.length) return;
    this.goToPage(this.rows[row][0] + 1);
    if (atBottom) this.el.scrollTop = this.el.scrollHeight;
  }

  // where reading is: the page at the top third of the view and how far
  // down it that is (0..1), for bookmarks
  get spot(): { page: number; y: number } {
    const a = this.anchorAtCenter();
    if (!a) return { page: 1, y: 0 };
    return { page: a.page + 1, y: Math.min(1, Math.max(0, a.fy)) };
  }

  // goes to page, y (0..1) down it, as a jump (back returns here)
  navigateToSpot(page: number, y: number) {
    this.navigateTo(page);
    const i = page - 1;
    const b = this.boxes[i];
    if (!b || y <= 0) return;
    // y is in the unrotated page; only plain orientation keeps it vertical
    if (this.rot === 0) this.el.scrollTop = b.top + y * b.height - this.el.clientHeight / 3;
  }

  // a jump the reader may want to come back from (TOC, page number, palette)
  navigateTo(pageNo: number) {
    const cur = this.currentPage;
    if (pageNo === cur) {
      return;
    }
    this.back.push(cur);
    this.fwd = [];
    this.goToPage(pageNo);
    this.onChange();
  }

  goBack() {
    const p = this.back.pop();
    if (p === undefined) return;
    this.fwd.push(this.currentPage);
    this.goToPage(p);
    this.onChange();
  }

  goForward() {
    const p = this.fwd.pop();
    if (p === undefined) return;
    this.back.push(this.currentPage);
    this.goToPage(p);
    this.onChange();
  }

  nextPage() {
    this.goToRow(this.rowOf[this.currentPage - 1] + 1);
  }

  prevPage() {
    // from the middle of a row, go to its top first
    const row = this.rowOf[this.currentPage - 1];
    const top = this.lay.continuous ? this.rowTops[row] - PAGE_TOP : 0;
    const atTop = Math.abs(this.el.scrollTop - top) < 4;
    this.goToRow(atTop ? row - 1 : row);
  }

  scrollBy(dy: number) {
    this.el.scrollBy({ top: dy });
  }

  // ---- per-file view state (remembered with the recent file) ----

  get viewState(): ViewState {
    return { layout: this.layout, zoom: this.mode, rot: this.rot };
  }

  // before the first layout: applied when the view gets its size
  restoreViewState(v: ViewState) {
    this.lay = { ...this.lay, ...v.layout };
    this.mode = v.zoom;
    this.rot = [0, 90, 180, 270].includes(v.rot) ? v.rot : 0;
    this.buildRows();
  }

  // ---- page layout ----

  get layout(): PageLayout {
    return { ...this.lay };
  }

  setLayout(change: Partial<PageLayout>) {
    const page = this.currentPage;
    this.lay = { ...this.lay, ...change };
    this.buildRows();
    this.curRow = this.rowOf[page - 1];
    this.relayout(null);
    this.goToPage(page);
  }

  private buildRows() {
    const n = this.pageCount;
    this.rows = [];
    if (this.lay.columns === 1) {
      for (let i = 0; i < n; i++) this.rows.push([i]);
    } else {
      let i = 0;
      if (this.lay.cover && n > 0) this.rows.push([i++]);
      for (; i < n; i += 2) this.rows.push(i + 1 < n ? [i, i + 1] : [i]);
    }
    this.rowOf = new Array(n);
    this.rows.forEach((r, ri) => r.forEach((i) => (this.rowOf[i] = ri)));
  }

  // pages of other rows are hidden when not continuous
  private isShown(i: number) {
    return this.lay.continuous || this.rowOf[i] === this.curRow;
  }

  // ---- zoom and rotation ----

  setZoom(mode: ZoomMode, anchor = this.anchorAtCenter()) {
    if (typeof mode === "number") {
      mode = Math.min(Math.max(mode, MIN_ZOOM), MAX_ZOOM);
    }
    this.mode = mode;
    this.relayout(anchor);
  }

  // Shift+arrows: the selection's moving end goes by a character, word or
  // line; the new end is kept in view
  async extendSelection(unit: 0 | 1 | 2, delta: number) {
    const rects = await selection.extendBy(this.info.id, unit, delta);
    this.setSelection(rects);
    const last = delta > 0 ? rects.at(-1) : rects[0];
    if (last) this.revealRect(last.p, toRect(last.r));
  }

  // zoomed so the selection fills the view (SumatraPDF's ZoomToSelection);
  // false without one
  zoomToSelection(): boolean {
    const first = this.selRects[0];
    if (!first) return false;
    const on = this.selRects.filter((r) => r.p === first.p).map((r) => toRect(r.r));
    const x0 = Math.min(...on.map((r) => r.x));
    const y0 = Math.min(...on.map((r) => r.y));
    const x1 = Math.max(...on.map((r) => r.x + r.w));
    const y1 = Math.max(...on.map((r) => r.y + r.h));
    const i = first.p - 1;
    const b = this.boxes[i];
    if (!b) return false;
    const [sw] = this.shownSize(i);
    const pxPerUnit = b.width / sw;
    const f = Math.min(
      (this.el.clientWidth * 0.9) / ((x1 - x0) * pxPerUnit),
      (this.el.clientHeight * 0.9) / ((y1 - y0) * pxPerUnit),
    );
    this.setZoom(this.zoom * f);
    this.revealRect(first.p, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    return true;
  }

  zoomStep(dir: 1 | -1) {
    const cur = this.zoom;
    const next =
      dir > 0 ? ZOOM_STEPS.find((z) => z > cur + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < cur - 0.001);
    this.setZoom(next ?? (dir > 0 ? MAX_ZOOM : MIN_ZOOM));
  }

  rotate(deg: 90 | -90) {
    const page = this.currentPage;
    this.rot = (this.rot + deg + 360) % 360;
    // old tiles would show sideways while the new ones load
    for (const p of this.pages) {
      this.dropTiles(p, () => true);
    }
    this.ovVer++;
    this.relayout(null);
    this.goToPage(page);
  }

  // ---- layout ----

  // page size as shown, after rotation
  private shownSize(i: number): [number, number] {
    const [w, h] = this.info.pages[i];
    return this.rot % 180 === 0 ? [w, h] : [h, w];
  }

  private effectiveZoom(): number {
    if (typeof this.mode === "number") {
      return this.mode;
    }
    const availW = Math.max(this.el.clientWidth - 2 * PAGE_GAP, 50);
    const availH = Math.max(this.el.clientHeight - PAGE_TOP - PAGE_GAP, 50);
    // a row's width in points, and the gaps between its pages in px
    const rowFit = (r: number[]) => {
      const w = r.reduce((sum, i) => sum + this.shownSize(i)[0], 0);
      return (availW - PAGE_GAP * (r.length - 1)) / (w * PT_TO_CSS);
    };
    if (this.pageCount === 0 || this.rows.length === 0) {
      return 1;
    }
    if (this.mode === "fitWidth") {
      return Math.min(...this.rows.map(rowFit));
    }
    if (this.mode === "fitContent") {
      const r = this.contentOfRow();
      if (r) return (availW - PAGE_GAP * (r.n - 1)) / (r.w * PT_TO_CSS);
      // not known yet: fit the width meanwhile
      return Math.min(...this.rows.map(rowFit));
    }
    // fitPage: the current row fits entirely
    const r = this.rows[this.rowOf[Math.max(this.lastPage, 0)] ?? 0] ?? [0];
    const h = Math.max(...r.map((i) => this.shownSize(i)[1]));
    return Math.min(rowFit(r), availH / (h * PT_TO_CSS));
  }

  // the current row's drawn width (points) and its left edge in the first
  // page; null while the engine hasn't said (asks it then)
  private contentOfRow(): { w: number; x: number; n: number } | null {
    if (this.rot !== 0) return null;
    const row = this.rows[this.rowOf[Math.max(this.lastPage, 0)] ?? 0] ?? [0];
    let w = 0;
    for (const i of row) {
      if (!this.content.has(i)) {
        this.content.set(i, null);
        contentBox(this.info.id, i + 1)
          .then(([x, y, cw, ch]) => {
            this.content.set(i, { x, y, w: cw, h: ch });
            if (this.mode === "fitContent") this.relayout(null);
          })
          .catch(() => {});
        return null;
      }
      const c = this.content.get(i);
      if (!c) return null;
      w += c.w;
    }
    return { w, x: this.content.get(row[0])!.x, n: row.length };
  }

  private relayout(anchor: Anchor | null) {
    if (this.el.clientWidth === 0 || this.pageCount === 0) {
      return;
    }
    if (this.rowOf.length !== this.pageCount) this.buildRows();
    this.zoom = this.effectiveZoom();
    const s = this.zoom * PT_TO_CSS;

    // sizes first, then rows: top to bottom, pages centered in each row
    this.boxes = this.info.pages.map((_, i) => {
      const [w, h] = this.shownSize(i);
      return { top: 0, left: 0, width: Math.round(w * s), height: Math.round(h * s) };
    });
    const rowW = this.rows.map((r) => r.reduce((sum, i) => sum + this.boxes[i].width, 0) + PAGE_GAP * (r.length - 1));
    const maxW = Math.max(...rowW);
    const stripW = Math.max(this.el.clientWidth, maxW + 2 * PAGE_GAP);

    let y = PAGE_TOP;
    let bottom = PAGE_TOP;
    this.rowTops = this.rows.map((r, ri) => {
      // not continuous: every row at the top, only the current one shown
      const top = this.lay.continuous ? y : PAGE_TOP;
      const h = Math.max(...r.map((i) => this.boxes[i].height));
      let x = Math.round((stripW - rowW[ri]) / 2);
      for (const i of this.lay.rtl ? [...r].reverse() : r) {
        const b = this.boxes[i];
        b.top = top;
        b.left = x;
        x += b.width + PAGE_GAP;
      }
      if (this.lay.continuous) y += h + PAGE_GAP;
      if (this.lay.continuous || ri === this.curRow) bottom = top + h;
      return top;
    });

    this.strip.style.width = `${stripW}px`;
    this.strip.style.height = `${bottom + PAGE_TOP}px`;
    this.boxes.forEach((b, i) => {
      const el = this.pages[i].el;
      el.hidden = !this.isShown(i);
      el.style.transform = `translate(${b.left}px, ${b.top}px)`;
      el.style.width = `${b.width}px`;
      el.style.height = `${b.height}px`;
    });

    if (this.pendingPage > 0) {
      const p = this.pendingPage;
      this.pendingPage = 0;
      this.goToPage(p);
    } else if (anchor) {
      this.restoreAnchor(anchor);
    }
    // fit content: line the drawn part up with the view's edges
    if (this.mode === "fitContent") {
      const r = this.contentOfRow();
      const first = this.rows[this.rowOf[Math.max(this.lastPage, 0)] ?? 0]?.[0] ?? 0;
      if (r) this.el.scrollLeft = this.boxes[first].left + r.x * s - PAGE_GAP;
    }
    this.scheduleTiles(TILE_SETTLE_MS);
    this.onChange();
  }

  private rowAtY(y: number): number {
    if (!this.lay.continuous) return this.curRow;
    // binary search on row tops
    let lo = 0;
    let hi = this.rowTops.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.rowTops[mid] - PAGE_GAP / 2 <= y) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  // the page at (x, y) in strip coordinates, or the nearest one in that row
  private pageAt(x: number, y: number): number {
    const r = this.rows[this.rowAtY(y)] ?? [0];
    let best = r[0];
    let bestD = Infinity;
    for (const i of r) {
      const b = this.boxes[i];
      const d = x < b.left ? b.left - x : x > b.left + b.width ? x - b.left - b.width : 0;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  private anchorAt(vx: number, vy: number): Anchor | null {
    if (this.boxes.length === 0) {
      return null;
    }
    const x = this.el.scrollLeft + vx;
    const y = this.el.scrollTop + vy;
    const i = this.pageAt(x, y);
    const b = this.boxes[i];
    return { page: i, fx: (x - b.left) / b.width, fy: (y - b.top) / b.height, vx, vy };
  }

  private anchorAtCenter() {
    return this.anchorAt(this.el.clientWidth / 2, this.el.clientHeight / 3);
  }

  private restoreAnchor(a: Anchor) {
    const b = this.boxes[a.page];
    this.el.scrollLeft = b.left + a.fx * b.width - a.vx;
    this.el.scrollTop = b.top + a.fy * b.height - a.vy;
  }

  // ---- input ----

  private onWheel(e: WheelEvent) {
    // ctrl+wheel and touchpad pinch (which arrives as ctrl+wheel)
    if (!e.ctrlKey) {
      this.maybeFlip(e);
      return;
    }
    e.preventDefault();
    const r = this.el.getBoundingClientRect();
    const anchor = this.anchorAt(e.clientX - r.left, e.clientY - r.top);
    this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.0025), anchor ?? undefined);
  }

  // one row at a time: wheeling on past its end turns to the next row
  private maybeFlip(e: WheelEvent) {
    if (this.lay.continuous) return;
    const el = this.el;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    const atTop = el.scrollTop <= 0;
    if ((e.deltaY > 0 && atBottom) || (e.deltaY < 0 && atTop)) {
      this.flipWheel += e.deltaY;
    } else {
      this.flipWheel = 0;
      return;
    }
    if (Math.abs(this.flipWheel) < FLIP_WHEEL) return;
    const row = this.rowOf[this.currentPage - 1];
    const forward = this.flipWheel > 0;
    this.flipWheel = 0;
    this.goToRow(forward ? row + 1 : row - 1, !forward);
  }

  private onScroll() {
    const page = this.currentPage;
    if (page - 1 !== this.lastPage) {
      this.lastPage = page - 1;
      this.onChange();
    }
    this.flashChip(page);
    this.scheduleTiles(TILE_SETTLE_MS / 2);
  }

  // "12 / 348" bottom right, only while scrolling
  private flashChip(page: number) {
    const total = document.createElement("span");
    total.textContent = ` / ${this.pageCount}`;
    this.chip.replaceChildren(String(page), total);
    this.chip.classList.add("visible");
    clearTimeout(this.chipTimer);
    this.chipTimer = window.setTimeout(() => this.chip.classList.remove("visible"), CHIP_HIDE_MS);
  }

  // ---- annotations ----

  // the document's annotations, for clicks and the selection outline
  setAnnots(list: Annot[]) {
    this.annotsByPage.clear();
    for (const a of list) {
      const l = this.annotsByPage.get(a.p) ?? [];
      l.push(a);
      this.annotsByPage.set(a.p, l);
    }
    if (this.selAnnot) this.selAnnot = list.find((a) => a.id === this.selAnnot!.id) ?? null;
    this.refreshOverlays();
  }

  get selectedAnnot() {
    return this.selAnnot;
  }

  selectAnnot(a: Annot | null, reveal = false) {
    this.selAnnot = a;
    this.refreshOverlays();
    if (a && reveal) this.revealRect(a.p, toRect(a.r));
  }

  // pages whose content changed: render them again (old tiles stay up
  // until the new ones cover them, so nothing flashes)
  refreshPages(pages: Iterable<number>) {
    for (const n of pages) {
      const p = this.pages[n - 1];
      if (p) p.ver++;
    }
    this.scheduleTiles(0);
  }

  setTool(t: Tool | null) {
    this.poly = null;
    this.drawEl?.remove();
    this.tool = t;
    this.el.classList.toggle("drawing", t !== null);
    this.setCursor(t ? "crosshair" : "");
  }

  get activeTool() {
    return this.tool;
  }

  // ---- form fields ----

  redrawOverlays() {
    this.refreshOverlays();
  }

  private fieldAt(pt: PagePoint): Field | null {
    if (pt.i < 0) return null;
    for (const f of this.pages[pt.i].fields ?? []) {
      const [x, y, w, h] = f.r;
      if (!f.readonly && pt.x >= x && pt.x <= x + w && pt.y >= y && pt.y <= y + h) return f;
    }
    return null;
  }

  fieldsOf(page: number): Field[] {
    return this.pages[page - 1]?.fields ?? [];
  }

  // the page's fields changed: read them again and re-render the page
  refreshFields(page: number) {
    const p = this.pages[page - 1];
    if (!p) return;
    p.fields = undefined;
    p.ovVer = -1;
    this.refreshPages([page]);
    this.syncOverlay(p, page - 1);
  }

  // an input over a text field. commit(value) on Enter (Ctrl+Enter when
  // multiline) or leaving it; Tab commits and asks for the next field
  editField(page: number, f: Field, commit: (value: string, next: 0 | 1 | -1) => void) {
    this.closeFieldEditor();
    const p = this.pages[page - 1];
    if (!p?.ov) return;
    const el = document.createElement(f.multiline ? "textarea" : "input") as HTMLInputElement;
    el.className = "field-editor";
    el.value = f.value;
    if (f.maxlen > 0) el.maxLength = f.maxlen;
    el.dataset.page = String(page);
    const [uw, uh] = this.info.pages[page - 1];
    const [sw, sh] = this.shownSize(page - 1);
    const r = rotate(toRect(f.r), this.rot, uw, uh);
    el.style.left = `${(r.x / sw) * 100}%`;
    el.style.top = `${(r.y / sh) * 100}%`;
    el.style.width = `${(r.w / sw) * 100}%`;
    el.style.height = `${(r.h / sh) * 100}%`;
    const pt = f.fontsize > 0 ? f.fontsize : Math.min(12, r.h * 0.7);
    el.style.fontSize = `${pt * this.zoom * PT_TO_CSS}px`;
    let done = false;
    const finish = (keep: boolean, next: 0 | 1 | -1) => {
      if (done) return;
      done = true;
      this.closeFieldEditor();
      if (keep && el.value !== f.value) commit(el.value, next);
      else if (next !== 0) commit(f.value, next);
      this.el.focus({ preventScroll: true });
    };
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false, 0);
      } else if (e.key === "Tab") {
        e.preventDefault();
        finish(true, e.shiftKey ? -1 : 1);
      } else if (e.key === "Enter" && (!f.multiline || e.ctrlKey)) {
        e.preventDefault();
        finish(true, 0);
      }
    });
    el.addEventListener("blur", () => finish(true, 0));
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    this.fieldEditor = el;
    p.ov.append(el);
    requestAnimationFrame(() => {
      el.focus();
      el.select();
    });
  }

  private closeFieldEditor() {
    this.fieldEditor?.remove();
    this.fieldEditor = null;
  }

  // the annotation under a mouse event, for right-click menus
  annotAtEvent(e: MouseEvent): Annot | null {
    return this.annotAt(this.pagePoint(e as PointerEvent));
  }

  // where on which page (1-based) a mouse event is, unrotated page units
  pageSpotAt(e: MouseEvent): { page: number; x: number; y: number } | null {
    const pt = this.pagePoint(e as PointerEvent);
    return pt.i < 0 ? null : { page: pt.i + 1, x: pt.x, y: pt.y };
  }

  private annotAt(pt: PagePoint): Annot | null {
    if (pt.i < 0) return null;
    // the smallest one under the point: a note on a highlight wins
    let best: Annot | null = null;
    for (const a of this.annotsByPage.get(pt.i + 1) ?? []) {
      const [x, y, w, h] = a.r;
      if (pt.x < x || pt.x > x + w || pt.y < y || pt.y > y + h) continue;
      if (!best || w * h < best.r[2] * best.r[3]) best = a;
    }
    return best;
  }

  // ---- search hits, selection ----

  setHits(hits: Hit[]) {
    this.hits = hits;
    this.hitsByPage.clear();
    hits.forEach((h, i) => {
      const list = this.hitsByPage.get(h.p) ?? [];
      list.push(i);
      this.hitsByPage.set(h.p, list);
    });
    if (this.curHit >= hits.length) this.curHit = -1;
    this.refreshOverlays();
  }

  // marks rects on page and brings the first into view; it fades after a
  // moment unless keep
  showSyncMark(page: number, rects: PageRect[], keep: boolean) {
    clearTimeout(this.syncMarkTimer);
    this.syncMark = { p: page, r: rects, fading: false };
    this.refreshOverlays();
    if (rects.length > 0) this.revealRect(page, toRect(rects[0]));
    else this.navigateTo(page);
    if (keep) return;
    this.syncMarkTimer = window.setTimeout(() => {
      if (this.syncMark) this.syncMark.fading = true;
      this.refreshOverlays();
      this.syncMarkTimer = window.setTimeout(() => {
        this.syncMark = null;
        this.refreshOverlays();
      }, SYNC_FADE_MS);
    }, SYNC_SHOW_MS);
  }

  // page 0 clears it; the first rect is kept in view
  setReadMark(page: number, rects: PageRect[]) {
    this.readMark = page > 0 && rects.length > 0 ? { p: page, r: rects } : null;
    this.refreshOverlays();
    if (this.readMark) this.revealRect(page, toRect(rects[0]));
  }

  // makes hit i current and scrolls it into view
  setCurrentHit(i: number) {
    this.curHit = i;
    this.refreshOverlays();
    const h = this.hits[i];
    if (h && h.r.length > 0) this.revealRect(h.p, toRect(h.r[0]));
  }

  get hasSelection() {
    return this.selRects.length > 0;
  }

  get docId() {
    return this.info.id;
  }

  selectionText(): Promise<string> {
    return selection.text(this.info.id);
  }

  async selectAll() {
    this.setSelection(await selection.pages(this.info.id, 1, this.pageCount));
  }

  clearSelection() {
    if (this.selRects.length === 0) return;
    selection.clear(this.info.id).catch(() => {});
    this.setSelection([]);
  }

  private setSelection(rects: SelRect[]) {
    this.selRects = rects;
    this.refreshOverlays();
    this.onSelectionChange();
  }

  // scrolls so a rect (unrotated page units) is in view, centered if it wasn't
  private revealRect(pageNo: number, r: Rect) {
    const i = pageNo - 1;
    if (!this.isShown(i)) this.goToPage(pageNo);
    const b = this.boxes[i];
    if (!b) return;
    const [uw, uh] = this.info.pages[i];
    const [sw, sh] = this.shownSize(i);
    const s = rotate(r, this.rot, uw, uh);
    const top = b.top + (s.y / sh) * b.height;
    const bottom = b.top + ((s.y + s.h) / sh) * b.height;
    const left = b.left + (s.x / sw) * b.width;
    const right = b.left + ((s.x + s.w) / sw) * b.width;
    const vh = this.el.clientHeight;
    const vw = this.el.clientWidth;
    if (top < this.el.scrollTop || bottom > this.el.scrollTop + vh) {
      this.el.scrollTop = (top + bottom) / 2 - vh / 2;
    }
    if (left < this.el.scrollLeft || right > this.el.scrollLeft + vw) {
      this.el.scrollLeft = (left + right) / 2 - vw / 2;
    }
  }

  // ---- overlays ----

  // redraws the overlays of pages near the viewport
  private refreshOverlays() {
    this.ovVer++;
    const vh = this.el.clientHeight;
    const top = this.el.scrollTop - vh * PREFETCH_SCREENS;
    const bot = this.el.scrollTop + vh * (1 + PREFETCH_SCREENS);
    this.boxes.forEach((b, i) => {
      if (this.isShown(i) && b.top + b.height >= top && b.top <= bot) this.syncOverlay(this.pages[i], i);
    });
  }

  private syncOverlay(p: PageState, i: number) {
    if (p.links === undefined) {
      p.links = null;
      getLinks(this.info.id, i + 1)
        .then((links) => {
          p.links = links;
          p.ovVer = -1;
          this.syncOverlay(p, i);
        })
        .catch(() => (p.links = []));
    }
    if (p.fields === undefined) {
      p.fields = null;
      forms
        .list(this.info.id, i + 1)
        .then((f) => {
          p.fields = f;
          p.ovVer = -1;
          this.syncOverlay(p, i);
        })
        .catch(() => (p.fields = []));
    }
    if (p.ovVer === this.ovVer) return;
    p.ovVer = this.ovVer;

    if (!p.ov) {
      p.ov = document.createElement("div");
      p.ov.className = "ov";
      p.el.append(p.ov);
    }
    const [uw, uh] = this.info.pages[i];
    const [sw, sh] = this.shownSize(i);
    const place = (el: HTMLElement, r: Rect) => {
      const s = rotate(r, this.rot, uw, uh);
      el.style.left = `${(s.x / sw) * 100}%`;
      el.style.top = `${(s.y / sh) * 100}%`;
      el.style.width = `${(s.w / sw) * 100}%`;
      el.style.height = `${(s.h / sh) * 100}%`;
      return el;
    };
    const box = (cls: string, r: Rect) => {
      const el = document.createElement("div");
      el.className = cls;
      return place(el, r);
    };

    const nodes: HTMLElement[] = [];
    for (const hi of this.hitsByPage.get(i + 1) ?? []) {
      const cls = hi === this.curHit ? "hl cur" : "hl";
      for (const r of this.hits[hi].r) nodes.push(box(cls, toRect(r)));
    }
    for (const s of this.selRects) {
      if (s.p === i + 1) nodes.push(box("sel", toRect(s.r)));
    }
    if (this.readMark && this.readMark.p === i + 1) {
      for (const r of this.readMark.r) nodes.push(box("read-mark", toRect(r)));
    }
    if (this.syncMark && this.syncMark.p === i + 1) {
      for (const r of this.syncMark.r) {
        // a little larger than the line's box, like SumatraPDF's mark
        const [x, y, w, h] = r;
        const pad = SYNC_PAD;
        nodes.push(
          box(
            `sync-mark${this.syncMark.fading ? " fading" : ""}`,
            toRect([x - pad, y - pad, w + 2 * pad, h + 2 * pad]),
          ),
        );
      }
    }
    if (this.selAnnot && this.selAnnot.p === i + 1) {
      const a = this.selAnnot;
      const sel = box("annot-sel" + (a.move ? " movable" : ""), toRect(this.dragBox ?? a.r));
      if (a.resize) {
        for (let c = 0; c < 4; c++) {
          const h = document.createElement("span");
          h.className = `handle h${c}`;
          sel.append(h);
        }
      }
      nodes.push(sel);
    }
    if (this.showFields) {
      for (const f of p.fields ?? []) {
        if (f.readonly || f.kind === "unknown") continue;
        nodes.push(box(`field-box ${f.kind}`, toRect(f.r)));
      }
    }
    for (const l of p.links ?? []) {
      const el = box("link", toRect(l.r));
      el.title = l.url || tr("{0}ページへ移動", l.page);
      nodes.push(el);
    }
    p.ov.replaceChildren(...nodes);
    if (this.fieldEditor && this.fieldEditor.dataset.page === String(i + 1)) p.ov.append(this.fieldEditor);
  }

  // ---- mouse ----

  // where on which page a pointer event is, in unrotated page units
  private pagePoint(e: PointerEvent): PagePoint {
    const rect = this.el.getBoundingClientRect();
    const x = e.clientX - rect.left + this.el.scrollLeft;
    const y = e.clientY - rect.top + this.el.scrollTop;
    const i = this.pageAt(x, y);
    const b = this.boxes[i];
    if (!b || x < b.left || x > b.left + b.width || y < b.top || y > b.top + b.height) {
      return { i: -1, x: 0, y: 0 };
    }
    const [uw, uh] = this.info.pages[i];
    const [sw, sh] = this.shownSize(i);
    const sx = ((x - b.left) / b.width) * sw;
    const sy = ((y - b.top) / b.height) * sh;
    const u = unrotate({ x: sx, y: sy, w: 0, h: 0 }, this.rot, uw, uh);
    return { i, x: u.x, y: u.y };
  }

  // the link under a mouse event (right-click menu)
  linkAtEvent(e: MouseEvent): Link | null {
    return this.linkAt(this.pagePoint(e as PointerEvent));
  }

  // ---- link preview: resting on a link within the document shows where
  // it goes, in a small window by the pointer ----

  private peekTimer = 0;
  private peekLink: Link | null = null;
  private peekEl: HTMLElement | null = null;
  private peekTicket: TileTicket | null = null;

  private peek(l: Link | null, x: number, y: number) {
    if (l === this.peekLink) return;
    this.peekLink = l;
    clearTimeout(this.peekTimer);
    this.hidePeek();
    if (!l || l.page <= 0) return;
    this.peekTimer = window.setTimeout(() => this.showPeek(l, x, y), PEEK_DELAY_MS);
  }

  private hidePeek() {
    this.peekTicket?.cancel();
    this.peekTicket = null;
    this.peekEl?.remove();
    this.peekEl = null;
  }

  private showPeek(l: Link, x: number, y: number) {
    const [pw, ph] = this.info.pages[l.page - 1] ?? [0, 0];
    if (!pw) return;
    const dpr = window.devicePixelRatio || 1;
    const scale = PEEK_W / pw;
    const h = Math.min(ph, PEEK_H / scale);
    // a little above the target, so its heading shows
    const top = l.y > 0 ? Math.max(0, Math.min(ph - h, l.y - PEEK_ABOVE)) : 0;
    const el = document.createElement("div");
    el.className = "link-peek";
    el.style.width = `${PEEK_W}px`;
    el.style.height = `${h * scale}px`;
    const cap = document.createElement("div");
    cap.className = "link-peek-cap caption";
    cap.textContent = tr("{0} ページ", l.page);
    el.append(cap);
    // by the pointer, inside the window
    const left = Math.min(x + 12, window.innerWidth - PEEK_W - 12);
    const below = y + 18 + h * scale < window.innerHeight;
    el.style.left = `${Math.max(8, left)}px`;
    el.style.top = below ? `${y + 18}px` : `${Math.max(8, y - 18 - h * scale)}px`;
    document.body.append(el);
    this.peekEl = el;
    const t = requestTile({ doc: this.info.id, page: l.page, zoom: scale * dpr, x: 0, y: top, w: pw, h, rot: 0 }, 0);
    this.peekTicket = t;
    t.done.then((bmp) => {
      if (!bmp || this.peekEl !== el) return bmp?.close();
      const c = document.createElement("canvas");
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext("2d")!.drawImage(bmp, 0, 0);
      bmp.close();
      el.prepend(c);
    });
  }

  private linkAt(pt: PagePoint): Link | null {
    if (pt.i < 0) return null;
    for (const l of this.pages[pt.i].links ?? []) {
      const [x, y, w, h] = l.r;
      if (pt.x >= x && pt.x <= x + w && pt.y >= y && pt.y <= y + h) return l;
    }
    return null;
  }

  // clicks in a row at about the same spot. Chromium (WebView2) leaves
  // pointerdown's detail at 0, so double / triple clicks are counted here
  private clicks = { n: 0, t: 0, x: 0, y: 0 };

  private clickCount(e: PointerEvent) {
    const c = this.clicks;
    const near = Math.abs(e.clientX - c.x) < CLICK_SLOP && Math.abs(e.clientY - c.y) < CLICK_SLOP;
    c.n = near && e.timeStamp - c.t < CLICK_MS ? c.n + 1 : 1;
    c.t = e.timeStamp;
    c.x = e.clientX;
    c.y = e.clientY;
    return Math.max(c.n, e.detail || 0);
  }

  private onPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    const clicks = this.clickCount(e);
    const pt = this.pagePoint(e);
    this.el.setPointerCapture(e.pointerId);

    // the selected annotation: drag to move, corners to resize
    const grab = this.grabAnnot(pt);
    if (grab) {
      e.preventDefault();
      this.drag = { kind: "annot", startX: e.clientX, startY: e.clientY, page: pt.i, from: pt, ...grab };
      return;
    }

    // polygon / polyline: each click a corner; a double click (or Enter) ends it
    if ((this.tool === "polygon" || this.tool === "polyline") && pt.i >= 0) {
      e.preventDefault();
      this.drag = null;
      if (!this.poly || this.poly.page !== pt.i) this.poly = { page: pt.i, pts: [] };
      if (clicks >= 2) {
        this.finishPoly();
        return;
      }
      this.poly.pts.push(pt.x, pt.y);
      this.polyPreview(pt);
      return;
    }
    // a drawing tool takes every press on a page
    if (this.tool && pt.i >= 0) {
      e.preventDefault();
      this.drag = { kind: "draw", startX: e.clientX, startY: e.clientY, page: pt.i, from: pt, pts: [pt.x, pt.y] };
      this.drawPreview();
      return;
    }
    const link = this.linkAt(pt);
    const field = link ? null : this.fieldAt(pt);
    if (field) {
      e.preventDefault();
      this.drag = null;
      this.onFieldClick(field, pt.i + 1, e);
      return;
    }

    if (link) {
      this.drag = { kind: "link", startX: e.clientX, startY: e.clientY, link };
      return;
    }
    if (pt.i >= 0 && clicks === 2 && this.onPageDoubleClick(pt.i + 1, pt.x, pt.y)) {
      e.preventDefault();
      this.drag = null;
      return;
    }
    // over text, or a double / triple click anywhere on a page: select
    if (pt.i >= 0 && (this.hoverText || clicks >= 2)) {
      e.preventDefault();
      const unit = clicks >= 3 ? SelUnit.Line : clicks === 2 ? SelUnit.Word : SelUnit.Char;
      this.drag = { kind: "select", startX: e.clientX, startY: e.clientY };
      selection.start(this.info.id, pt.i + 1, pt.x, pt.y, unit).then((r) => this.setSelection(r));
      return;
    }
    this.drag = {
      kind: "pan",
      startX: e.clientX,
      startY: e.clientY,
      scrollX: this.el.scrollLeft,
      scrollY: this.el.scrollTop,
      moved: false,
    };
  }

  private lastPointer = { x: 0, y: 0 };

  // where the pointer last was over a page (paste goes there)
  get pointerSpot() {
    return this.pageSpotAt({ clientX: this.lastPointer.x, clientY: this.lastPointer.y } as MouseEvent);
  }

  private onPointerMove(e: PointerEvent) {
    this.lastPointer = { x: e.clientX, y: e.clientY };
    const d = this.drag;
    if (!d) {
      if (this.poly) this.polyPreview(this.pagePoint(e));
      else this.hover(this.pagePoint(e));
      return;
    }
    if (d.kind === "pan") {
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
      d.moved = true;
      this.el.classList.add("panning");
      this.el.scrollLeft = d.scrollX - dx;
      this.el.scrollTop = d.scrollY - dy;
    } else if (d.kind === "select") {
      const pt = this.pagePoint(e);
      if (pt.i >= 0) this.extendTo(pt);
    } else if (d.kind === "annot") {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_SLOP) return;
      const pt = this.pagePointOn(e, d.page);
      this.dragBox = this.dragged(d.a.r, d.corner, pt.x - d.from.x, pt.y - d.from.y);
      this.ovVer++;
      this.syncOverlay(this.pages[d.page], d.page);
    } else if (d.kind === "draw") {
      const pt = this.pagePointOn(e, d.page);
      if (this.tool === "ink") d.pts.push(pt.x, pt.y);
      else d.pts = [d.from.x, d.from.y, pt.x, pt.y];
      if (this.tool) this.onDrawing(this.tool, d.pts);
      this.drawPreview();
    }
  }

  private onPointerUp(e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    this.el.classList.remove("panning");
    if (!d) return;
    const moved = Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= DRAG_SLOP;
    if (d.kind === "draw") {
      this.finishDraw(d, moved);
      return;
    }
    if (d.kind === "annot") {
      this.dragBox = null;
      if (moved) {
        const pt = this.pagePointOn(e, d.page);
        this.onAnnotRect(d.a, this.dragged(d.a.rr, d.corner, pt.x - d.from.x, pt.y - d.from.y));
      } else {
        this.refreshOverlays();
      }
      return;
    }
    if (d.kind === "link" && !moved) {
      this.onLink(d.link);
      return;
    }
    // a click (not a drag) on an annotation selects it
    if (!moved) {
      const a = this.annotAt(this.pagePoint(e));
      if (a || this.selAnnot) {
        if (a) this.clearSelection();
        this.selectAnnot(a);
        this.onAnnotSelect(a);
        if (a) return;
      }
    }
    if (d.kind === "pan" && !d.moved) {
      this.clearSelection();
      this.onPageClick();
    }
  }

  // what pressing at pt grabs of the selected annotation, if anything
  private grabAnnot(pt: PagePoint): { corner: number; a: Annot } | null {
    const a = this.selAnnot;
    if (!a || !a.move || pt.i !== a.p - 1) return null;
    const tol = HANDLE_PX / (this.zoom * PT_TO_CSS);
    const [x, y, w, h] = a.r;
    if (a.resize) {
      const corners = [
        [x, y],
        [x + w, y],
        [x + w, y + h],
        [x, y + h],
      ];
      for (let c = 0; c < 4; c++) {
        if (Math.abs(pt.x - corners[c][0]) <= tol && Math.abs(pt.y - corners[c][1]) <= tol) return { corner: c, a };
      }
    }
    if (pt.x >= x && pt.x <= x + w && pt.y >= y && pt.y <= y + h) return { corner: -1, a };
    return null;
  }

  // rect r moved by (dx, dy), or with one corner moved (never inside out)
  private dragged(r: PageRect, corner: number, dx: number, dy: number): PageRect {
    let [x, y, w, h] = r;
    const MIN = 4;
    if (corner < 0) return [x + dx, y + dy, w, h];
    if (corner === 0 || corner === 3) {
      const nx = Math.min(x + dx, x + w - MIN);
      w += x - nx;
      x = nx;
    } else {
      w = Math.max(MIN, w + dx);
    }
    if (corner === 0 || corner === 1) {
      const ny = Math.min(y + dy, y + h - MIN);
      h += y - ny;
      y = ny;
    } else {
      h = Math.max(MIN, h + dy);
    }
    return [x, y, w, h];
  }

  // like pagePoint, but on page i even when the pointer has left it
  // (clamped to its edges), for drawing
  private pagePointOn(e: PointerEvent, i: number): PagePoint {
    const rect = this.el.getBoundingClientRect();
    const b = this.boxes[i];
    const x = Math.min(Math.max(e.clientX - rect.left + this.el.scrollLeft, b.left), b.left + b.width);
    const y = Math.min(Math.max(e.clientY - rect.top + this.el.scrollTop, b.top), b.top + b.height);
    const [uw, uh] = this.info.pages[i];
    const [sw, sh] = this.shownSize(i);
    const u = unrotate(
      { x: ((x - b.left) / b.width) * sw, y: ((y - b.top) / b.height) * sh, w: 0, h: 0 },
      this.rot,
      uw,
      uh,
    );
    return { i, x: u.x, y: u.y };
  }

  // the shape being drawn, as an SVG over its page
  private drawPreview() {
    const d = this.drag;
    if (!d || d.kind !== "draw") return;
    const page = this.pages[d.page];
    const [uw, uh] = this.info.pages[d.page];
    const [sw, sh] = this.shownSize(d.page);
    if (!this.drawEl) {
      this.drawEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      this.drawEl.classList.add("draw-preview");
    }
    const svg = this.drawEl;
    svg.setAttribute("viewBox", `0 0 ${sw} ${sh}`);
    svg.setAttribute("preserveAspectRatio", "none");
    if (svg.parentElement !== page.el) page.el.append(svg);
    // points as shown (rotated)
    const shown: number[] = [];
    for (let k = 0; k < d.pts.length; k += 2) {
      const r = rotate({ x: d.pts[k], y: d.pts[k + 1], w: 0, h: 0 }, this.rot, uw, uh);
      shown.push(r.x, r.y);
    }
    const ns = "http://www.w3.org/2000/svg";
    let shape: SVGElement;
    if (this.tool === "ink" || this.tool === "line" || this.tool === "measure") {
      shape = document.createElementNS(ns, "polyline");
      shape.setAttribute("points", shown.join(" "));
    } else {
      const [x1, y1, x2 = x1, y2 = y1] = shown;
      shape = document.createElementNS(ns, this.tool === "circle" ? "ellipse" : "rect");
      const x = Math.min(x1, x2);
      const y = Math.min(y1, y2);
      const w = Math.abs(x2 - x1);
      const h = Math.abs(y2 - y1);
      if (this.tool === "circle") {
        shape.setAttribute("cx", String(x + w / 2));
        shape.setAttribute("cy", String(y + h / 2));
        shape.setAttribute("rx", String(w / 2));
        shape.setAttribute("ry", String(h / 2));
      } else {
        shape.setAttribute("x", String(x));
        shape.setAttribute("y", String(y));
        shape.setAttribute("width", String(w));
        shape.setAttribute("height", String(h));
      }
    }
    shape.setAttribute("vector-effect", "non-scaling-stroke");
    svg.replaceChildren(shape);
  }

  private poly: { page: number; pts: number[] } | null = null;

  // the corners so far, and a line on to the pointer
  private polyPreview(to: PagePoint | null) {
    const p = this.poly;
    if (!p) return;
    const page = this.pages[p.page];
    const [uw, uh] = this.info.pages[p.page];
    const [sw, sh] = this.shownSize(p.page);
    if (!this.drawEl) {
      this.drawEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      this.drawEl.classList.add("draw-preview");
    }
    const svg = this.drawEl;
    svg.setAttribute("viewBox", `0 0 ${sw} ${sh}`);
    svg.setAttribute("preserveAspectRatio", "none");
    if (svg.parentElement !== page.el) page.el.append(svg);
    const pts = [...p.pts];
    if (to && to.i === p.page) pts.push(to.x, to.y);
    const shown: number[] = [];
    for (let k = 0; k < pts.length; k += 2) {
      const r = rotate({ x: pts[k], y: pts[k + 1], w: 0, h: 0 }, this.rot, uw, uh);
      shown.push(r.x, r.y);
    }
    const shape = document.createElementNS(
      "http://www.w3.org/2000/svg",
      this.tool === "polygon" ? "polygon" : "polyline",
    );
    shape.setAttribute("points", shown.join(" "));
    shape.setAttribute("vector-effect", "non-scaling-stroke");
    svg.replaceChildren(shape);
  }

  // Enter, or a double click: the shape is done (two corners at least)
  finishPoly() {
    const p = this.poly;
    this.poly = null;
    this.drawEl?.remove();
    const tool = this.tool;
    if (!p || !tool || p.pts.length < 4) return;
    const xs = p.pts.filter((_, k) => k % 2 === 0);
    const ys = p.pts.filter((_, k) => k % 2 === 1);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    this.onDrawn({ tool, page: p.page + 1, rect: [x, y, Math.max(...xs) - x, Math.max(...ys) - y], strokes: [p.pts] });
  }

  get drawingPoly() {
    return this.poly !== null;
  }

  private finishDraw(d: Drag & { kind: "draw" }, moved: boolean) {
    this.drawEl?.remove();
    const tool = this.tool;
    if (!tool) return;
    const xs = d.pts.filter((_, k) => k % 2 === 0);
    const ys = d.pts.filter((_, k) => k % 2 === 1);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    let rect: PageRect = [x, y, Math.max(...xs) - x, Math.max(...ys) - y];
    // a click: a note there, or a shape of a default size
    if (!moved) {
      if (tool === "ink") return;
      const w =
        (
          { note: 20, freetext: 160, stamp: 150, redact: 120, sign: 150, certsign: 180, caret: 14 } as Record<
            string,
            number
          >
        )[tool] ?? 80;
      const h =
        (
          { note: 20, freetext: 40, stamp: 40, redact: 20, sign: 50, certsign: 60, caret: 14 } as Record<string, number>
        )[tool] ?? 60;
      rect = [d.from.x, d.from.y, w, h];
    }
    // measure and snip need a drag
    if ((tool === "measure" || tool === "snip") && !moved) return;
    // line: the rect's diagonal must run from where it started
    if ((tool === "line" || tool === "measure") && moved) {
      const [x1, y1, x2, y2] = d.pts;
      rect = [x1, y1, x2 - x1, y2 - y1];
    }
    this.onDrawn({
      tool,
      page: d.page + 1,
      rect,
      strokes: tool === "ink" ? [d.pts] : undefined,
    });
  }

  // one extend request in flight; the newest point waits for it
  private extendTo(pt: PagePoint) {
    this.extendNext = pt;
    if (this.extendBusy) return;
    const next = this.extendNext;
    this.extendNext = null;
    this.extendBusy = true;
    selection
      .extend(this.info.id, next.i + 1, next.x, next.y)
      .then((r) => this.setSelection(r))
      .finally(() => {
        this.extendBusy = false;
        if (this.extendNext) this.extendTo(this.extendNext);
      });
  }

  // cursor: pointer over links, I-beam over text (asked of the core, one
  // question at a time)
  private hover(pt: PagePoint) {
    if (this.tool) return; // crosshair while drawing
    const f = this.fieldAt(pt);
    if (f) {
      this.setCursor(f.kind === "text" || f.kind === "combo" || f.kind === "list" ? "text" : "pointer");
      return;
    }
    const link = this.linkAt(pt);
    this.peek(link, this.lastPointer.x, this.lastPointer.y);
    if (link) {
      this.setCursor("pointer");
      return;
    }
    if (pt.i < 0) {
      this.hoverText = false;
      this.setCursor("");
      return;
    }
    this.hoverNext = pt;
    if (this.hoverBusy) return;
    const q = this.hoverNext;
    this.hoverNext = null;
    this.hoverBusy = true;
    selection
      .overText(this.info.id, q.i + 1, q.x, q.y)
      .then((over) => {
        this.hoverText = over;
        this.setCursor(over ? "text" : "");
      })
      .catch(() => {})
      .finally(() => {
        this.hoverBusy = false;
        if (this.hoverNext) this.hover(this.hoverNext);
      });
  }

  private setCursor(c: string) {
    if (this.el.style.cursor !== c) this.el.style.cursor = c;
  }

  // ---- tiles ----

  private scheduleTiles(delayMs: number) {
    clearTimeout(this.settleTimer);
    this.settleTimer = window.setTimeout(() => this.updateTiles(), delayMs);
  }

  private updateTiles() {
    if (this.el.hidden || this.boxes.length === 0) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const scale = this.zoom * PT_TO_CSS * dpr; // device px per page unit
    const scaleKey = `${scale.toFixed(4)}r${this.rot}`;
    const tilePt = TILE_PX / scale;

    const vh = this.el.clientHeight;
    const viewTop = this.el.scrollTop;
    const viewBot = viewTop + vh;
    const viewLeft = this.el.scrollLeft;
    const viewRight = viewLeft + this.el.clientWidth;
    const wantTop = viewTop - vh * PREFETCH_SCREENS;
    const wantBot = viewBot + vh * PREFETCH_SCREENS;
    const keepTop = viewTop - vh * KEEP_SCREENS;
    const keepBot = viewBot + vh * KEEP_SCREENS;
    const centerY = (viewTop + viewBot) / 2;

    this.pages.forEach((p, i) => {
      const b = this.boxes[i];
      const bot = b.top + b.height;

      if (!this.isShown(i) || bot < keepTop || b.top > keepBot) {
        this.dropTiles(p, () => true);
        return;
      }
      if (bot < wantTop || b.top > wantBot) {
        return;
      }

      this.syncOverlay(p, i);

      // cancel queued work for other scales (or an older version of the
      // page); it would only be thrown away
      const pageKey = `${scaleKey}v${p.ver}`;
      p.scaleKey = pageKey;
      this.dropTiles(p, (key, t) => !key.startsWith(pageKey + ":") && !t.canvas);

      // tile grid in the page as shown (rotated)
      const [pw, ph] = this.shownSize(i);
      const toPageX = (x: number) => ((x - b.left) / b.width) * pw;
      const toPageY = (y: number) => ((y - b.top) / b.height) * ph;
      // horizontal range: only what's visible; vertical: the wanted band
      const x0 = Math.max(0, toPageX(viewLeft));
      const x1 = Math.min(pw, toPageX(viewRight));
      const y0 = Math.max(0, toPageY(wantTop));
      const y1 = Math.min(ph, toPageY(wantBot));

      for (let ty = Math.floor(y0 / tilePt); ty * tilePt < y1; ty++) {
        for (let tx = Math.floor(x0 / tilePt); tx * tilePt < x1; tx++) {
          const key = `${pageKey}:${tx}:${ty}`;
          if (p.tiles.has(key)) {
            continue;
          }
          const x = tx * tilePt;
          const y = ty * tilePt;
          const rect = { x, y, w: Math.min(tilePt, pw - x), h: Math.min(tilePt, ph - y) };
          // visible tiles first, then by distance from the viewport center
          const tileMidY = b.top + ((y + rect.h / 2) / ph) * b.height;
          const visible = tileMidY > viewTop - vh * 0.1 && tileMidY < viewBot + vh * 0.1;
          const prio = (visible ? 0 : 1e7) + Math.abs(tileMidY - centerY);
          this.loadTile(p, i, key, scale, rect, prio);
        }
      }
    });
  }

  private loadTile(p: PageState, i: number, key: string, scale: number, r: Rect, prio: number) {
    const [pw, ph] = this.shownSize(i);
    const [uw, uh] = this.info.pages[i];
    const src = unrotate(r, this.rot, uw, uh);
    const ticket = requestTile({ doc: this.info.id, page: i + 1, zoom: scale, ...src, rot: this.rot }, prio);
    const tile: Tile = { canvas: null, ticket };
    p.tiles.set(key, tile);

    ticket.done.then((bmp) => {
      if (p.tiles.get(key) !== tile) {
        bmp?.close();
        return;
      }
      tile.ticket = null;
      if (!bmp) {
        p.tiles.delete(key); // retry on the next update
        return;
      }

      const c = document.createElement("canvas");
      c.className = "tile";
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext("2d")!.drawImage(bmp, 0, 0);
      bmp.close();
      c.style.left = `${(r.x / pw) * 100}%`;
      c.style.top = `${(r.y / ph) * 100}%`;
      c.style.width = `${(r.w / pw) * 100}%`;
      c.style.height = `${(r.h / ph) * 100}%`;
      // under the overlay, which must not be its own stacking context for
      // its marks to multiply into the page
      p.el.insertBefore(c, p.ov);
      tile.canvas = c;
      liveBytes += c.width * c.height * 4;
      enforceBudget();
      this.dropStaleWhenCovered(p);
    });
  }

  // once no tile of the current scale is still loading, older scales go
  private dropStaleWhenCovered(p: PageState) {
    const prefix = p.scaleKey + ":";
    for (const [key, t] of p.tiles) {
      if (key.startsWith(prefix) && t.ticket) {
        return;
      }
    }
    this.dropTiles(p, (key) => !key.startsWith(prefix));
  }

  private dropTiles(p: PageState, pred: (key: string, t: Tile) => boolean) {
    for (const [key, t] of p.tiles) {
      if (!pred(key, t)) {
        continue;
      }
      t.ticket?.cancel();
      if (t.canvas) {
        liveBytes -= t.canvas.width * t.canvas.height * 4;
        t.canvas.remove();
      }
      p.tiles.delete(key);
    }
  }
}
