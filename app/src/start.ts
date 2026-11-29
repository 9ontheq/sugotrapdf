// Start screen, shown when no document is open.
//
//   最近開いたファイル                                   (display)
//   ピン留め
//   [cover] 仕様書.pdf  📌        前回 12 / 348ページ   今日 2:41
//           D:\work\docs          ▔▔▔▔▔▔╍╍╍╍╍╍╍╍╍╍
//   今日 / 昨日 / 今週 / それ以前
//   [cover] …
//   [ファイルを開く  Ctrl+O]  [設定  Ctrl+,]
//
// Rows, not cards. Right-click: ピン留め / フォルダを開く / 一覧から消す.
// Arrow keys move between rows. With no history, only the buttons, centered.

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

import { displayKey, getCommand } from "./commands";
import { renderCover } from "./core";
import type { ViewState } from "./viewer";
import { icon } from "./icons";
import { showMenu } from "./menu";

export interface Recent {
  path: string;
  page: number; // last page read, 1-based
  pages: number;
  opened: number; // ms since epoch
  pinned?: boolean;
  view?: ViewState; // layout, zoom, rotation when last closed
  open_count?: number;
}

const COVER_W = 36; // css px; 36 x 48
const DAY_MS = 24 * 60 * 60 * 1000;
const START_LIMIT = 30; // rows on the start screen; the library keeps more

// The library (SQLite, through Rust) is the truth; this is a copy for the
// synchronous readers (start screen, palette, lastPage). Writes go to both.
let cache: Recent[] = [];

// older builds stored Windows' \\?\ extended-path form
export function plainPath(p: string): string {
  return p.replace(/^\\\\\?\\UNC\\/, "\\\\").replace(/^\\\\\?\\/, "");
}

function byRecentOrder(a: Recent, b: Recent) {
  return Number(!!b.pinned) - Number(!!a.pinned) || b.opened - a.opened;
}

function sortCache() {
  cache.sort(byRecentOrder);
}

// drop \\?\ prefixes and fold duplicates, keeping the newest state and any pin
function mergeRecent(items: Recent[]): Recent[] {
  const byPath = new Map<string, Recent>();
  for (const r of items) {
    const path = plainPath(r.path);
    const prev = byPath.get(path);
    if (!prev) {
      byPath.set(path, path === r.path ? r : { ...r, path });
      continue;
    }
    const newer = r.opened > prev.opened ? r : prev;
    const older = newer === prev ? r : prev;
    byPath.set(path, {
      ...newer,
      path,
      pages: newer.pages || older.pages,
      pinned: Boolean(prev.pinned || r.pinned),
      view: newer.view ?? older.view,
      open_count: (prev.open_count ?? 0) + (r.open_count ?? 0),
    });
  }
  return [...byPath.values()].sort(byRecentOrder);
}

function toImportRow(r: Recent) {
  return { ...r, view: r.view ?? null, pinned: !!r.pinned, open_count: r.open_count ?? 0 };
}

// rewrite legacy \\?\ rows in sqlite so pin/forget target the plain path
async function migrateLegacy(raw: Recent[], merged: Recent[]) {
  const legacy = raw.filter((r) => plainPath(r.path) !== r.path);
  if (legacy.length === 0) return;
  const affected = new Set(legacy.map((r) => plainPath(r.path)));
  const plainExisting = new Set(
    raw.filter((r) => r.path === plainPath(r.path) && affected.has(r.path)).map((r) => r.path),
  );
  const replacements = merged.filter((r) => affected.has(r.path)).map(toImportRow);
  try {
    for (const path of plainExisting) await invoke("recent_forget", { path });
    await invoke("recent_import", { items: replacements });
    for (const r of legacy) await invoke("recent_forget", { path: r.path });
  } catch {
    // best-effort; cache is already merged for this session
  }
}

export async function loadLibrary() {
  const raw = await invoke<Recent[]>("recent_list").catch(() => []);
  cache = mergeRecent(raw);
  await migrateLegacy(raw, cache);
}

export function loadRecent(): Recent[] {
  return cache;
}

// a file was opened (opened: counts as one more opening) or its reading
// position or view moved
export function rememberRecent(path: string, page: number, pages: number, view?: ViewState, opened = false) {
  path = plainPath(path);
  const old = cache.find((r) => r.path === path);
  const entry: Recent = {
    path,
    page,
    pages,
    opened: Date.now(),
    pinned: old?.pinned,
    view: view ?? old?.view,
    open_count: (old?.open_count ?? 0) + (opened ? 1 : 0),
  };
  cache = [entry, ...cache.filter((r) => r.path !== path)];
  sortCache();
  invoke("recent_touch", { path, page, pages, view: view ? JSON.stringify(view) : null, opened }).catch(() => {});
}

export function lastView(path: string): ViewState | undefined {
  const p = plainPath(path);
  return cache.find((r) => r.path === p)?.view;
}

