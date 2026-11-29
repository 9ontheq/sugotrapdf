// ページの整理: every page as a card, over the document. Select (click,
// Shift, Ctrl), drag to reorder, rotate, delete, add pages from other PDFs,
// write the selection out. Nothing touches the file until 保存; a line under
// the toolbar always says what clicking does and what's pending.

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { closeDoc, DocInfo, openDoc } from "./core";
import { icon, IconName } from "./icons";
import { requestTile, TileTicket } from "./tilequeue";
import { DocView } from "./viewer";

interface Source {
  path: string;
  name: string;
  info: DocInfo;
  password?: string;
  ours: boolean; // opened here, closed when the screen goes
}

interface Item {
  key: number;
  src: number;
  page: number; // 1-based
  rot: number; // extra degrees clockwise
}

export interface OrganizeHooks {
  dirty: () => boolean; // unsaved annotations: they'd be lost
  saveAnnots: () => Promise<boolean>;
  // after writing: dest replaced the open file (inPlace) or is a new one
  written: (dest: string, inPlace: boolean) => void;
  toast: (msg: string) => void;
}

const CARD_W = 132;
const CARD_H = 172;
const THUMB_PRIO = 4e7;

// one per tab that has it open; only the active tab's shows
const screens = new Map<DocView, Organizer>();
let shown: DocView | null = null;

// files dropped on the window while the organizer shows: its pages, added
export function organizerTakeDrop(paths: string[]) {
  const o = shown ? screens.get(shown) : undefined;
  if (!o) return false;
  o.addPaths(paths.filter((p) => /\.pdf$/i.test(p)));
  return true;
}

export function organizerOpen() {
  return !!shown && screens.has(shown);
}

export function openOrganizer(view: DocView, path: string, password: string | undefined, hooks: OrganizeHooks) {
  const have = screens.get(view);
  if (have) {
    have.el.focus();
    return;
  }
  screens.set(view, new Organizer(view, path, password, hooks));
  showOrganizerFor(view);
}

// the tab became active (null: no document tab)
export function showOrganizerFor(view: DocView | null) {
  shown = view;
  for (const [v, o] of screens) o.el.hidden = v !== view;
}

// the tab is going away: its unsaved arrangement goes too
export function dropOrganizer(view: DocView) {
  screens.get(view)?.close(true);
}

class Organizer {
  el = document.createElement("div");
  grid = document.createElement("div");
  help = document.createElement("div");
  bar = document.createElement("div");
  srcs: Source[];
  items: Item[];
  original: string;
  history: Item[][] = [];
  sel = new Set<number>(); // keys
  anchor = -1; // key of the last plain click, for Shift ranges
  nextKey = 1;
  tickets: TileTicket[] = [];
  thumbs = new Map<string, HTMLCanvasElement>(); // "src:page" -> rendered once
  obs: IntersectionObserver;
  confirmingClose = false;
  busy = false;

  constructor(
    public view: DocView,
    path: string,
    password: string | undefined,
    public hooks: OrganizeHooks,
  ) {
    this.srcs = [{ path, name: baseName(path), info: view.info, password, ours: false }];
    this.items = view.info.pages.map((_, i) => ({ key: this.nextKey++, src: 0, page: i + 1, rot: 0 }));
    this.original = this.signature();

    this.el.className = "org";
    this.el.tabIndex = -1;
    this.bar.className = "org-bar";
    this.help.className = "org-help caption";
    this.grid.className = "org-grid";
    this.grid.role = "listbox";
    this.grid.ariaMultiSelectable = "true";
    this.el.append(this.bar, this.help, this.grid);
    document.getElementById("views")!.append(this.el);

    this.obs = new IntersectionObserver(
      (es) => es.forEach((e) => e.isIntersecting && this.fill(e.target as HTMLElement)),
      {
        root: this.grid,
        rootMargin: "400px 0px",
      },
    );
    this.el.addEventListener("keydown", (e) => this.onKey(e));
    this.grid.addEventListener("pointerdown", (e) => {
      if (e.target === this.grid) {
        this.sel.clear();
        this.render();
      }
    });
    this.render();
    this.el.focus();
  }