function setPinned(path: string, pinned: boolean) {
  path = plainPath(path);
  const r = cache.find((x) => x.path === path);
  if (r) r.pinned = pinned;
  sortCache();
  invoke("recent_pin", { path, pinned }).catch(() => {});
}

function dropCover(path: string) {
  const prev = covers.get(path);
  if (prev) {
    covers.delete(path);
    prev.then((b) => b?.close()).catch(() => {});
  }
}

export function forgetRecent(path: string | null) {
  const p = path === null ? null : plainPath(path);
  if (p === null) {
    for (const r of cache) if (!r.pinned) dropCover(r.path);
  } else {
    dropCover(p);
  }
  cache = p === null ? cache.filter((r) => r.pinned) : cache.filter((r) => r.path !== p);
  invoke("recent_forget", { path: p }).catch(() => {});
  if (path !== null && p !== path) invoke("recent_forget", { path }).catch(() => {});
}

// adds history from elsewhere (an older version, SumatraPDF); existing
// entries win. Returns how many were new.
export async function importRecent(items: Recent[]): Promise<number> {
  const rows = mergeRecent(items).map(toImportRow);
  const n = await invoke<number>("recent_import", { items: rows }).catch(() => 0);
  await loadLibrary();
  return n;
}

// the first versions kept history in browser storage
export async function importBrowserHistory() {
  let old: unknown = null;
  try {
    old = JSON.parse(localStorage.getItem("sugotra.recent") ?? "null");
  } catch {
    old = null;
  }
  if (!Array.isArray(old)) return;
  await importRecent(old.filter((r) => r && typeof r.path === "string"));
  try {
    localStorage.removeItem("sugotra.recent");
  } catch {
    // fine
  }
}

export function lastPage(path: string): number {
  const p = plainPath(path);
  return cache.find((r) => r.path === p)?.page ?? 1;
}

export function baseName(p: string) {
  return p.split(/[\\/]/).pop() || p;
}

export function dirName(p: string) {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i > 0 ? p.slice(0, i) : "";
}

function startOfDay(ms: number) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// "今日 2:41", "昨日 18:05" or "11月19日"
export function whenText(ms: number) {
  const d = new Date(ms);
  const time = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  const days = Math.round((startOfDay(Date.now()) - startOfDay(ms)) / DAY_MS);
  if (days === 0) return tr("今日 {0}", time);
  if (days === 1) return tr("昨日 {0}", time);
  return tr("{0}月{1}日", d.getMonth() + 1, d.getDate());
}

// under a 今日 / 昨日 heading the day is already said: just the time
function rowWhen(ms: number) {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(ms)) / DAY_MS);
  if (days > 1) return whenText(ms);
  const d = new Date(ms);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function groupTitle(ms: number) {
  const days = Math.round((startOfDay(Date.now()) - startOfDay(ms)) / DAY_MS);
  if (days === 0) return tr("今日");
  if (days === 1) return tr("昨日");
  if (days < 7) return tr("今週");
  return tr("それ以前");
}

// ---- covers: page 1, rendered once per session ----

const covers = new Map<string, Promise<ImageBitmap | null>>();
const MAX_COVERS = 60;

function coverFor(path: string): Promise<ImageBitmap | null> {
  let c = covers.get(path);
  if (!c) {
    if (covers.size >= MAX_COVERS) {
      const oldest = covers.keys().next().value;
      if (oldest !== undefined) dropCover(oldest);
    }
    const dpr = window.devicePixelRatio || 1;
    c = renderCover(path, COVER_W * dpr).catch(() => null);
    covers.set(path, c);
  }
  return c;
}

function coverEl(r: Recent, row: HTMLElement, where: HTMLElement): HTMLElement {
  const el = document.createElement("span");
  el.className = "cover";
  coverFor(r.path).then((bmp) => {
    if (!bmp) {
      // gone or unreadable: say so instead of a blank page
      row.classList.add("missing");
      el.append(icon("documentError"));
      where.replaceChildren(tr("見つかりません"));
      return;
    }
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext("2d")!.drawImage(bmp, 0, 0);
    el.append(c);
  });
  return el;
}

// ---- rendering ----

interface Handlers {
  open: (path: string) => void;
  openDialog: () => void;
  settings: () => void;
}