  // ---- state ----

  signature() {
    return JSON.stringify(this.items.map((i) => [i.src, i.page, i.rot]));
  }

  get changed() {
    return this.signature() !== this.original;
  }

  edit(f: () => void) {
    this.history.push(this.items.map((i) => ({ ...i })));
    f();
    this.confirmingClose = false;
    this.render();
  }

  undo() {
    const prev = this.history.pop();
    if (!prev) return;
    this.items = prev;
    const keys = new Set(prev.map((i) => i.key));
    for (const k of [...this.sel]) if (!keys.has(k)) this.sel.delete(k);
    this.render();
  }

  selected() {
    return this.items.filter((i) => this.sel.has(i.key));
  }

  rotate(deg: number) {
    const targets = this.selected();
    if (targets.length === 0) return;
    this.edit(() => targets.forEach((i) => (i.rot = (((i.rot + deg) % 360) + 360) % 360)));
  }

  remove() {
    if (this.sel.size === 0) return;
    if (this.sel.size === this.items.length) {
      this.hooks.toast(tr("すべてのページは削除できません"));
      return;
    }
    this.edit(() => {
      this.items = this.items.filter((i) => !this.sel.has(i.key));
      this.sel.clear();
    });
  }

  // moves the selection (or the dragged card) before index `to` of items
  move(keys: Set<number>, to: number) {
    const moving = this.items.filter((i) => keys.has(i.key));
    const before = this.items.slice(0, to).filter((i) => !keys.has(i.key)).length;
    const rest = this.items.filter((i) => !keys.has(i.key));
    const next = [...rest.slice(0, before), ...moving, ...rest.slice(before)];
    if (JSON.stringify(next.map((i) => i.key)) === JSON.stringify(this.items.map((i) => i.key))) return;
    this.edit(() => (this.items = next));
  }