function row(r: Recent, h: Handlers, rerender: () => void): HTMLElement {
  const b = document.createElement("button");
  b.className = "recent-row";

  const text = document.createElement("span");
  text.className = "recent-text";
  const name = document.createElement("span");
  name.className = "recent-name body-strong";
  name.textContent = baseName(r.path);
  if (r.pinned) name.append(icon("pin", "pin"));
  const dir = document.createElement("span");
  dir.className = "recent-dir";
  dir.textContent = dirName(r.path);
  text.append(name, dir);

  // 前回 12 / 348ページ, over a hairline of how far in that is. Imported
  // history may not know the page count until the file is opened again.
  const where = document.createElement("span");
  where.className = "recent-where numeric";
  const label = document.createElement("span");
  const pg = document.createElement("b");
  pg.textContent = String(r.page);
  const appendWithPage = (tmpl: string) => {
    const [before, after = ""] = tmpl.split("{0}");
    if (before) label.append(before);
    label.append(pg);
    if (after) label.append(after);
  };
  if (r.pages > 0) {
    const total = r.pages.toLocaleString();
    appendWithPage(r.pages === 1 ? tr("前回 {0} / 1 ページ") : tr("前回 {0} / {1} ページ", "{0}", total));
    const bar = document.createElement("span");
    bar.className = "progress";
    const fill = document.createElement("span");
    fill.style.width = `${Math.min(100, (r.page / r.pages) * 100)}%`;
    bar.append(fill);
    where.append(label, bar);
  } else {
    appendWithPage(tr("前回 {0} ページ目"));
    where.append(label);
  }

  const when = document.createElement("span");
  when.className = "recent-when numeric";
  when.textContent = r.pinned ? whenText(r.opened) : rowWhen(r.opened);

  b.append(coverEl(r, b, where), text, where, when);
  b.addEventListener("click", () => h.open(r.path));
  b.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showMenu({ x: e.clientX, y: e.clientY }, [
      {
        label: r.pinned ? tr("ピン留めを外す") : tr("ピン留め"),
        icon: r.pinned ? "pinOff" : "pin",
        run: () => {
          setPinned(r.path, !r.pinned);
          rerender();
        },
      },
      { label: tr("フォルダを開く"), icon: "folderOpen", run: () => revealItemInDir(r.path).catch(() => {}) },
      "separator",
      {
        label: tr("一覧から消す"),
        icon: "delete",
        run: () => {
          forgetRecent(r.path);
          rerender();
        },
      },
    ]);
  });
  return b;
}

function group(title: string, rows: HTMLElement[]): HTMLElement[] {
  const h = document.createElement("li");
  h.className = "recent-grp caption";
  h.textContent = title;
  return [
    h,
    ...rows.map((r) => {
      const li = document.createElement("li");
      li.append(r);
      return li;
    }),
  ];
}

// open and settings; above the list, or alone when nothing was opened yet
function buttons(h: Handlers): HTMLElement {
  const open = document.createElement("button");
  open.className = "primary";
  open.append(icon("folderOpen"), tr("ファイルを開く"));
  const key = document.createElement("span");
  key.className = "key caption";
  key.textContent = displayKey(getCommand("file.open")) || "Ctrl+O";
  open.append(key);
  open.addEventListener("click", h.openDialog);
  const set = document.createElement("button");
  set.className = "btn plain start-set";
  set.append(icon("settings"), tr("設定"));
  const setKey = document.createElement("span");
  setKey.className = "key caption";
  setKey.textContent = displayKey(getCommand("app.settings")) || "Ctrl+,";
  set.append(setKey);
  set.addEventListener("click", h.settings);
  const row = document.createElement("div");
  row.className = "start-buttons";
  row.append(open, set);
  return row;
}

function actions(h: Handlers): HTMLElement {
  const box = document.createElement("div");
  box.className = "start-actions";
  box.append(buttons(h));
  return box;
}

export function renderStart(el: HTMLElement, h: Handlers) {
  const rerender = () => renderStart(el, h);
  const recent = loadRecent().slice(0, START_LIMIT);
  const wrap = document.createElement("div");

  if (recent.length === 0) {
    wrap.className = "start-wrap empty";
    wrap.append(actions(h));
    el.replaceChildren(wrap);
    return;
  }

  wrap.className = "start-wrap";
  const title = document.createElement("h1");
  title.className = "display";
  title.textContent = tr("最近開いたファイル");

  // pinned first, then by day
  const list = document.createElement("ul");
  list.className = "recent";
  const pinned = recent.filter((r) => r.pinned);
  if (pinned.length > 0)
    list.append(
      ...group(
        tr("ピン留め"),
        pinned.map((r) => row(r, h, rerender)),
      ),
    );
  const byDay = new Map<string, HTMLElement[]>();
  for (const r of recent.filter((r) => !r.pinned).sort((a, b) => b.opened - a.opened)) {
    const g = groupTitle(r.opened);
    if (!byDay.has(g)) byDay.set(g, []);
    byDay.get(g)!.push(row(r, h, rerender));
  }
  for (const [g, rows] of byDay) list.append(...group(g, rows));

  // arrow keys move between rows
  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...list.querySelectorAll<HTMLElement>(".recent-row")];
    const i = rows.indexOf(document.activeElement as HTMLElement);
    const next = rows[i + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  });

  const head = document.createElement("div");
  head.className = "start-head";
  head.append(title, buttons(h));
  wrap.append(head, list);
  el.replaceChildren(wrap);
}