  async addFile() {
    const picked = await openDialog({ multiple: true, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (!picked) return;
    await this.addPaths(Array.isArray(picked) ? picked : [picked]);
  }

  async addPaths(paths: string[]) {
    // after the selection, or at the end
    const sel = this.selected();
    let at = sel.length ? this.items.indexOf(sel[sel.length - 1]) + 1 : this.items.length;
    for (const path of paths) {
      let info: DocInfo;
      try {
        info = await openDoc(path);
      } catch {
        this.hooks.toast(tr("「{0}」を開けませんでした", baseName(path)));
        continue;
      }
      const src = this.srcs.length;
      this.srcs.push({ path, name: baseName(path), info, ours: true });
      const added = info.pages.map((_, i) => ({ key: this.nextKey++, src, page: i + 1, rot: 0 }));
      this.edit(() => {
        this.items.splice(at, 0, ...added);
        this.sel = new Set(added.map((i) => i.key));
      });
      at += added.length;
    }
  }

  // ---- writing ----

  async write(which: "all" | "selection", inPlace: boolean) {
    if (this.busy) return;
    const items = which === "selection" ? this.selected() : this.items;
    if (items.length === 0) return;
    if (this.hooks.dirty()) {
      // the write reads the file on disk: unsaved annotations must go there first
      if (!(await this.hooks.saveAnnots())) return;
    }
    const base = this.srcs[0];
    let dest = base.path;
    if (!inPlace) {
      const stem = base.path.replace(/\.pdf$/i, "");
      const got = await saveDialog({
        defaultPath: which === "selection" ? tr("{0}（抜き出し）.pdf", stem) : tr("{0}（整理）.pdf", stem),
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!got) return;
      dest = got;
    }
    // the first source used is the base: its pages keep annotations and links
    const used = [...new Set(items.map((i) => i.src))].sort((a, b) => a - b);
    const index = new Map(used.map((s, i) => [s, i]));
    const srcs = used.map((s) => [this.srcs[s].path, this.srcs[s].password ?? null]);
    const pages = items.map((i) => [index.get(i.src)!, i.page, i.rot]);
    const replacing = this.srcs.some((s) => samePath(s.path, dest));
    this.busy = true;
    this.render();
    try {
      await invoke("write_pages", {
        srcs,
        pages,
        dest,
        close: replacing ? this.srcs.filter((s) => samePath(s.path, dest)).map((s) => s.info.id) : [],
      });
    } catch (e) {
      this.busy = false;
      this.render();
      if (replacing && String(e).includes("rename_closed")) {
        this.close(true);
        this.hooks.written(base.path, true);
      }
      this.hooks.toast(tr("保存できませんでした（ファイルが使用中？）"));
      return;
    }
    this.busy = false;
    const inPlaceDone = samePath(dest, base.path);
    this.close(true);
    this.hooks.written(dest, inPlaceDone);
  }

  // ---- screen ----

  close(force = false) {
    if (!force && this.changed && !this.confirmingClose) {
      this.confirmingClose = true;
      this.render();
      return;
    }
    this.obs.disconnect();
    this.tickets.forEach((t) => t.cancel());
    for (const s of this.srcs) if (s.ours) closeDoc(s.info.id).catch(() => {});
    this.el.remove();
    screens.delete(this.view);
    this.view.el.focus();
  }

  onKey(e: KeyboardEvent) {
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") this.close();
    else if (e.key === "Delete" || e.key === "Backspace") this.remove();
    else if (mod && e.key.toLowerCase() === "a") {
      this.items.forEach((i) => this.sel.add(i.key));
      this.render();
    } else if (mod && e.key.toLowerCase() === "z") this.undo();
    // as in the document: Ctrl+Shift+S saves over it, Ctrl+S asks where
    else if (mod && e.key.toLowerCase() === "s") this.write("all", e.shiftKey);
    else if (e.key === "[" || e.key === "]") this.rotate(e.key === "]" ? 90 : -90);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  button(
    ic: IconName | null,
    label: string,
    run: () => void,
    opts: { disabled?: boolean; primary?: boolean; title?: string } = {},
  ) {
    const b = document.createElement("button");
    b.className = opts.primary ? "btn primary" : "org-btn";
    if (ic) b.append(icon(ic));
    b.append(label);
    b.disabled = !!opts.disabled || this.busy;
    if (opts.title) b.title = opts.title;
    b.addEventListener("click", run);
    return b;
  }

  render() {
    const n = this.sel.size;
    const grow = document.createElement("span");
    grow.className = "grow";
    this.bar.replaceChildren(
      this.button("arrowLeft", this.confirmingClose ? tr("変更を捨てて閉じる") : tr("閉じる"), () => this.close(), {
        title: "Esc",
      }),
      sep(),
      this.button("rotateCcw", tr("左に回転"), () => this.rotate(-90), { disabled: !n, title: "[" }),
      this.button("rotateCw", tr("右に回転"), () => this.rotate(90), { disabled: !n, title: "]" }),
      this.button("delete", tr("削除"), () => this.remove(), { disabled: !n, title: "Delete" }),
      sep(),
      this.button("add", tr("PDF を追加…"), () => this.addFile()),
      this.button("document", tr("選んだページを書き出す…"), () => this.write("selection", false), { disabled: !n }),
      grow,
      this.button(null, tr("名前を付けて保存…"), () => this.write("all", false), {
        disabled: !this.changed,
        title: "Ctrl+S",
      }),
      this.button(null, this.busy ? tr("保存中…") : tr("保存"), () => this.write("all", true), {
        disabled: !this.changed,
        primary: true,
        title: "Ctrl+Shift+S",
      }),
    );

    // the line that explains: what's pending, else what to do
    const parts: string[] = [];
    if (this.confirmingClose) parts.push(tr("未保存の変更があります。もう一度押すと破棄して閉じます"));
    else if (this.changed) {
      const added = this.srcs.length - 1;
      const addedNote =
        added === 0 ? "" : added === 1 ? tr("（1 個のファイルから追加）") : tr("（{0} 個のファイルから追加）", added);
      parts.push(
        this.items.length === 1
          ? tr("1 ページ{0}。保存で元のファイルを上書き", addedNote)
          : tr("{0} ページ{1}。保存で元のファイルを上書き", this.items.length, addedNote),
      );
      if (this.hooks.dirty()) parts.push(tr("未保存の注釈は先に保存されます"));
    } else if (n) parts.push(tr("{0} ページ選択中 ― ドラッグで移動、[ ] で回転、Delete で削除", n));
    else parts.push(tr("ドラッグで並べ替え。PDF をドロップで追加"));
    if (this.srcs.length > 1) parts.push(tr("追加したファイルの注釈とリンクは画像として固定されます"));
    this.help.textContent = parts.join(tr("。"));

    // cards (reused so thumbnails don't flicker)
    const old = new Map<number, HTMLElement>();
    for (const c of this.grid.children as HTMLCollectionOf<HTMLElement>) old.set(Number(c.dataset.key), c);
    const cards = this.items.map((it, idx) => {
      const c = old.get(it.key) ?? this.card(it);
      c.classList.toggle("on", this.sel.has(it.key));
      c.ariaSelected = String(this.sel.has(it.key));
      c.querySelector(".org-n")!.textContent = String(idx + 1);
      this.layoutPaper(c, it);
      return c;
    });
    this.grid.replaceChildren(...cards);
  }

  card(it: Item) {
    const c = document.createElement("div");
    c.className = "org-card";
    c.role = "option";
    c.dataset.key = String(it.key);
    const paper = document.createElement("div");
    paper.className = "org-paper";
    const label = document.createElement("div");
    label.className = "org-label caption";
    const n = document.createElement("span");
    n.className = "org-n numeric";
    label.append(n);
    const src = this.srcs[it.src];
    if (it.src > 0) {
      const tag = document.createElement("span");
      tag.className = "org-src";
      tag.textContent = `${src.name} p.${it.page}`;
      tag.title = src.path;
      label.append(tag);
    }
    c.append(paper, label);
    c.addEventListener("pointerdown", (e) => this.pointerDown(e, it, c));
    this.obs.observe(c);
    return c;
  }

  // the paper box takes the rotated page's shape inside CARD_W × CARD_H
  layoutPaper(c: HTMLElement, it: Item) {
    const [w, h] = this.srcs[it.src].info.pages[it.page - 1];
    const turned = it.rot % 180 !== 0;
    const [rw, rh] = turned ? [h, w] : [w, h];
    const k = Math.min(CARD_W / rw, CARD_H / rh);
    const paper = c.querySelector<HTMLElement>(".org-paper")!;
    paper.style.width = `${rw * k}px`;
    paper.style.height = `${rh * k}px`;
    const canvas = paper.querySelector("canvas");
    if (canvas) {
      canvas.style.width = `${w * k}px`;
      canvas.style.height = `${h * k}px`;
      canvas.style.transform = `translate(-50%, -50%) rotate(${it.rot}deg)`;
    }
    // the src tag on a base page shows where it came from once moved
    const lbl = c.querySelector(".org-label")!;
    if (it.src === 0) {
      const at = this.items.indexOf(it) + 1;
      let was = lbl.querySelector(".org-src");
      if (it.page !== at) {
        if (!was) {
          was = document.createElement("span");
          was.className = "org-src";
          lbl.append(was);
        }
        was.textContent = tr("元 p.{0}", it.page);
      } else was?.remove();
    }
  }

  fill(c: HTMLElement) {
    this.obs.unobserve(c);
    const it = this.items.find((i) => i.key === Number(c.dataset.key));
    if (!it) return;
    const id = `${it.src}:${it.page}`;
    const put = (canvas: HTMLCanvasElement) => {
      const copy = this.thumbs.has(id) && canvas.isConnected ? cloneCanvas(canvas) : canvas;
      c.querySelector(".org-paper")!.replaceChildren(copy);
      this.layoutPaper(c, it);
    };
    const have = this.thumbs.get(id);
    if (have) return put(have);
    const s = this.srcs[it.src];
    const [w, h] = s.info.pages[it.page - 1];
    const dpr = window.devicePixelRatio || 1;
    const zoom = (Math.max(CARD_W, CARD_H) * dpr) / Math.max(w, h);
    const t = requestTile({ doc: s.info.id, page: it.page, zoom, x: 0, y: 0, w, h, rot: 0 }, THUMB_PRIO + it.page);
    this.tickets.push(t);
    t.done.then((bmp) => {
      if (!bmp) return;
      if (!screens.has(this.view)) {
        bmp.close();
        return;
      }
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      canvas.getContext("2d")!.drawImage(bmp, 0, 0);
      bmp.close();
      this.thumbs.set(id, canvas);
      put(canvas);
    });
  }

  // click selects; dragging moves the selection (or this card)
  pointerDown(e: PointerEvent, it: Item, c: HTMLElement) {
    if (e.button !== 0) return;
    e.preventDefault();
    this.el.focus({ preventScroll: true });
    const mod = e.ctrlKey || e.metaKey;
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let target = -1;
    const wasSelected = this.sel.has(it.key);
    if (e.shiftKey && this.anchor >= 0) {
      const a = this.items.findIndex((i) => i.key === this.anchor);
      const b = this.items.indexOf(it);
      if (!mod) this.sel.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) this.sel.add(this.items[i].key);
      this.render();
    } else if (mod) {
      if (wasSelected) this.sel.delete(it.key);
      else this.sel.add(it.key);
      this.anchor = it.key;
      this.render();
    } else if (!wasSelected) {
      this.sel = new Set([it.key]);
      this.anchor = it.key;
      this.render();
    }
    const marker = document.createElement("div");
    marker.className = "org-drop";
    const move = (ev: PointerEvent) => {
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      if (!dragging) {
        dragging = true;
        if (!this.sel.has(it.key)) this.sel = new Set([it.key]);
        this.grid.classList.add("dragging");
        this.render();
        this.grid.append(marker);
      }
      // the gap nearest the pointer: before or after the card under it
      const cards = [...this.grid.querySelectorAll<HTMLElement>(".org-card")];
      let best = cards.length;
      let bestD = Infinity;
      cards.forEach((card, i) => {
        const r = card.getBoundingClientRect();
        if (ev.clientY < r.top - 12 || ev.clientY > r.bottom + 12) return;
        for (const [x, at] of [
          [r.left, i],
          [r.right, i + 1],
        ]) {
          const d = Math.abs(ev.clientX - x);
          if (d < bestD) {
            bestD = d;
            best = at;
          }
        }
      });
      target = best;
      const ref = cards[Math.min(best, cards.length - 1)];
      if (ref) {
        const r = ref.getBoundingClientRect();
        const g = this.grid.getBoundingClientRect();
        const x = best >= cards.length ? r.right : r.left;
        marker.style.left = `${x - g.left + this.grid.scrollLeft - 6}px`;
        marker.style.top = `${r.top - g.top + this.grid.scrollTop}px`;
        marker.style.height = `${r.height}px`;
      }
      // scroll when near the edges
      const g = this.grid.getBoundingClientRect();
      if (ev.clientY < g.top + 40) this.grid.scrollTop -= 12;
      else if (ev.clientY > g.bottom - 40) this.grid.scrollTop += 12;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      marker.remove();
      this.grid.classList.remove("dragging");
      if (dragging) {
        if (target >= 0) this.move(new Set(this.sel), target);
        else this.render();
      } else if (!mod && !e.shiftKey && wasSelected) {
        // a plain click on a selected card: just that one
        this.sel = new Set([it.key]);
        this.anchor = it.key;
        this.render();
      }
    };
    // on the window: a quick drag's first move already lands on another card
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
}

function sep() {
  const s = document.createElement("span");
  s.className = "org-sep";
  return s;
}

function baseName(p: string) {
  return p.split(/[\\/]/).pop() ?? p;
}

function samePath(a: string, b: string) {
  const isWin = navigator.userAgent.includes("Windows");
  const norm = (p: string) => (isWin ? p.replace(/\\/g, "/").toLowerCase() : p);
  return norm(a) === norm(b);
}

function cloneCanvas(src: HTMLCanvasElement) {
  const c = document.createElement("canvas");
  c.width = src.width;
  c.height = src.height;
  c.getContext("2d")!.drawImage(src, 0, 0);
  return c;
}
