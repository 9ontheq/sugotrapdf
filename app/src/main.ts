// App shell: title bar with tabs, toolbar, sidebar, page views, start screen.
//
//   ┌ titlebar  [tab][tab] +            ─ □ ×  ┐  40px  bg-chrome
//   ├ toolbar   ▤ ← → [12]/348 − 110% + ⇔ ▢ ⟲ ⟳ … ┤  44px  bg-raised (F8)
//   ├ sidebar │ page views / start screen        ┤
//   └─────────┴──────────────────────────────────┘
//      264px (F12)        bg-canvas

import { lang, setLang, tr, translateDocument } from "./i18n";
import "./tokens.css";
import "./style.css";

import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";

// errors in the UI go to the app's log file (see src-tauri/src/log.rs)
const logJs = (msg: string) => invoke("log_js", { msg }).catch(() => {});
window.addEventListener("error", (e) => logJs(`${e.message} at ${e.filename}:${e.lineno}:${e.colno}`));
window.addEventListener("unhandledrejection", (e) => logJs(`unhandled rejection: ${String(e.reason)}`));
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

import {
  Annot,
  AnnotKind,
  Bookmark,
  bookmarks,
  closeDoc,
  DocInfo,
  Field,
  fileStamp,
  forms,
  folderDocs,
  Link,
  openDoc,
  annots,
} from "./core";
import { DocView, Drawn, PageLayout, setCompactSpacing, setTileCacheMB, Tool, ViewState } from "./viewer";
import {
  applyShortcuts,
  Command,
  displayKey,
  getCommand,
  handleKey,
  isEnabled,
  register,
  runCommand,
  setPolicyDisabled,
} from "./commands";
import { closePalette, openPalette, paletteOpen, PaletteSource } from "./palette";
import {
  addBookmark,
  refreshAnnotPanel,
  forgetDoc,
  Panel,
  setPanel,
  setPanelChangeHandler,
  showDoc,
  stepBookmark,
  syncSidebar,
  tocExpand,
  askAi,
  chapterPages,
  setAttachmentHandler,
  hidePanel,
} from "./sidebar";
import {
  baseName,
  importBrowserHistory,
  importRecent,
  lastPage,
  lastView,
  loadLibrary,
  loadRecent,
  rememberRecent,
  renderStart,
  whenText,
  forgetRecent,
} from "./start";
import { closeMenu, menuOpen, showMenu, MenuEntry } from "./menu";
import { toast } from "./toast";
import { showTranslation } from "./translate";
import { installContextMenus } from "./contextMenus";
import appIconUrl from "../src-tauri/icons/64x64.png";
import {
  annotMenu,
  annotState,
  COLORS,
  create,
  forgetAnnots,
  INK_COLORS,
  STAMPS,
  applyRedactions,
  createImage,
  hasRedactions,
  isDirty,
  loadAnnots,
  markup,
  remove as removeAnnot,
  changed as annotChanged,
  setRect as setAnnotRect,
  save as saveDoc,
  setAnnotChangeHandler,
  supportsAnnots,
  TOOL_NAMES,
  undo as undoAnnot,
  setAttachedFileHandler,
} from "./annots";
import { askConfirm, askSave, askText } from "./ask";
import { requestTile } from "./tilequeue";
import { openSettings, Section, settingsOpen } from "./settingsDialog";
import {
  applySumatraPrefs,
  importBrowserStorage,
  loadSettings,
  onSettingsChange,
  Reading,
  reloadIfEdited,
  Settings,
  saveSettings,
  settings,
  sumatraZoom,
  Theme,
  updateSettings,
} from "./settings";
import { printDoc } from "./print";
import { clearFind, closeFind, findIsOpen, findNext, openFind, setFindView } from "./findbar";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { icon, IconName } from "./icons";
import { forgetSignature, getSignature, signatureAspect, signatureBytes, signaturePad } from "./signature";
import { checkSync, Cli, Forward, hasSync, initialCli, inverseSearch, locate } from "./tex";
import { listen } from "@tauri-apps/api/event";
import { ExportKind, exportOpen, openExport } from "./exportDialog";
import { setOpenAiSettings } from "./ai";
import { applyGlobalKeys } from "./globalKeys";
import {
  askCertSign,
  cleanupSignPlan,
  signatures,
  signErrorMessage,
  signWith,
  sigSummary,
  type SigInfo,
  type SignPlan,
} from "./certSign";
import { checkDaily, mountUpdateButton } from "./updates";
import {
  readFrom,
  readingNow,
  readText,
  setReadAloudProblemHandler,
  stopReadAloud,
  toggleReadAloud,
} from "./readAloud";
import {
  autoScrolling,
  autoScrollSpeed,
  stopAutoScroll,
  toggleAutoScroll,
  laserOn,
  toggleLaser,
  toggleReadingBar,
} from "./readingAids";
import { dropOrganizer, openOrganizer, organizerOpen, organizerTakeDrop, showOrganizerFor } from "./organize";

const DOC_EXTENSIONS = [
  "pdf",
  "epub",
  "mobi",
  "azw",
  "azw3",
  "fb2",
  "fb2z",
  "fbz",
  "xps",
  "oxps",
  "djvu",
  "djv",
  "cbz",
  "cbr",
  "cb7",
  "cbt",
  "chm",
  "ofd",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "tif",
  "tiff",
  "bmp",
  "avif",
  "heic",
  "jxl",
  "svg",
  "md",
  "txt",
  "ps",
  "eps",
];
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 480;
const SAVE_POSITION_MS = 800;

// ---- preferences: a flat view over settings.json (settings.ts) ----

// the keys the shell reads and flips; assigning one changes the settings
// object, savePrefs() writes it
const prefs = {
  get theme() {
    return settings().appearance.theme;
  },
  set theme(v: Theme) {
    settings().appearance.theme = v;
  },
  get reading() {
    return settings().appearance.reading;
  },
  set reading(v: Reading) {
    settings().appearance.reading = v;
  },
  get brightness() {
    return settings().appearance.brightness;
  },
  set brightness(v: number) {
    settings().appearance.brightness = v;
  },
  get contrast() {
    return settings().appearance.contrast;
  },
  set contrast(v: number) {
    settings().appearance.contrast = v;
  },
  get sidebar() {
    return settings().window.sidebar;
  },
  set sidebar(v: boolean) {
    settings().window.sidebar = v;
  },
  get toolbar() {
    return settings().window.toolbar;
  },
  set toolbar(v: boolean) {
    settings().window.toolbar = v;
  },
  get sidebarW() {
    return settings().window.sidebarW;
  },
  set sidebarW(v: number) {
    settings().window.sidebarW = v;
  },
  get panel(): Panel {
    return settings().window.panel;
  },
  set panel(v: Panel) {
    settings().window.panel = v;
  },
};

function savePrefs() {
  saveSettings(settings());
}

const $ = (id: string) => document.getElementById(id)!;
const tabsEl = $("tabs");
const viewsEl = $("views");
const pageInput = $("page-input") as HTMLInputElement;
const win = getCurrentWindow();
// extra windows (タブを新しいウィンドウで開く) open what their URL says and
// leave the session and the remembered window layout to the main one
const isMainWindow = win.label === "main";
const startParams = new URLSearchParams(location.search);

// ---- tabs: a document, or a file that couldn't be opened ----

// a tab shows a document, a file that couldn't be opened, or the home
// screen (a new tab: picking a file there turns it into that document)
type Tab = { path: string; title: string } & (
  | { kind: "doc"; view: DocView; password?: string; stamp?: [number, number] | null }
  | { kind: "error"; el: HTMLElement }
  | { kind: "home" }
);

const HOME_TITLE = tr("ホーム");

const tabs: Tab[] = [];
let active: Tab | null = null;
const startEl = document.createElement("div");
startEl.className = "start";
viewsEl.append(startEl);

const activeView = () => (active?.kind === "doc" ? active.view : null);

const TAB_DRAG_SLOP = 6;

function renderTabs() {
  tabsEl.replaceChildren(
    ...tabs.map((t) => {
      const el = document.createElement("div");
      el.className = "tab" + (t === active ? " active" : "") + (t.kind === "doc" && isDirty(t.view) ? " dirty" : "");
      el.role = "tab";
      el.ariaSelected = String(t === active);
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = t.title;
      if (t.kind === "home") el.append(icon("home", "tab-ic"));
      const x = document.createElement("button");
      x.className = "x";
      x.ariaLabel = tr("閉じる");
      x.title = tr("閉じる (Ctrl+W)");
      x.append(icon("dismiss"));
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        closeTab(t);
      });
      el.append(name, x);
      el.addEventListener("mousedown", (e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeTab(t);
        }
      });
      el.addEventListener("click", () => activate(t));
      // drag sideways to reorder (pointer events: Tauri's file drop takes
      // over HTML drag and drop on Windows)
      el.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || (e.target as HTMLElement).closest(".x")) return;
        const startX = e.clientX;
        let moving = false;
        const move = (ev: PointerEvent) => {
          if (!moving && Math.abs(ev.clientX - startX) < TAB_DRAG_SLOP) return;
          if (!moving) {
            moving = true;
            el.classList.add("dragging");
          }
          // the tab under the pointer swaps places with this one
          const over = [...tabsEl.children].find((c) => {
            const r = c.getBoundingClientRect();
            return ev.clientX >= r.left && ev.clientX < r.right;
          });
          const to = over ? [...tabsEl.children].indexOf(over) : -1;
          const from = tabs.indexOf(t);
          if (to >= 0 && to !== from) {
            tabs.splice(from, 1);
            tabs.splice(to, 0, t);
            tabsEl.insertBefore(el, to > from ? over!.nextSibling : over!);
          }
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          if (moving) {
            el.classList.remove("dragging");
            saveSession();
          }
        };
        // on the window: a quick drag's first move is already over another tab
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      });
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        tabMenu(t, e.clientX, e.clientY);
      });
      return el;
    }),
  );
}

function activate(t: Tab | null) {
  if (t !== active && readingNow()) stopReadAloud();
  active = t;
  showOrganizerFor(t?.kind === "doc" ? t.view : null);
  queueMicrotask(renderAnnotBar);
  requestAnimationFrame(() =>
    tabsEl.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" }),
  );
  for (const x of tabs) {
    if (x.kind === "doc") x.view.show(x === t);
    else if (x.kind === "error") x.el.hidden = x !== t;
  }
  // the home screen: no tab at all, or a home tab, which the file picked
  // there replaces
  const home = t === null || t.kind === "home";
  startEl.hidden = !home;
  if (home) {
    const into = t ?? undefined;
    renderStart(startEl, {
      open: (p) => openPath(p, undefined, into),
      openDialog: () => openWithDialog(into),
      settings: () => showSettings(),
    });
  }
  showDoc(activeView());
  setFindView(activeView());
  renderTabs();
  updateChrome();
  win.setTitle(t ? `${t.title} — SugotraPDF` : "SugotraPDF").catch(() => {});
  saveSession();
}

// releases a tab's view and document (it's already out of tabs, or about to be replaced)
function disposeTab(t: Tab) {
  clearTimeout(positionTimer);
  positionTimer = 0;
  if (t.kind === "doc") {
    if (presentSaved?.view === t.view) {
      togglePresentation();
    }
    rememberRecent(t.path, t.view.currentPage, t.view.pageCount, t.view.viewState);
    forgetDoc(t.view);
    forgetAnnots(t.view);
    dropOrganizer(t.view);
    t.view.destroy();
    closeDoc(t.view.info.id).catch(() => {});
    pendingStamp.delete(t);
  } else if (t.kind === "error") {
    t.el.remove();
  }
}

// paths of closed tabs, newest last, for Ctrl+Shift+T
const closedPaths: string[] = [];

// closes a tab, asking first when it has unsaved annotations
async function closeTab(t: Tab, ask = true) {
  if (ask && !(await confirmClose(t))) return;
  const i = tabs.indexOf(t);
  if (i < 0) return;
  tabs.splice(i, 1);
  if (t.kind === "doc") closedPaths.push(t.path);
  disposeTab(t);
  if (active === t) activate(tabs[Math.min(i, tabs.length - 1)] ?? null);
  else renderTabs();
}

// closes every tab that keep() rejects
// one at a time, so each unsaved one asks in turn; Cancel stops there
async function closeTabs(keep: (t: Tab, i: number) => boolean) {
  for (const [i, t] of [...tabs.entries()].reverse()) {
    if (keep(t, i)) continue;
    const before = tabs.length;
    await closeTab(t);
    if (tabs.length === before) return;
  }
}

function moveTab(d: 1 | -1) {
  if (!active) return;
  const i = tabs.indexOf(active);
  const j = i + d;
  if (j < 0 || j >= tabs.length) return;
  [tabs[i], tabs[j]] = [tabs[j], tabs[i]];
  renderTabs();
}

function tabMenu(t: Tab, x: number, y: number) {
  const i = tabs.indexOf(t);
  showMenu({ x, y }, [
    { label: tr("閉じる"), icon: "dismiss", note: "Ctrl+W", run: () => closeTab(t) },
    {
      label: tr("別のアプリで開く…"),
      disabled: t.kind !== "doc",
      run: () => invoke("open_with", { path: t.path }).catch(() => toast(tr("開けませんでした"))),
    },
    {
      label: tr("新しいウィンドウで開く"),
      note: "Ctrl+Shift+N",
      disabled: t.kind !== "doc",
      run: () => openInNewWindow(t, true),
    },
    { label: tr("他のタブを閉じる"), disabled: tabs.length < 2, run: () => closeTabs((x) => x === t) },
    { label: tr("右側のタブを閉じる"), disabled: i >= tabs.length - 1, run: () => closeTabs((_, j) => j <= i) },
    "separator",
    { label: tr("再読み込み"), icon: "reload", note: "R", disabled: t.kind !== "doc", run: () => reloadTab(t) },
    {
      label: tr("フォルダを開く"),
      icon: "folderOpen",
      disabled: t.kind === "home",
      run: () => revealItemInDir(t.path).catch(() => {}),
    },
    {
      label: tr("パスをコピー"),
      icon: "copy",
      disabled: t.kind === "home",
      run: () => copyText(t.path, tr("パスをコピーしました")),
    },
  ]);
}

function cycleTab(dir: 1 | -1) {
  if (tabs.length < 2 || !active) return;
  const i = tabs.indexOf(active);
  activate(tabs[(i + dir + tabs.length) % tabs.length]);
}

// ---- opening ----

const OPEN_ERRORS: Record<string, string> = {
  not_found: tr("ファイルが見つかりません"),
  unsupported: tr("ファイルが壊れているか、対応していない形式です"),
};

// a failed open is shown inside its tab; the other tabs stay usable. An
// encrypted file asks for its password right there, not in a dialog.
function errorTab(path: string, reason: string): Tab {
  const el = document.createElement("div");
  el.className = "open-error";
  const box = document.createElement("form");
  box.className = "open-error-box";
  const tab: Tab = { kind: "error", path, title: baseName(path), el };
  const needsPassword = reason === "needs_password" || reason === "wrong_password";

  const h = document.createElement("h2");
  h.className = "subtitle";
  const file = document.createElement("p");
  file.className = "file";
  file.textContent = path;

  if (!needsPassword) {
    h.append(icon("documentError", "danger"), tr("この文書を開けませんでした"));
    const p = document.createElement("p");
    p.textContent = OPEN_ERRORS[reason] ?? OPEN_ERRORS.unsupported;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "primary";
    b.textContent = tr("別のファイルを開く");
    b.addEventListener("click", () => openWithDialog(tab));
    box.append(h, p, file, b);
  } else {
    h.append(icon("lock"), tr("パスワードで保護されています"));
    const input = document.createElement("input");
    input.type = "password";
    input.className = "field password";
    input.ariaLabel = tr("パスワード");
    input.autocomplete = "off";
    const wrong = document.createElement("p");
    wrong.className = "wrong";
    wrong.textContent = reason === "wrong_password" ? tr("パスワードが違います。") : "";
    const b = document.createElement("button");
    b.type = "submit";
    b.className = "primary";
    b.textContent = tr("開く");
    box.addEventListener("submit", (e) => {
      e.preventDefault();
      if (input.value) openPath(path, input.value, tab);
    });
    box.append(h, file, input, wrong, b);
    requestAnimationFrame(() => input.focus());
  }
  el.append(box);
  viewsEl.append(el);
  return tab;
}

// a link in the document was clicked
function followLink(view: DocView, link: Link) {
  if (link.page > 0) {
    view.navigateTo(link.page);
    return;
  }
  // only web and mail links leave the app; never launch files from a document
  if (/^(https?:|mailto:)/i.test(link.url)) {
    openUrl(link.url).catch(() => toast(tr("リンクを開けませんでした")));
  } else if (link.url) {
    toast(tr("このリンクは開けません"));
  }
}

function linkHost(url: string): string | undefined {
  try {
    return new URL(url, "https://x").host || undefined;
  } catch {
    return undefined;
  }
}

let positionTimer = 0;

// opens path in a new tab, or in place of replace (a tab that asked for a
// password, or the one stepping to the next file in its folder)
async function openPath(path: string, password?: string, replace?: Tab) {
  // older history and sessions may hold Windows' \\?\ form of the path
  path = path.replace(/^\\\\\?\\UNC\\/, "\\\\").replace(/^\\\\\?\\/, "");
  const existing = tabs.find((t) => t.path === path && t.kind === "doc");
  if (existing) {
    // the home tab it was picked from has done its job
    if (replace?.kind === "home") closeTab(replace);
    activate(existing);
    return;
  }

  let info;
  try {
    info = await openDoc(path, password);
  } catch (e) {
    putTab(errorTab(path, String(e)), replace);
    return;
  }
  const tab = docTab(path, info, password);
  putTab(tab, replace);
  const page = settings().open.rememberPerFile ? lastPage(path) : 1;
  tab.view.goToPage(page);
  rememberRecent(path, page, tab.view.pageCount, undefined, true);
  saveSession();
}

// how a file opened for the first time is shown (settings: 文書を開くとき)
function defaultViewState(): ViewState {
  const o = settings().open;
  return {
    layout: {
      columns: o.layout === "single" ? 1 : 2,
      cover: o.layout === "book",
      continuous: o.continuous,
      rtl: false,
    },
    zoom: o.zoom,
    rot: 0,
  };
}

// ---- session: the open tabs, reopened at the next start ----

const SESSION_KEY = "session";

interface Session {
  tabs: string[];
  active: number;
}

// off until startup has restored the last session, so the empty window
// shown first doesn't overwrite it
let sessionReady = false;

function saveSession() {
  if (!sessionReady || !isMainWindow) return;
  const docs = tabs.filter((t) => t.kind === "doc");
  const s: Session = { tabs: docs.map((t) => t.path), active: active ? docs.findIndex((t) => t === active) : -1 };
  invoke("kv_set", { key: SESSION_KEY, value: JSON.stringify(s) }).catch(() => {});
}

async function restoreSession(): Promise<boolean> {
  const raw = await invoke<string | null>("kv_get", { key: SESSION_KEY }).catch(() => null);
  let s: Session | null = null;
  try {
    s = raw ? JSON.parse(raw) : null;
  } catch {
    s = null;
  }
  if (!s || s.tabs.length === 0) return false;
  for (const p of s.tabs) await openPath(p);
  const want = tabs.find((t) => t.path === s!.tabs[s!.active]);
  if (want) activate(want);
  return true;
}

// puts tab where replace was (closing that), or at the end
function putTab(tab: Tab, replace?: Tab) {
  const i = replace ? tabs.indexOf(replace) : -1;
  if (i >= 0 && replace) {
    disposeTab(replace);
    tabs[i] = tab;
  } else {
    tabs.push(tab);
  }
  activate(tab);
}

// a tab for an opened document, its view mounted and wired up
function docTab(path: string, info: DocInfo, password?: string): Tab & { kind: "doc" } {
  const view = new DocView(info);
  loadSigs(view);
  const saved = settings().open.rememberPerFile ? lastView(path) : undefined;
  view.restoreViewState(saved ?? defaultViewState());
  const tab: Tab & { kind: "doc" } = { kind: "doc", path, title: info.title, view, password, stamp: null };
  fileStamp(path).then((st) => (tab.stamp = st));
  view.onChange = () => {
    if (tab !== active) return;
    updateChrome();
    syncSidebar();
    // remember where reading stopped, for the start screen
    clearTimeout(positionTimer);
    positionTimer = window.setTimeout(
      () => rememberRecent(path, view.currentPage, view.pageCount, view.viewState),
      SAVE_POSITION_MS,
    );
  };
  view.onLink = (l) => followLink(view, l);
  view.onPageClick = clearFind;
  view.el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    pageMenu(view, e);
  });
  view.onAnnotSelect = () => refreshAnnotPanel();
  view.onDrawn = (d) => drawn(view, d);
  view.onAnnotRect = (a, r) => setAnnotRect(view, a, r);
  view.onFieldClick = (f, page, e) => fieldClick(view, f, page, e.clientX, e.clientY);
  view.onDrawing = (tool, pts) => {
    if (tool !== "measure") return;
    measured = lengthText(pts);
    const m = document.querySelector(".ab-measure");
    if (m) m.textContent = measured;
    else renderAnnotBar();
  };
  // with a SyncTeX file next to it, a double click goes to the source
  checkSync(view);
  view.onPageDoubleClick = (page, x, y) => {
    if (!hasSync(view)) return false;
    runInverseSearch(view, page, x, y);
    return true;
  };
  loadAnnots(view);
  view.mount(viewsEl);
  return tab;
}

// ---- annotations: menus, tools, saving ----

const MARKUPS: [AnnotKind, string, string?][] = [
  ["underline", tr("下線"), "U"],
  ["strikeout", tr("取り消し線")],
  ["squiggly", tr("波線")],
  ["redact", tr("墨消し")],
];

let stampIcon = STAMPS[0].icon;

// right-click on the page: on a selection, mark it up (colors in a row);
// on an annotation, its menu; elsewhere, what can be put there
function pageMenu(view: DocView, e: MouseEvent) {
  const a = view.annotAtEvent(e);
  if (a && !view.hasSelection) {
    view.selectAnnot(a);
    refreshAnnotPanel();
    annotMenu(view, a, e.clientX, e.clientY, () => editAnnotText(view, a));
    return;
  }
  const link = view.linkAtEvent(e);
  if (link && !view.hasSelection) {
    const target = link.url || tr("{0} ページ", link.page);
    showMenu({ x: e.clientX, y: e.clientY }, [
      {
        label: link.url ? tr("リンクを開く") : tr("{0} ページへ移動", link.page),
        icon: "arrowRight",
        note: link.url ? linkHost(link.url) : undefined,
        run: () => followLink(view, link),
      },
      {
        label: link.url ? tr("リンク先をコピー") : tr("ページ番号をコピー"),
        icon: "copy",
        run: () => copyText(link.url || String(link.page), tr("「{0}」をコピーしました", target)),
      },
    ]);
    return;
  }
  const can = supportsAnnots(view);
  const spot = view.pageSpotAt(e);
  const ann = settings().annotations;
  if (view.hasSelection) {
    showMenu({ x: e.clientX, y: e.clientY }, [
      {
        label: tr("コピー"),
        icon: "copy",
        note: displayKey(getCommand("edit.copy")),
        run: () => runCommand("edit.copy"),
      },
      {
        label: tr("文字数を数える"),
        run: () =>
          view.selectionText().then((t) => {
            const chars = [...t.replace(/\s/g, "")].length;
            const words = t.trim() ? t.trim().split(/\s+/).length : 0;
            toast(tr("{0} 文字（空白を除く）・{1} 語", chars.toLocaleString(), words.toLocaleString()));
          }),
      },
      {
        label: tr("選んだ範囲に合わせてズーム"),
        note: displayKey(getCommand("zoom.selection")),
        run: () => view.zoomToSelection(),
      },
      {
        label: tr("選択したテキストを検索"),
        icon: "search",
        run: () => view.selectionText().then((t) => openFind(view, t.trim())),
      },
      {
        label: tr("翻訳"),
        note: settings().lookup.translate === "deepl" ? "DeepL" : "Google",
        run: () =>
          view
            .selectionText()
            .then((t) => showTranslation({ x: e.clientX, y: e.clientY }, t, () => showSettings("read"))),
      },
      {
        label: tr("Web で調べる"),
        note: SEARCH_NAMES[settings().lookup.search],
        run: () => view.selectionText().then((t) => webSearch(t)),
      },
      ...(policyAiDisabled
        ? []
        : [
            {
              label: tr("AI に聞く"),
              desc: "",
              run: () =>
                view.selectionText().then((t) => {
                  if (!prefs.sidebar) runCommand("view.sidebar");
                  askAi(view, t);
                }),
            },
          ]),
      {
        label: tr("読み上げる"),
        icon: "speaker",
        run: () => view.selectionText().then((t) => readText(view, t).then((m) => m && toast(m))),
      },
      ...(can
        ? [
            "separator" as const,
            {
              swatches: COLORS.map((c) => ({
                ...c,
                on: c.hex === ann.highlight,
                run: () => highlight(view, c.hex),
              })),
            },
            ...MARKUPS.map(([kind, label, key]) => ({
              label,
              note: key,
              desc: kind === "redact" ? tr("下の内容を完全に消す") : undefined,
              run: () => markupWith(view, kind),
            })),
          ]
        : []),
    ]);
    return;
  }
  const at = (tool: Tool) => () => {
    if (!spot) return;
    drawn(view, {
      tool,
      page: spot.page,
      rect: [spot.x, spot.y, tool === "note" ? 20 : 160, tool === "note" ? 20 : 40],
    });
  };
  showMenu({ x: e.clientX, y: e.clientY }, [
    { label: tr("ここにメモを付ける"), icon: "note", disabled: !can || !spot, run: at("note") },
    { label: tr("ここにテキストを書く"), icon: "textbox", disabled: !can || !spot, run: at("freetext") },
    { label: tr("注釈ツール"), icon: "pen", note: "Ctrl+E", disabled: !can, run: () => showAnnotBar(view, true) },
    {
      label: tr("ここにファイルを添付…"),
      icon: "copy",
      disabled: !can || !spot,
      run: () => spot && attachHere(view, spot.page, spot.x, spot.y),
    },
    {
      label: tr("ここから読み上げ"),
      icon: "speaker",
      note: "Ctrl+Shift+U",
      disabled: !spot,
      run: () => spot && readFrom(view, spot.page, spot).then((m) => m && toast(m)),
    },
    ...(hasSync(view) && spot
      ? [
          {
            label: tr("ソースの該当行を開く"),
            note: tr("ダブルクリック"),
            desc: tr("SyncTeX 逆検索"),
            run: () => runInverseSearch(view, spot.page, spot.x, spot.y),
          },
        ]
      : []),
    "separator",
    { label: tr("しおりを付ける"), icon: "bookmarkAdd", note: "Ctrl+B", run: () => runCommand("mark.add") },
    { label: tr("すべて選択"), note: "Ctrl+A", run: () => runCommand("edit.selectAll") },
  ]);
}

async function highlight(view: DocView, color: string) {
  if (color !== settings().annotations.highlight) updateSettings((s) => (s.annotations.highlight = color));
  if (!(await markup(view, "highlight", color))) toast(tr("先にテキストを選択してください"));
}

async function redactNow(view: DocView) {
  if (!hasRedactions(view)) return;
  await applyRedactions(view);
  renderAnnotBar();
}

async function markupWith(view: DocView, kind: AnnotKind) {
  if (!(await markup(view, kind, settings().annotations.ink))) {
    toast(tr("先にテキストを選択してください"));
    return;
  }
  // the bar shows the pending marks and the button that applies them
  if (kind === "redact") renderAnnotBar();
}

// ---- the annotation bar ----
// Every tool in one row, the colors beside them, and under them a line that
// says what to do now (or what's pending). It replaces the submenus and the
// toasts that explained the tools. Ctrl+E or the toolbar's pen shows it; Esc
// ends the tool, then hides it.

const BAR_TOOLS: [Tool, IconName][] = [
  ["note", "note"],
  ["freetext", "textbox"],
  ["square", "square"],
  ["circle", "circle"],
  ["line", "line"],
  ["ink", "ink"],
  ["polygon", "polygon"],
  ["polyline", "polyline"],
  ["caret", "caret"],
  ["measure", "line"],
  ["snip", "copy"],
  ["stamp", "stamp"],
  ["sign", "signature"],
  ["redact", "redact"],
];

// shorter names where the bar is tight
const BAR_NAMES: Partial<Record<Tool, string>> = {
  freetext: tr("テキスト"),
  redact: tr("墨消し"),
  caret: tr("挿入"),
  measure: tr("計測"),
  snip: tr("範囲を画像に"),
};

// the テキスト tool's ready-made text, "" = type it
let snippet = "";

function expandSnippet(sn: string) {
  const now = new Date();
  const loc = lang === "ja" ? "ja-JP" : undefined;
  return sn
    .replace(/\{date\}/g, now.toLocaleDateString(loc))
    .replace(/\{time\}/g, now.toLocaleTimeString(loc, { hour: "2-digit", minute: "2-digit" }));
}

// the measure tool's last result, shown in the bar's line
let measured = "";

function lengthText(pts: number[]) {
  const [x1, y1, x2, y2] = pts;
  const pt = Math.hypot(x2 - x1, y2 - y1);
  const mm = (pt * 25.4) / 72;
  return tr("{0} mm（{1} in・{2} pt）", mm.toFixed(1), (pt / 72).toFixed(2), pt.toFixed(0));
}

const TOOL_HOW: Record<Tool, string> = {
  note: tr("クリックしてメモを置く"),
  freetext: tr("クリックして文字を入力"),
  square: tr("ドラッグで四角を描く"),
  circle: tr("ドラッグで円を描く"),
  line: tr("ドラッグで線を引く"),
  ink: tr("ドラッグで書く"),
  polygon: tr("クリックで頂点を追加、ダブルクリックか Enter で確定"),
  polyline: tr("クリックで点を追加、ダブルクリックか Enter で確定"),
  caret: tr("クリックで挿入記号を置く"),
  measure: tr("ドラッグで 2 点間を計測"),
  snip: tr("ドラッグした範囲を画像としてコピー"),
  certsign: tr("ドラッグで署名の枠を描く"),
  stamp: tr("種類を選び、クリックで押す"),
  sign: tr("クリックで署名を置く（ドラッグで大きさを指定）"),
  redact: tr("ドラッグで墨消しの範囲を指定（「適用」で確定）"),
};

let annotBarOn = false;
let signatureNow: string | null = null; // loaded at start, then kept in step
getSignature().then((s) => (signatureNow = s));
const annotBar = document.createElement("div");
annotBar.className = "annot-bar";
annotBar.role = "toolbar";
annotBar.ariaLabel = tr("注釈ツール");
annotBar.hidden = true;
$("views").append(annotBar);

function showAnnotBar(view: DocView | null, on: boolean) {
  if (on && view && !supportsAnnots(view)) {
    toast(tr("この形式には注釈を付けられません"));
    return;
  }
  annotBarOn = on;
  if (!on && view?.activeTool) view.setTool(null);
  if (!on) {
    cleanupSignPlan(pendingCertSign?.plan ?? null);
    pendingCertSign = null;
  }
  renderAnnotBar();
}

function startTool(view: DocView, tool: Tool | null) {
  if (tool && !supportsAnnots(view)) {
    toast(tr("この形式には注釈を付けられません"));
    return;
  }
  if (tool !== "certsign") {
    cleanupSignPlan(pendingCertSign?.plan ?? null);
    pendingCertSign = null;
  }
  view.setTool(tool);
  if (tool) annotBarOn = true;
  renderAnnotBar();
}

function renderAnnotBar() {
  const view = activeView();
  const pending = view ? (annotState(view)?.list ?? []).filter((a) => a.type === "redact").length : 0;
  annotBar.hidden = !view || !(annotBarOn || pending > 0);
  if (annotBar.hidden || !view) return;
  const tool = view.activeTool;

  const tools = document.createElement("div");
  tools.className = "ab-row";
  if (annotBarOn) {
    for (const [t, ic] of BAR_TOOLS) {
      const b = document.createElement("button");
      b.className = "ab-tool" + (tool === t ? " on" : "");
      b.ariaPressed = String(tool === t);
      b.append(icon(ic), BAR_NAMES[t] ?? TOOL_NAMES[t]);
      b.title = TOOL_HOW[t];
      b.addEventListener("click", () => startTool(view, tool === t ? null : t));
      tools.append(b);
    }
    const sep = document.createElement("span");
    sep.className = "ab-sep";
    tools.append(sep);
    for (const c of INK_COLORS) {
      const b = document.createElement("button");
      b.className = "ab-color" + (c.hex === settings().annotations.ink ? " on" : "");
      b.title = c.name;
      b.ariaLabel = tr("色: {0}", c.name);
      b.style.setProperty("--c", c.hex);
      b.addEventListener("click", () => updateSettings((s) => (s.annotations.ink = c.hex)).then(renderAnnotBar));
      tools.append(b);
    }
    const close = document.createElement("button");
    close.className = "ab-close";
    close.title = tr("閉じる (Esc)");
    close.ariaLabel = tr("注釈ツールを閉じる");
    close.append(icon("dismiss"));
    close.addEventListener("click", () => showAnnotBar(view, false));
    tools.append(close);
  }

  // the line that explains
  const help = document.createElement("div");
  help.className = "ab-help caption";
  if (tool === "sign") {
    const sig = signatureNow;
    if (!sig) {
      // no signature yet: the pad takes the place of the hint
      annotBar.replaceChildren(
        tools,
        signaturePad(async () => {
          signatureNow = await getSignature();
          renderAnnotBar();
        }),
      );
      return;
    }
    const img = document.createElement("img");
    img.className = "ab-sig";
    img.src = sig;
    img.alt = tr("保存した署名");
    const redo = document.createElement("button");
    redo.className = "ab-chip";
    redo.textContent = tr("書き直す");
    redo.addEventListener("click", async () => {
      await forgetSignature();
      signatureNow = null;
      renderAnnotBar();
    });
    help.append(img, redo);
  }
  if (tool === "freetext") {
    // ready-made text: picked, the next click places it
    for (const sn of ["", ...settings().annotations.snippets]) {
      const b = document.createElement("button");
      b.className = "ab-chip" + (sn === snippet ? " on" : "");
      b.textContent = sn ? expandSnippet(sn) : tr("自分で書く");
      b.addEventListener("click", () => {
        snippet = sn;
        renderAnnotBar();
      });
      help.append(b);
    }
  }
  if (tool === "stamp") {
    for (const st of STAMPS) {
      const b = document.createElement("button");
      b.className = "ab-chip" + (st.icon === stampIcon ? " on" : "");
      b.textContent = st.name;
      b.addEventListener("click", () => {
        stampIcon = st.icon;
        renderAnnotBar();
      });
      help.append(b);
    }
  }
  if (tool === "measure" && measured) {
    const m = document.createElement("b");
    m.className = "ab-measure";
    m.textContent = measured;
    help.append(m);
  }
  const text = document.createElement("span");
  text.textContent = tool
    ? tr("{0}。Esc で終了", TOOL_HOW[tool])
    : annotBarOn
      ? tr("テキストの装飾は、選択して右クリック")
      : "";
  if (text.textContent) help.append(text);
  if (pending > 0) {
    const p = document.createElement("span");
    p.className = "ab-pending";
    p.textContent = tr("墨消し {0} か所（保存までは元に戻せます）", pending);
    const apply = document.createElement("button");
    apply.className = "ab-apply";
    apply.textContent = tr("墨消しを適用");
    apply.addEventListener("click", () => redactNow(view));
    help.append(p, apply);
  }
  annotBar.replaceChildren(...(annotBarOn ? [tools] : []), help);
}

async function drawn(view: DocView, d: Drawn) {
  if (d.tool === "certsign") {
    const p = pendingCertSign;
    pendingCertSign = null;
    startTool(view, null);
    if (p && p.tab.kind === "doc" && p.tab.view === view) await finishCertSign(p.tab, p.plan, d.page, d.rect);
    return;
  }
  if (d.tool === "sign") {
    await placeSignature(view, d.page, d.rect);
    startTool(view, null);
    return;
  }
  if (d.tool === "measure") {
    const [x, y, w, h] = d.rect;
    measured = lengthText([x, y, x + w, y + h]);
    renderAnnotBar();
    return;
  }
  if (d.tool === "snip") {
    await snip(view, d.page, d.rect);
    return;
  }
  const ink = settings().annotations.ink;
  const kind: AnnotKind = d.tool === "note" ? "text" : (d.tool as AnnotKind);
  const color = d.tool === "note" ? settings().annotations.highlight : ink;
  let extra: { text?: string; counts?: number[]; pts?: number[] } = {};
  if (d.tool === "stamp") extra = { text: stampIcon };
  if (d.tool === "freetext" && snippet) extra = { text: expandSnippet(snippet) };
  if ((d.tool === "polygon" || d.tool === "polyline") && d.strokes) {
    extra = { counts: [d.strokes[0].length / 2], pts: d.strokes[0] };
  }
  if (d.tool === "ink" && d.strokes) {
    extra = { counts: d.strokes.map((s) => s.length / 2), pts: d.strokes.flat() };
  }
  const a = await create(view, kind, d.page, d.rect, color, extra);
  // a note or a text box is for writing: open it (a snippet is already written)
  if (a && (d.tool === "note" || (d.tool === "freetext" && !snippet))) {
    view.selectAnnot(a);
    editAnnotText(view, a);
  }
  // shapes, ink and redaction keep the tool for the next one; notes, boxes
  // and stamps end it
  if (d.tool === "note" || d.tool === "freetext" || d.tool === "stamp") startTool(view, null);
  else renderAnnotBar();
}

// a page region as an image on the clipboard (and to a file if asked)
async function snip(view: DocView, page: number, rect: [number, number, number, number]) {
  const [x, y, w, h] = rect;
  if (w < 4 || h < 4) return;
  const zoom = (SNIP_DPI / 72) * (window.devicePixelRatio > 1 ? 1 : 1);
  const bmp = await requestTile({ doc: view.info.id, page, zoom, x, y, w, h, rot: 0 }, 0).done;
  if (!bmp) return toast(tr("画像にできませんでした"));
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  c.getContext("2d")!.drawImage(bmp, 0, 0);
  bmp.close();
  const blob = await c.convertToBlob({ type: "image/png" });
  let copied = false;
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    copied = true;
  } catch {
    copied = false;
  }
  toast(
    copied ? tr("範囲を画像でコピーしました（{0} dpi）", SNIP_DPI) : tr("クリップボードに入れられませんでした"),
    copied ? "success" : "info",
    {
      label: tr("保存…"),
      run: async () => {
        const dest = await saveDialog({
          defaultPath: `${view.info.title.replace(/\.[^.]+$/, "")}-p${page}.png`,
          filters: [{ name: "PNG", extensions: ["png"] }],
        });
        if (!dest) return;
        const bytes = [...new Uint8Array(await blob.arrayBuffer())];
        await invoke("write_bytes", { path: dest, bytes }).catch(() => toast(tr("保存できませんでした")));
      },
    },
  );
}

const SNIP_DPI = 200;

// the signature into rect, keeping its shape: as wide as rect, centered
// on it (a click gives the default box, a drag the reader's)
async function placeSignature(view: DocView, page: number, rect: [number, number, number, number]) {
  const sig = await getSignature();
  if (!sig) {
    startTool(view, "sign");
    return;
  }
  const aspect = await signatureAspect(sig);
  let [x, y, w, h] = rect;
  if (w / h > aspect) {
    const nw = h * aspect;
    x += (w - nw) / 2;
    w = nw;
  } else {
    const nh = w / aspect;
    y += (h - nh) / 2;
    h = nh;
  }
  if (!(await createImage(view, page, [x, y, w, h], signatureBytes(sig)))) toast(tr("署名を置けませんでした"));
}

// a note's or box's text, or a markup's memo, in the 注釈 panel
function editAnnotText(view: DocView, a: Annot) {
  const st = annotState(view);
  if (!st) return;
  st.editing = a.id;
  showPanel("annots");
}

// ---- form fields ----

async function fieldChanged(view: DocView, page: number) {
  view.refreshFields(page);
  await annotChanged(view, [page]);
}

function fieldClick(view: DocView, f: Field, page: number, x: number, y: number) {
  const id = view.info.id;
  switch (f.kind) {
    case "checkbox":
    case "radio":
      forms.toggle(id, page, f.id).then(() => fieldChanged(view, page));
      return;
    case "combo":
    case "list":
      showMenu(
        { x, y },
        f.options.map((o) => ({
          label: o || tr("（空欄）"),
          checked: o === f.value,
          run: () => forms.set(id, page, f.id, o).then(() => fieldChanged(view, page)),
        })),
      );
      return;
    case "text":
      editText(view, f, page);
      return;
    case "signature":
      // the saved signature into the field; without one, the pad
      if (signatureNow) placeSignature(view, page, f.r);
      else startTool(view, "sign");
      return;
    default:
      return;
  }
}

function editText(view: DocView, f: Field, page: number) {
  view.editField(page, f, async (value, next) => {
    if (value !== f.value) {
      await forms.set(view.info.id, page, f.id, value);
      await fieldChanged(view, page);
    }
    if (next !== 0) nextTextField(view, f, page, next);
  });
}

// Tab: the next text field in reading order, onto the next pages
async function nextTextField(view: DocView, from: Field, page: number, d: 1 | -1) {
  const order = (list: Field[]) =>
    list.filter((x) => x.kind === "text" && !x.readonly).sort((a, b) => a.r[1] - b.r[1] || a.r[0] - b.r[0]);
  let fields = order(await forms.list(view.info.id, page));
  let i = fields.findIndex((x) => x.id === from.id);
  for (let p = page; p >= 1 && p <= view.pageCount;) {
    const target = fields[i + d];
    if (target) {
      editText(view, target, p);
      return;
    }
    p += d;
    if (p < 1 || p > view.pageCount) return;
    fields = order(await forms.list(view.info.id, p));
    i = d > 0 ? -1 : fields.length;
  }
}

// ---- screen snips: Windows' snipping UI, the result opened in a tab ----

function saveErrorMessage(e: unknown): string {
  const s = String(e);
  if (s.includes("save:permission")) return tr("保存できませんでした（書き込み権限がありません）");
  return tr("保存できませんでした");
}

function snipErrorMessage(e: unknown): string {
  const s = String(e);
  if (s.includes("snip:windows_only")) return tr("画面の切り取りは Windows のみ");
  if (s.includes("snip:busy")) return tr("切り取り中です");
  return tr("画面を切り取れませんでした");
}

async function screenSnip() {
  const path = await invoke<string | null>("screen_snip").catch((e) => {
    toast(snipErrorMessage(e));
    return null;
  });
  if (!path) return;
  await getCurrentWindow()
    .setFocus()
    .catch(() => {});
  await openPath(path);
}

// ---- digital signatures (certificate) ----

const sigsOf = new WeakMap<DocView, SigInfo[]>();

function loadSigs(view: DocView) {
  if (!/\.pdf$/i.test(view.info.path)) return;
  signatures(view.info.id).then((s) => {
    sigsOf.set(view, s);
    if (activeView() === view) updateChrome();
  });
}

$("sig-badge").addEventListener("click", () => showPanel("info"));

let pendingCertSign: { tab: Tab; plan: SignPlan } | null = null;

async function certSign(t: Tab) {
  if (t.kind !== "doc") return;
  if (!/\.pdf$/i.test(t.path)) {
    toast(tr("電子署名は PDF だけに付けられます"));
    return;
  }
  const plan = await askCertSign(t.view.info.id, t.path);
  if (!plan) return;
  if (plan.field !== null) {
    await finishCertSign(t, plan, 1, null);
    return;
  }
  pendingCertSign = { tab: t, plan };
  startTool(t.view, "certsign");
}

async function finishCertSign(
  t: Tab & { kind: "doc" },
  plan: SignPlan,
  page: number,
  rect: [number, number, number, number] | null,
) {
  try {
    await signWith(t.view.info.id, plan, page, rect);
    // the signature is written into the file by saving
    await saveDoc(t.view, plan.dest);
  } catch (e) {
    toast(String(e).includes("save:") ? saveErrorMessage(e) : signErrorMessage(e));
    return;
  }
  toast(tr("署名しました"), "success");
  if (samePath(plan.dest, t.path)) await reloadTab(t);
  else openPath(plan.dest, undefined, t);
}

// ---- saving ----

// Ctrl+Shift+S (SumatraPDF's "save annotations"): into the file itself
async function saveAnnotations(t: Tab) {
  if (t.kind !== "doc") return false;
  try {
    await saveDoc(t.view, t.path);
  } catch (e) {
    toast(saveErrorMessage(e));
    return false;
  }
  t.stamp = await fileStamp(t.path);
  pendingStamp.delete(t);
  toast(tr("保存しました"), "success");
  return true;
}

function organize(t: Tab) {
  if (t.kind !== "doc") return;
  openOrganizer(t.view, t.path, t.password, {
    dirty: () => isDirty(t.view),
    saveAnnots: () => saveAnnotations(t),
    toast: (m) => toast(m),
    written: (dest, inPlace) => {
      if (inPlace) {
        reloadTab(t).then(() => toast(tr("ページの整理を保存しました"), "success"));
      } else {
        openPath(dest);
        toast(tr("新しいファイルに保存して開きました"), "success");
      }
    },
  });
}

function exportTab(t: Tab, start?: ExportKind) {
  if (t.kind !== "doc") return;
  openExport(
    {
      id: t.view.info.id,
      path: t.path,
      password: t.password,
      isPdf: /\.pdf$/i.test(t.path),
      pageCount: t.view.pageCount,
      dirty: () => isDirty(t.view),
      saveAnnots: () => saveAnnotations(t),
    },
    {
      openPdf: (path, inPlace, note) => {
        const msg = note ? tr("書き出しました：{0}", note) : tr("書き出しました");
        if (inPlace) reloadTab(t).then(() => toast(msg, "success"));
        else openPath(path).then(() => toast(msg, "success"));
      },
      reveal: (path) => revealItemInDir(path).catch(() => {}),
      toast,
    },
    start,
  );
}

// several images, in the order picked, as a PDF with a page each
async function imagesToPdf() {
  const picked = await openDialog({
    multiple: true,
    filters: [
      {
        name: tr("画像"),
        extensions: ["png", "jpg", "jpeg", "gif", "bmp", "tif", "tiff", "webp", "heic", "avif", "jxl"],
      },
    ],
  });
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  if (paths.length === 0) return;
  paths.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const dest = await saveDialog({
    defaultPath: paths[0].replace(/\.[^./\\]+$/, ".pdf"),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!dest) return;
  try {
    await invoke("export", { op: { kind: "imagesToPdf", paths }, dest, close: [] });
  } catch (e) {
    const m = /bad-image:(\d+)/.exec(String(e));
    toast(m ? tr("「{0}」を読み込めませんでした", baseName(paths[Number(m[1])])) : tr("PDF を作れませんでした"));
    return;
  }
  openPath(dest);
  toast(
    paths.length === 1
      ? tr("1 枚の画像から PDF を作成しました")
      : tr("{0} 枚の画像から PDF を作成しました", paths.length),
    "success",
  );
}

function showSettings(section?: Section) {
  if (settingsOpen()) return;
  openSettings(
    {
      preview: (s) => {
        applyTheme(s);
        applyReading(s);
        applyDensity(s);
      },
      importSumatra,
      aiDisabled: policyAiDisabled,
      policyMessage,
    },
    section,
  );
}

// ---- selected text: search (in the browser); translation is in translate.ts ----

const SEARCH_NAMES = { google: "Google", bing: "Bing", duckduckgo: "DuckDuckGo", wikipedia: "Wikipedia" };

function webSearch(text: string) {
  const t = text.replace(/\s+/g, " ").trim().slice(0, 4000);
  if (!t) return;
  const q = encodeURIComponent(t);
  const wikiLang = lang === "ja" ? "ja" : "en";
  const url = {
    google: `https://www.google.com/search?q=${q}`,
    bing: `https://www.bing.com/search?q=${q}`,
    duckduckgo: `https://duckduckgo.com/?q=${q}`,
    wikipedia: `https://${wikiLang}.wikipedia.org/w/index.php?search=${q}`,
  }[settings().lookup.search];
  openUrl(url).catch(() => toast(tr("ブラウザを開けませんでした")));
}

// ---- LaTeX: SyncTeX ----

async function runInverseSearch(view: DocView, page: number, x: number, y: number) {
  const msg = await inverseSearch(view, page, x, y);
  if (msg === "no-editor") {
    // nothing to run yet: the settings say how to set it
    toast(tr("逆検索のエディタが未設定です（設定 → LaTeX）"));
    showSettings("tex");
  } else if (msg) toast(msg);
}

// an editor's request (command line or DDE): open the PDF, then mark the line
async function forwardSearch(f: Forward) {
  let tab: (Tab & { kind: "doc" }) | undefined;
  if (f.pdf) {
    await openPath(f.pdf);
    tab = tabs.find((t): t is Tab & { kind: "doc" } => t.kind === "doc" && samePath(t.path, f.pdf!));
  } else {
    // no PDF named: whichever open document was built from this source
    for (const t of [active, ...tabs]) {
      if (t?.kind !== "doc") continue;
      const at = await locate(t.view, f);
      if (typeof at !== "string") {
        tab = t;
        break;
      }
    }
  }
  if (!tab) {
    toast(tr("「{0}」から作られた PDF が開かれていません", baseName(f.src)));
    return;
  }
  if (tab !== active) activate(tab);
  const at = await locate(tab.view, f);
  if (typeof at === "string") {
    toast(at);
    return;
  }
  tab.view.showSyncMark(at.p, at.r, settings().tex.keepMark);
}

// what a launch, a second launch or a DDE message asks for
async function handleCli(cli: Cli) {
  if (cli.inverseSearch !== null && cli.inverseSearch !== settings().tex.inverseSearch) {
    const ok = await askConfirm({
      title: tr("逆検索のエディタ設定を変更しますか？"),
      note: cli.inverseSearch,
      ok: tr("変更|shortcut"),
    });
    if (ok) {
      await updateSettings((s) => (s.tex.inverseSearch = cli.inverseSearch ?? ""));
    }
  }
  if (cli.forward) {
    await forwardSearch(cli.forward);
    return;
  }
  for (const f of cli.files) await openPath(f);
  const v = activeView();
  if (v && cli.files.length > 0) {
    if (cli.page) v.navigateTo(cli.page);
    if (cli.search) openFind(v, cli.search);
    if (cli.namedDest) {
      const [page, y] = await invoke<[number, number]>("named_dest", { id: v.info.id, name: cli.namedDest }).catch(
        () => [0, -1] as [number, number],
      );
      if (page > 0) {
        const h = v.info.pages[page - 1]?.[1] ?? 0;
        v.navigateToSpot(page, y > 0 && h > 0 ? y / h : 0);
      } else toast(tr("「{0}」という移動先はこの文書にありません", cli.namedDest));
    }
  }
}

function samePath(a: string, b: string) {
  const norm = (p: string) => (navigator.userAgent.includes("Windows") ? p.replace(/\//g, "\\").toLowerCase() : p);
  return norm(a) === norm(b);
}

// Ctrl+S (SumatraPDF's "save as"): writes PDF updates if dirty, else copies the file
async function saveAs(t: Tab) {
  if (t.kind !== "doc") return;
  const extMatch = /\.([^./\\]+)$/.exec(t.path);
  const ext = extMatch ? extMatch[1].toLowerCase() : "pdf";
  const picked = await saveDialog({
    defaultPath: t.path,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (!picked) return;
  try {
    if (isDirty(t.view)) {
      await saveDoc(t.view, picked);
    } else {
      await invoke("copy_file", { from: t.path, to: picked });
    }
  } catch (e) {
    toast(saveErrorMessage(e));
    return;
  }
  if (samePath(picked, t.path)) {
    t.stamp = await fileStamp(t.path);
    pendingStamp.delete(t);
  }
  toast(tr("保存しました"), "success");
  if (!samePath(picked, t.path)) openPath(picked, t.password, t);
}

// asks before a tab with unsaved changes goes; false: keep it
async function confirmClose(t: Tab): Promise<boolean> {
  if (t.kind !== "doc" || !isDirty(t.view)) return true;
  activate(t);
  const answer = await askSave(t.title);
  if (answer === "cancel") return false;
  if (answer === "save") return saveAnnotations(t);
  return true;
}

// ---- reloading: R, and by itself when the file changes on disk ----

const WATCH_MS = 1500;

// reopens the file in place, keeping page, layout and zoom
async function reloadTab(t: Tab) {
  if (t.kind !== "doc") return;
  let info;
  try {
    info = await openDoc(t.path, t.password);
  } catch {
    // mid-write, or gone: the next change tries again
    return;
  }
  const page = t.view.currentPage;
  const state = t.view.viewState;
  const fresh = docTab(t.path, info, t.password);
  fresh.view.restoreViewState(state);
  const wasActive = t === active;
  const i = tabs.indexOf(t);
  if (i < 0) {
    fresh.view.destroy();
    closeDoc(info.id).catch(() => {});
    return;
  }
  disposeTab(t);
  tabs[i] = fresh;
  if (wasActive) activate(fresh);
  else {
    fresh.view.show(false);
    renderTabs();
  }
  fresh.view.goToPage(page);
}

// polls the open files; a change shows twice in a row (same stamp) before
// it reloads, so a file still being written isn't read half done
const pendingStamp = new Map<Tab, string>();
window.setInterval(async () => {
  if (document.hidden) return;
  for (const t of [...tabs]) {
    if (!settings().open.reloadOnChange) return;
    if (t.kind !== "doc" || t.stamp === undefined || t.stamp === null) continue;
    // reloading would throw away unsaved annotations
    if (isDirty(t.view)) continue;
    const st = await fileStamp(t.path);
    if (!st) continue;
    const key = st.join(":");
    if (key === t.stamp.join(":")) {
      pendingStamp.delete(t);
      continue;
    }
    if (pendingStamp.get(t) !== key) {
      pendingStamp.set(t, key);
      continue;
    }
    pendingStamp.delete(t);
    await reloadTab(t);
    toast(tr("ファイルの変更を読み込みました"));
  }
}, WATCH_MS);

// ---- stepping through the files of a folder (Ctrl+Shift+← / →) ----

async function openSibling(dir: 1 | -1) {
  const t = active;
  if (!t || t.kind !== "doc") return;
  const files = await folderDocs(t.path);
  const i = files.findIndex((f) => samePath(f, t.path));
  const next = files[i + dir];
  if (i < 0 || !next) {
    toast(dir > 0 ? tr("このフォルダの最後のファイルです") : tr("このフォルダの最初のファイルです"));
    return;
  }
  openPath(next, undefined, t);
}

// a document in a window of its own; move: the tab leaves this window
async function openInNewWindow(t: Tab, move: boolean) {
  if (t.kind !== "doc") return;
  const q = new URLSearchParams({ open: t.path, page: String(t.view.currentPage) });
  const w = new WebviewWindow(`w-${Date.now()}`, {
    url: `index.html?${q}`,
    title: t.title,
    width: 1000,
    height: 760,
    decorations: false,
  });
  w.once("tauri://error", () => toast(tr("ウィンドウを開けませんでした")));
  if (move) await closeTab(t);
}

// ---- paste: a copied annotation, else an image from the clipboard ----

let annotCopied = false;

async function pasteInto(v: DocView) {
  if (!supportsAnnots(v)) return toast(tr("この形式の文書には貼り付けられません"));
  // at the pointer when it's over a page, else near the top of the view
  const at =
    v.pointerSpot ??
    v.pageSpotAt({
      clientX: v.el.getBoundingClientRect().left + 80,
      clientY: v.el.getBoundingClientRect().top + 80,
    } as MouseEvent);
  if (!at) return;
  if (annotCopied && (await annots.paste(v.info.id, at.page, at.x, at.y).catch(() => false))) {
    await annotChanged(v, [at.page]);
    return;
  }
  // an image (a screenshot, a copied picture): placed as an image stamp
  try {
    const items = await navigator.clipboard.read();
    for (const it of items) {
      const type = it.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      const blob = await it.getType(type);
      const bytes = [...new Uint8Array(await blob.arrayBuffer())];
      const bmp = await createImageBitmap(blob);
      // 1 px = 0.75 pt, at most 300 pt wide
      const scale = Math.min(0.75, 300 / bmp.width);
      const rect: [number, number, number, number] = [at.x, at.y, bmp.width * scale, bmp.height * scale];
      bmp.close();
      if (await createImage(v, at.page, rect, bytes)) toast(tr("画像を貼り付けました"));
      return;
    }
  } catch {
    // no clipboard access: fall through
  }
  toast(tr("貼り付けるものがありません"));
}

// a file (any kind) embedded in the PDF behind a paperclip at (x, y)
async function attachHere(view: DocView, page: number, x: number, y: number) {
  const path = await openDialog({});
  if (typeof path !== "string") return;
  if (await annots.attachFile(view.info.id, page, x, y, path).catch(() => false)) {
    await annotChanged(view, [page]);
    toast(tr("ファイルを添付しました"), "success");
  } else toast(tr("添付できませんでした"));
}

// Formats SugotraPDF can safely render internally (never ShellExecute arbitrary PDF attachments)
const SAFE_INTERNAL_ATTACHMENT_RE =
  /\.(pdf|epub|xps|oxps|cbz|cbr|cb7|cbt|djvu|djv|mobi|azw3?|fb2|fb2z|fbz|png|jpe?g|gif|tiff?|webp|bmp|txt|md)$/i;

setAttachedFileHandler(async (view, a, how) => {
  const rawName = await annots.attachment(view.info.id, a.id, null).catch(() => null);
  if (rawName === null) return toast(tr("添付ファイルを取り出せませんでした"));
  const name = rawName || "attachment";
  const canOpenInternally = how === "open" && SAFE_INTERNAL_ATTACHMENT_RE.test(name);
  let dest: string | null;
  if (!canOpenInternally) {
    if (how === "open") {
      toast(tr("この形式の添付ファイルは保存してから開いてください"));
    }
    dest = await saveDialog({ defaultPath: name });
    if (!dest) return;
  } else {
    dest = await invoke<string>("temp_path", { name });
  }
  const ok = await annots.attachment(view.info.id, a.id, dest).catch(() => null);
  if (ok === null) return toast(tr("添付ファイルを取り出せませんでした"));
  if (!canOpenInternally)
    toast(tr("保存しました"), "success", { label: tr("フォルダを開く"), run: () => revealItemInDir(dest!) });
  else openPath(dest);
});

// ---- file operations ----

// 名前を変更: the tab lets go of the file, it's renamed, the tab comes back
async function renameFile(t: Tab) {
  if (t.kind !== "doc") return;
  if (isDirty(t.view) && !(await saveAnnotations(t))) return;
  const name = baseName(t.path);
  const dot = name.lastIndexOf(".");
  const next = await askText({
    title: tr("ファイル名を変更"),
    value: name,
    ok: tr("変更"),
    select: [0, dot > 0 ? dot : name.length],
  });
  if (!next || next === name) return;
  if (/[\\/:*?"<>|]/.test(next)) {
    toast(tr('ファイル名に使えない文字が入っています（\\ / : * ? " < > |）'));
    return;
  }
  const to = t.path.slice(0, t.path.length - name.length) + next;
  try {
    await invoke("rename_file", { from: t.path, to, close: [t.view.info.id] });
  } catch (e) {
    const msg = String(e);
    toast(msg.includes("exists") ? tr("同じ名前のファイルがあります") : tr("名前を変更できませんでした"));
    if (msg.includes("rename_closed")) await reloadTab(t);
    return;
  }
  forgetRecent(t.path);
  const i = tabs.indexOf(t);
  await openPath(to, t.password, t);
  if (i >= 0 && tabs[i]?.path !== to) renderTabs();
  toast(tr("「{0}」に変更しました", next), "success");
}

// ごみ箱へ: the file goes to the recycle bin; then the next one in its
// folder takes the tab when asked to
async function trashFile(t: Tab, openNext: boolean) {
  if (t.kind !== "doc") return;
  const name = baseName(t.path);
  const ok = await askConfirm({
    title: tr("「{0}」をごみ箱に移動しますか？", name),
    note: tr("未保存の注釈は失われます"),
    ok: tr("ごみ箱に移動"),
  });
  if (!ok) return;
  const files = openNext ? await folderDocs(t.path) : [];
  const i = files.findIndex((f) => samePath(f, t.path));
  const next = files[i + 1] ?? files[i - 1];
  try {
    await invoke("trash_file", { path: t.path, close: [t.view.info.id] });
  } catch {
    toast(tr("ごみ箱に移動できませんでした"));
    await reloadTab(t);
    return;
  }
  forgetRecent(t.path);
  if (openNext && next) {
    await openPath(next, undefined, t);
  } else {
    await closeTab(t, false);
  }
  toast(tr("「{0}」をごみ箱に移動しました", name), "success");
}

async function openFromUrl() {
  const url = await askText({
    title: tr("URL から開く"),
    note: "",
    value: "https://",
    ok: tr("開く"),
  });
  if (!url) return;
  toast(tr("ダウンロードしています…"));
  try {
    openPath(await invoke<string>("download", { url }));
  } catch (e) {
    toast(
      String(e).includes("not-http")
        ? tr("http:// または https:// で始まる URL を入力してください")
        : tr("ダウンロードできませんでした"),
    );
  }
}

// ---- workspaces: named sets of tabs ----

const WORKSPACES_KEY = "workspaces";

async function loadWorkspaces(): Promise<Record<string, string[]>> {
  const raw = await invoke<string | null>("kv_get", { key: WORKSPACES_KEY }).catch(() => null);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

async function saveWorkspace() {
  const paths = tabs.filter((t) => t.kind === "doc").map((t) => t.path);
  if (paths.length === 0) {
    toast(tr("開いている文書がありません"));
    return;
  }
  const name = await askText({
    title: tr("ワークスペースとして保存"),
    note: tr("開いている {0} 個の文書を保存", paths.length),
    ok: tr("保存"),
  });
  if (!name) return;
  const all = await loadWorkspaces();
  all[name] = paths;
  await invoke("kv_set", { key: WORKSPACES_KEY, value: JSON.stringify(all) });
  workspaces = all;
  toast(tr("ワークスペース「{0}」を保存しました", name), "success");
}

async function openWorkspace(name: string) {
  const paths = (await loadWorkspaces())[name];
  if (!paths) return;
  for (const p of paths) await openPath(p);
}

async function deleteWorkspace(name: string) {
  const all = await loadWorkspaces();
  delete all[name];
  await invoke("kv_set", { key: WORKSPACES_KEY, value: JSON.stringify(all) });
  workspaces = all;
}

// kept for the palette, which builds synchronously
let workspaces: Record<string, string[]> = {};
loadWorkspaces().then((w) => (workspaces = w));

// a new tab on the home screen; there's only ever one
function newTab() {
  const home = tabs.find((t) => t.kind === "home");
  if (home) {
    activate(home);
    return;
  }
  const tab: Tab = { kind: "home", path: "", title: HOME_TITLE };
  tabs.push(tab);
  activate(tab);
}

// into: the tab the first picked file replaces (a home tab)
async function openWithDialog(into?: Tab) {
  const picked = await openDialog({
    multiple: true,
    filters: [
      { name: tr("文書"), extensions: DOC_EXTENSIONS },
      { name: tr("すべてのファイル"), extensions: ["*"] },
    ],
  });
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
  for (const [i, p] of paths.entries()) {
    await openPath(p, undefined, i === 0 ? into : undefined);
  }
}

// ---- chrome ----

// toolbar toggles shown pressed (bg-pressed) when on
const TOGGLES: Record<string, () => boolean> = {
  "view.sidebar": () => prefs.sidebar,
  "zoom.fitWidth": () => activeView()?.zoomMode === "fitWidth",
  "zoom.fitPage": () => activeView()?.zoomMode === "fitPage",
};

function updateChrome() {
  const v = activeView();
  document.body.classList.toggle("no-doc", !v);
  document.body.classList.toggle("no-toolbar", !prefs.toolbar);
  document.body.classList.toggle("no-sidebar", !prefs.sidebar);
  document.documentElement.style.setProperty("--sidebar-w", `${prefs.sidebarW}px`);

  // toolbar buttons follow their commands: enabled, and pressed for toggles
  for (const b of document.querySelectorAll<HTMLButtonElement>("#toolbar [data-cmd]")) {
    const c = getCommand(b.dataset.cmd!);
    if (!c) continue;
    b.disabled = !isEnabled(c);
    b.classList.toggle("on", TOGGLES[c.id]?.() ?? false);
  }

  const badge = $("sig-badge");
  const sum = v ? sigSummary(sigsOf.get(v) ?? []) : null;
  const badgeWas = badge.hidden;
  badge.hidden = !sum;
  if (badgeWas !== badge.hidden) requestAnimationFrame(() => fitToolbar());
  if (sum) {
    badge.textContent = sum.text;
    badge.dataset.level = sum.level;
    badge.title = tr("署名の詳細（情報）");
  }

  if (!v) return;
  $("zoom-label").textContent = `${v.zoomPercent}%`;
  if (document.activeElement !== pageInput) pageInput.value = String(v.currentPage);
  $("page-total").textContent = `/ ${v.pageCount.toLocaleString()}`;
}

const READING_NAMES: Record<Reading, string> = { normal: tr("通常"), sepia: tr("セピア"), night: tr("ナイト") };
const TUNE_STEP = 0.1;
const TUNE_MIN = 0.5;
const TUNE_MAX = 1.5;

function applyDensity(s: Settings = settings()) {
  document.documentElement.dataset.density = s.appearance.density;
  setCompactSpacing(s.appearance.density === "compact");
}

// s: the settings to show; the dialog passes its draft to preview them
function applyReading(s: Settings = settings()) {
  const a = s.appearance;
  const app = $("app");
  for (const r of Object.keys(READING_NAMES)) app.classList.toggle(`reading-${r}`, a.reading === r);
  app.style.setProperty("--tune", `brightness(${a.brightness}) contrast(${a.contrast})`);
}

function setReading(r: Reading) {
  prefs.reading = r;
  savePrefs();
  applyReading();
}

function tune(key: "brightness" | "contrast", d: number) {
  const v = d === 0 ? 1 : Math.round((prefs[key] + d) * 10) / 10;
  prefs[key] = Math.min(TUNE_MAX, Math.max(TUNE_MIN, v));
  savePrefs();
  applyReading();
  toast(`${key === "brightness" ? tr("明るさ") : tr("コントラスト")} ${Math.round(prefs[key] * 100)}%`);
}

function applyTheme(s: Settings = settings()) {
  const t = s.appearance.theme;
  const dark = t === "dark" || (t === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme());

const THEME_NAMES = { system: tr("システム"), light: tr("ライト"), dark: tr("ダーク") } as const;

function setTheme(t: Theme) {
  prefs.theme = t;
  savePrefs();
  applyTheme();
}

// every file's bookmarks for the palette, refreshed as it opens
let allMarks: Bookmark[] = [];

async function goToBookmark(b: Bookmark) {
  await openPath(b.path);
  const v = activeView();
  if (v && v.info.path === b.path) v.navigateToSpot(b.page, b.y);
}

// opens the palette once every file's bookmarks are in (a few ms)
async function showPalette(initial = "") {
  allMarks = await bookmarks.all();
  openPalette(paletteSource(), initial);
}

function paletteSource(): PaletteSource {
  const v = activeView();
  return {
    tabs: tabs.map((t) => ({
      title: t.title,
      meta:
        t.kind === "doc"
          ? tr("{0} / {1}ページ", t.view.currentPage, t.view.pageCount)
          : t.kind === "home"
            ? ""
            : tr("開けませんでした"),
      activate: () => activate(t),
    })),
    recent: loadRecent()
      .filter((r) => !tabs.some((t) => t.path === r.path))
      .map((r) => ({ title: baseName(r.path), meta: whenText(r.opened), open: () => openPath(r.path) })),
    marks: allMarks.map((b) => ({
      title: b.name,
      meta: tr("{0}・{1} ページ", baseName(b.path), b.page),
      go: () => goToBookmark(b),
    })),
    workspaces: Object.entries(workspaces).map(([name, paths]) => ({
      title: name,
      meta: paths.length === 1 ? tr("1 個の文書") : tr("{0} 個の文書", paths.length),
      open: () => openWorkspace(name),
    })),
    goToPage: v ? (n) => v.navigateTo(n) : null,
  };
}

function showPanel(p: Panel) {
  if (!prefs.sidebar) {
    prefs.sidebar = true;
    savePrefs();
  }
  setPanel(p);
  updateChrome();
}

function inTextField() {
  const a = document.activeElement as HTMLElement | null;
  return !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable);
}

async function copyText(text: string, done: string) {
  await navigator.clipboard.writeText(text).catch(() => copyFallback(text));
  toast(done, "success");
}

// clipboard API refused (no focus etc.): the old way
function copyFallback(text: string) {
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.append(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

// ---- presentation (F5, Ctrl+L): fullscreen, one page at a time, fit to
// the screen, no chrome. Esc or F5 again puts everything back ----

const IDLE_CURSOR_MS = 2000;

let presentSaved: { view: DocView; state: ViewState; wasFull: boolean } | null = null;
let idleTimer = 0;

function onPresentMove() {
  document.body.classList.remove("idle");
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => document.body.classList.add("idle"), IDLE_CURSOR_MS);
}

async function togglePresentation() {
  const v = activeView();
  if (presentSaved) {
    const { view, state, wasFull } = presentSaved;
    presentSaved = null;
    clearTimeout(idleTimer);
    idleTimer = 0;
    if (laserOn()) toggleLaser();
    document.body.classList.remove("presenting", "present-white", "idle");
    document.removeEventListener("mousemove", onPresentMove);
    if (!wasFull) await win.setFullscreen(false);
    if (view.el.isConnected) {
      const page = view.currentPage;
      view.setLayout(state.layout);
      view.setZoom(state.zoom);
      view.goToPage(page);
    }
    return;
  }
  if (!v) return;
  presentSaved = { view: v, state: v.viewState, wasFull: await win.isFullscreen() };
  document.body.classList.add("presenting");
  document.addEventListener("mousemove", onPresentMove);
  onPresentMove();
  await win.setFullscreen(true);
  v.setLayout({ continuous: false });
  v.setZoom("fitPage");
  v.el.focus();
}

// page layouts: SumatraPDF's Ctrl+6 / 7 / 8, C for continuous
type LayoutCmd = [
  string,
  string,
  string[],
  IconName,
  (l: PageLayout) => Partial<PageLayout>,
  (l: PageLayout) => boolean,
];
const LAYOUTS: LayoutCmd[] = [
  ["view.single", tr("単ページ"), ["Mod+6"], "onePage", () => ({ columns: 1, cover: false }), (l) => l.columns === 1],
  [
    "view.facing",
    tr("見開き"),
    ["Mod+7"],
    "twoPages",
    () => ({ columns: 2, cover: false }),
    (l) => l.columns === 2 && !l.cover,
  ],
  [
    "view.book",
    tr("ブック表示（表紙を単独）"),
    ["Mod+8"],
    "bookOpen",
    () => ({ columns: 2, cover: true }),
    (l) => l.columns === 2 && l.cover,
  ],
  [
    "view.continuous",
    tr("連続スクロール"),
    ["C"],
    "scroll",
    (l) => ({ continuous: !l.continuous }),
    (l) => l.continuous,
  ],
  ["view.manga", tr("右から左に読む（漫画）"), [], "rtl", (l) => ({ rtl: !l.rtl }), (l) => l.rtl],
];

// ---- commands (SumatraPDF's shortcuts) ----

const hasDoc = () => activeView() !== null;
const withView = (f: (v: DocView) => void) => () => {
  const v = activeView();
  if (v) f(v);
};

const commands: Command[] = [
  // the selected annotation: before the text clipboard's Ctrl+C
  {
    id: "annot.copy",
    title: tr("注釈をコピー"),
    keys: ["Mod+C"],
    enabled: () => !!activeView()?.selectedAnnot && !activeView()?.hasSelection && !inTextField(),
    run: withView(async (v) => {
      const a = v.selectedAnnot;
      if (a && (await annots.copy(v.info.id, a.id).catch(() => false))) {
        annotCopied = true;
        toast(tr("注釈をコピーしました"));
      }
    }),
  },
  {
    id: "annot.cut",
    title: tr("注釈を切り取り"),
    keys: ["Mod+X"],
    enabled: () => !!activeView()?.selectedAnnot && !inTextField(),
    run: withView(async (v) => {
      const a = v.selectedAnnot;
      if (a && (await annots.copy(v.info.id, a.id).catch(() => false))) {
        annotCopied = true;
        await removeAnnot(v, a);
      }
    }),
  },
  {
    id: "edit.paste",
    title: tr("貼り付け"),
    keys: ["Mod+V"],
    enabled: () => hasDoc() && !inTextField(),
    run: withView((v) => pasteInto(v)),
  },
  // first, so the arrows change the speed while it runs
  {
    id: "aid.autoScrollFaster",
    title: tr("自動スクロールを速く"),
    keys: ["ArrowDown"],
    enabled: () => autoScrolling(),
    run: () => autoScrollSpeed(1),
  },
  {
    id: "aid.autoScrollSlower",
    title: tr("自動スクロールを遅く"),
    keys: ["ArrowUp"],
    enabled: () => autoScrolling(),
    run: () => autoScrollSpeed(-1),
  },
  {
    id: "aid.autoScroll",
    title: tr("自動スクロール"),
    keys: ["Mod+Shift+A"],
    enabled: hasDoc,
    run: withView((v) => toggleAutoScroll(v)),
  },
  {
    id: "aid.readingBar",
    title: tr("読書バー"),
    keys: ["Mod+Shift+B"],
    enabled: hasDoc,
    run: () => toggleReadingBar(),
  },
  {
    id: "present.laser",
    title: tr("レーザーポインター"),
    keys: ["L"],
    enabled: () => !!presentSaved,
    run: () => toast(toggleLaser() ? tr("レーザーポインター：オン（L で消す）") : tr("レーザーポインター：オフ")),
  },
  {
    id: "file.open",
    title: tr("ファイルを開く"),
    keys: ["Mod+O"],
    icon: "folderOpen",
    // from a home tab, the file takes that tab
    run: () => openWithDialog(active?.kind === "home" ? active : undefined),
  },
  { id: "tab.new", title: tr("新しいタブ"), keys: ["Mod+T"], icon: "add", run: newTab },
  {
    id: "file.close",
    title: tr("タブを閉じる"),
    keys: ["Mod+W", "Mod+F4"],
    icon: "dismiss",
    enabled: () => active !== null,
    run: () => active && closeTab(active),
  },
  {
    id: "tab.closeOthers",
    title: tr("他のタブを閉じる"),
    enabled: () => tabs.length > 1,
    run: () => active && closeTabs((t) => t === active),
  },
  {
    id: "tab.closeRight",
    title: tr("右側のタブを閉じる"),
    enabled: () => !!active && tabs.indexOf(active) < tabs.length - 1,
    run: () => active && closeTabs((_, j) => j <= tabs.indexOf(active!)),
  },
  {
    id: "tab.closeAll",
    title: tr("すべてのタブを閉じる"),
    enabled: () => tabs.length > 0,
    run: () => closeTabs(() => false),
  },
  {
    id: "file.reopenClosed",
    title: tr("閉じたタブを開き直す"),
    keys: ["Mod+Shift+T"],
    enabled: () => closedPaths.length > 0,
    run: () => {
      const p = closedPaths.pop();
      if (p) openPath(p);
    },
  },
  {
    id: "tab.moveLeft",
    title: tr("タブを左へ移動"),
    keys: ["Mod+Shift+PageUp"],
    enabled: () => tabs.length > 1,
    run: () => moveTab(-1),
  },
  {
    id: "tab.moveRight",
    title: tr("タブを右へ移動"),
    keys: ["Mod+Shift+PageDown"],
    enabled: () => tabs.length > 1,
    run: () => moveTab(1),
  },
  {
    id: "file.reload",
    title: tr("再読み込み"),
    keys: ["R"],
    icon: "reload",
    enabled: hasDoc,
    run: () => active && reloadTab(active),
  },
  {
    id: "file.showInFolder",
    title: tr("フォルダを開く"),
    icon: "folderOpen",
    enabled: hasDoc,
    run: () => active && active.kind === "doc" && revealItemInDir(active.path).catch(() => {}),
  },
  {
    id: "file.copyPath",
    title: tr("ファイルのパスをコピー"),
    icon: "copy",
    enabled: hasDoc,
    run: () => active && active.kind === "doc" && copyText(active.path, tr("パスをコピーしました")),
  },
  {
    id: "file.nextInFolder",
    title: tr("フォルダ内の次のファイル"),
    keys: ["Mod+Shift+ArrowRight"],
    enabled: hasDoc,
    run: () => openSibling(1),
  },
  {
    id: "file.prevInFolder",
    title: tr("フォルダ内の前のファイル"),
    keys: ["Mod+Shift+ArrowLeft"],
    enabled: hasDoc,
    run: () => openSibling(-1),
  },
  {
    id: "app.screenSnip",
    title: tr("画面を切り取って開く"),
    global: true,
    enabled: () => navigator.userAgent.includes("Windows"),
    run: () => screenSnip(),
  },
  {
    id: "file.certSign",
    title: tr("電子署名（証明書）"),
    enabled: () => active?.kind === "doc" && /\.pdf$/i.test(active.path),
    run: () => active && certSign(active),
  },
  {
    id: "file.print",
    title: tr("印刷"),
    keys: ["Mod+P"],
    icon: "print",
    enabled: hasDoc,
    run: withView((v) => printDoc(v)),
  },
  {
    id: "file.properties",
    title: tr("プロパティ"),
    keys: ["Mod+D"],
    icon: "info",
    enabled: hasDoc,
    run: () => showPanel("info"),
  },
  {
    id: "tab.next",
    title: tr("次のタブ"),
    keys: ["Mod+Tab", "Mod+PageDown"],
    enabled: () => tabs.length > 1,
    run: () => cycleTab(1),
  },
  {
    id: "tab.prev",
    title: tr("前のタブ"),
    keys: ["Mod+Shift+Tab", "Mod+PageUp"],
    enabled: () => tabs.length > 1,
    run: () => cycleTab(-1),
  },
  {
    id: "view.palette",
    title: tr("コマンドパレット"),
    keys: ["Mod+K"],
    icon: "search",
    run: () => showPalette(),
  },
  {
    id: "view.sidebar",
    title: tr("サイドバーを表示"),
    keys: ["F12"],
    icon: "panelLeft",
    run: () => {
      prefs.sidebar = !prefs.sidebar;
      savePrefs();
      updateChrome();
    },
  },
  {
    // nothing but tabs and the page; F8 and F12 bring parts back
    id: "view.focus",
    title: tr("集中モード"),
    keys: ["Mod+Shift+F"],
    run: () => {
      const on = prefs.toolbar || prefs.sidebar;
      prefs.toolbar = !on;
      prefs.sidebar = !on;
      savePrefs();
      updateChrome();
      if (on) toast(tr("集中モード（F8: ツールバー、F12: サイドバー）"));
    },
  },
  {
    id: "view.compact",
    title: tr("コンパクト表示の切り替え"),
    run: () =>
      updateSettings((s) => (s.appearance.density = s.appearance.density === "compact" ? "normal" : "compact")),
  },
  {
    id: "view.toolbar",
    title: tr("ツールバーを表示"),
    keys: ["F8"],
    run: () => {
      prefs.toolbar = !prefs.toolbar;
      savePrefs();
      updateChrome();
    },
  },
  {
    id: "view.toc",
    title: tr("目次を表示"),
    keys: ["Shift+F12"],
    icon: "toc",
    enabled: hasDoc,
    run: () => showPanel("toc"),
  },
  { id: "view.thumbs", title: tr("サムネイルを表示"), enabled: hasDoc, run: () => showPanel("thumbs") },
  // SumatraPDF's "add favorite" key
  {
    id: "mark.add",
    title: tr("しおりを付ける"),
    keys: ["Mod+B"],
    icon: "bookmarkAdd",
    enabled: hasDoc,
    run: withView((v) => {
      if (!prefs.sidebar) {
        prefs.sidebar = true;
        savePrefs();
      }
      addBookmark(v);
    }),
  },
  { id: "view.marks", title: tr("しおりを表示"), icon: "bookmark", enabled: hasDoc, run: () => showPanel("marks") },
  {
    id: "mark.next",
    title: tr("次のしおり"),
    enabled: hasDoc,
    run: withView(async (v) => {
      if (!(await stepBookmark(v, 1))) toast(tr("この文書にはしおりがありません"));
    }),
  },
  {
    id: "mark.prev",
    title: tr("前のしおり"),
    enabled: hasDoc,
    run: withView(async (v) => {
      if (!(await stepBookmark(v, -1))) toast(tr("この文書にはしおりがありません"));
    }),
  },
  {
    id: "nav.back",
    title: tr("戻る"),
    keys: ["Alt+ArrowLeft"],
    icon: "arrowLeft",
    enabled: () => !!activeView()?.canGoBack,
    run: withView((v) => v.goBack()),
  },
  {
    id: "nav.forward",
    title: tr("進む"),
    keys: ["Alt+ArrowRight"],
    icon: "arrowRight",
    enabled: () => !!activeView()?.canGoForward,
    run: withView((v) => v.goForward()),
  },
  {
    id: "zoom.in",
    title: tr("拡大"),
    keys: ["Mod+=", "Mod+;", "Mod+Num+"],
    shortcut: "Ctrl++",
    icon: "zoomIn",
    enabled: hasDoc,
    run: withView((v) => v.zoomStep(1)),
  },
  {
    id: "zoom.out",
    title: tr("縮小"),
    keys: ["Mod+-", "Mod+Num-"],
    icon: "zoomOut",
    enabled: hasDoc,
    run: withView((v) => v.zoomStep(-1)),
  },
  {
    id: "zoom.fitPage",
    title: tr("ページ全体を表示"),
    keys: ["Mod+0"],
    icon: "fitPage",
    enabled: hasDoc,
    run: withView((v) => v.setZoom("fitPage")),
  },
  {
    id: "zoom.fitContent",
    title: tr("内容に合わせる"),
    keys: ["Mod+3"],
    enabled: hasDoc,
    run: withView((v) => v.setZoom("fitContent")),
  },
  {
    id: "zoom.actual",
    title: tr("実際のサイズ"),
    keys: ["Mod+1"],
    enabled: hasDoc,
    run: withView((v) => v.setZoom(1)),
  },
  {
    id: "zoom.fitWidth",
    title: tr("幅に合わせる"),
    keys: ["Mod+2"],
    icon: "fitWidth",
    enabled: hasDoc,
    run: withView((v) => v.setZoom("fitWidth")),
  },
  ...[50, 75, 100, 125, 150, 200, 300, 400].map((z) => ({
    id: `zoom.set${z}`,
    title: tr("ズーム {0}%", z),
    enabled: hasDoc,
    run: withView((v) => v.setZoom(z / 100)),
  })),
  {
    id: "view.rotateLeft",
    title: tr("左に回転"),
    keys: ["Mod+Shift+-"],
    icon: "rotateCcw",
    enabled: hasDoc,
    run: withView((v) => v.rotate(-90)),
  },
  ...LAYOUTS.map(([id, title, keys, icon, change]) => ({
    id,
    title,
    keys,
    icon,
    enabled: hasDoc,
    run: withView((v) => v.setLayout(change(v.layout))),
  })),
  {
    id: "view.rotateRight",
    title: tr("右に回転"),
    keys: ["Mod+Shift+=", "Mod+Shift+;"],
    shortcut: "Ctrl+Shift++",
    icon: "rotateCw",
    enabled: hasDoc,
    run: withView((v) => v.rotate(90)),
  },
  {
    id: "page.next",
    title: tr("次のページ"),
    keys: ["N", "PageDown"],
    enabled: hasDoc,
    run: withView((v) => v.nextPage()),
  },
  {
    id: "page.prev",
    title: tr("前のページ"),
    keys: ["P", "PageUp"],
    enabled: hasDoc,
    run: withView((v) => v.prevPage()),
  },
  {
    id: "page.first",
    title: tr("最初のページ"),
    keys: ["Home", "Mod+Home"],
    enabled: hasDoc,
    run: withView((v) => v.navigateTo(1)),
  },
  {
    id: "page.last",
    title: tr("最後のページ"),
    keys: ["End", "Mod+End"],
    enabled: hasDoc,
    run: withView((v) => v.navigateTo(v.pageCount)),
  },
  {
    id: "scroll.down",
    title: tr("下にスクロール"),
    keys: ["J"],
    enabled: hasDoc,
    run: withView((v) => v.scrollBy(60)),
  },
  { id: "scroll.up", title: tr("上にスクロール"), keys: ["K"], enabled: hasDoc, run: withView((v) => v.scrollBy(-60)) },
  {
    id: "page.goto",
    title: tr("ページへ移動"),
    keys: ["Mod+G", "G"],
    enabled: hasDoc,
    run: () => {
      if (prefs.toolbar) {
        pageInput.focus();
        pageInput.select();
      } else {
        showPalette();
      }
    },
  },
  {
    id: "find.first",
    title: tr("検索"),
    keys: ["Mod+F"],
    icon: "search",
    enabled: hasDoc,
    run: withView(async (v) => {
      // a short selection becomes the query, as in SumatraPDF
      const t = v.hasSelection ? (await v.selectionText()).trim() : "";
      openFind(v, t && !t.includes("\n") ? t : undefined);
    }),
  },
  { id: "find.next", title: tr("次を検索"), keys: ["F3"], enabled: hasDoc, run: () => findNext(1) },
  { id: "find.prev", title: tr("前を検索"), keys: ["Shift+F3"], enabled: hasDoc, run: () => findNext(-1) },
  {
    id: "edit.copy",
    title: tr("コピー"),
    keys: ["Mod+C", "Mod+Insert"],
    icon: "copy",
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView(async (v) => {
      const text = await v.selectionText();
      await navigator.clipboard.writeText(text).catch(() => copyFallback(text));
      toast(tr("コピーしました"), "success");
    }),
  },
  {
    id: "edit.selectAll",
    title: tr("すべて選択"),
    keys: ["Mod+A"],
    enabled: () => hasDoc() && !inTextField(),
    run: withView((v) => v.selectAll()),
  },
  {
    id: "view.presentation",
    title: tr("プレゼンテーション"),
    keys: ["F5", "Mod+L", "Shift+F11"],
    icon: "presenter",
    enabled: () => hasDoc() || presentSaved !== null,
    run: togglePresentation,
  },
  {
    id: "present.white",
    title: tr("プレゼンテーション: 白い背景"),
    keys: ["W"],
    enabled: () => presentSaved !== null,
    run: () => document.body.classList.toggle("present-white"),
  },
  {
    id: "present.black",
    title: tr("プレゼンテーション: 黒い背景"),
    keys: ["B"],
    enabled: () => presentSaved !== null,
    run: () => document.body.classList.remove("present-white"),
  },
  {
    id: "view.fullscreen",
    title: tr("全画面表示"),
    keys: ["F11", "Mod+Shift+L"],
    icon: "fullScreen",
    run: async () => {
      await win.setFullscreen(!(await win.isFullscreen()));
    },
  },
  ...(Object.keys(READING_NAMES) as Reading[]).map((r) => ({
    id: `reading.${r}`,
    title: tr("読書モード: {0}", READING_NAMES[r]),
    icon: "moon" as const,
    run: () => setReading(r),
  })),
  {
    // SumatraPDF's invert colors (Shift+I): night and back
    id: "reading.toggleNight",
    title: tr("ナイトモードの切り替え"),
    keys: ["Shift+I"],
    run: () => setReading(prefs.reading === "night" ? "normal" : "night"),
  },
  { id: "tune.brightUp", title: tr("明るさを上げる"), run: () => tune("brightness", TUNE_STEP) },
  { id: "tune.brightDown", title: tr("明るさを下げる"), run: () => tune("brightness", -TUNE_STEP) },
  { id: "tune.contrastUp", title: tr("コントラストを上げる"), run: () => tune("contrast", TUNE_STEP) },
  { id: "tune.contrastDown", title: tr("コントラストを下げる"), run: () => tune("contrast", -TUNE_STEP) },
  {
    id: "tune.reset",
    title: tr("明るさとコントラストを元に戻す"),
    run: () => {
      prefs.brightness = 1;
      prefs.contrast = 1;
      savePrefs();
      applyReading();
    },
  },
  ...(["system", "light", "dark"] as const).map((t) => ({
    id: `theme.${t}`,
    title: tr("テーマ: {0}", THEME_NAMES[t]),
    icon: "moon" as const,
    run: () => {
      prefs.theme = t;
      savePrefs();
      applyTheme();
    },
  })),
  // annotations (SumatraPDF's keys: A, U, Ctrl+Z, Ctrl+Shift+Z, Ctrl+Delete,
  // Ctrl+Shift+S save annotations, Ctrl+S save as)
  {
    id: "annot.highlight",
    title: tr("ハイライト"),
    keys: ["A"],
    icon: "highlight",
    enabled: hasDoc,
    run: withView((v) => highlight(v, settings().annotations.highlight)),
  },
  ...MARKUPS.map(([kind, title, key]) => ({
    id: `annot.${kind}`,
    title,
    keys: key ? [key] : undefined,
    enabled: hasDoc,
    run: withView((v) => markupWith(v, kind)),
  })),
  ...(Object.keys(TOOL_NAMES) as Tool[]).map((t) => ({
    id: `annot.tool.${t}`,
    title: tr("注釈: {0}", TOOL_NAMES[t]),
    enabled: hasDoc,
    run: withView((v) => startTool(v, v.activeTool === t ? null : t)),
  })),
  {
    id: "annot.delete",
    title: tr("注釈を削除"),
    keys: ["Mod+Delete", "Delete"],
    icon: "delete",
    enabled: () => !!activeView()?.selectedAnnot && !inTextField(),
    run: withView((v) => v.selectedAnnot && removeAnnot(v, v.selectedAnnot)),
  },
  // the selected annotation nudged by arrow keys: 1pt, Shift: 10pt
  ...(
    [
      ["Left", -1, 0],
      ["Right", 1, 0],
      ["Up", 0, -1],
      ["Down", 0, 1],
    ] as const
  ).map(([dir, dx, dy]) => ({
    id: `annot.nudge${dir}`,
    title: tr("注釈を少し動かす（{0}）", { Left: tr("左"), Right: tr("右"), Up: tr("上"), Down: tr("下") }[dir]),
    keys: [`Arrow${dir}`, `Shift+Arrow${dir}`],
    enabled: () => !!activeView()?.selectedAnnot?.move && !inTextField(),
    run: () => {
      const v = activeView();
      const a = v?.selectedAnnot;
      if (!v || !a) return;
      const step = lastKeyShift ? 10 : 1;
      const [x, y, w, h] = a.rr;
      setAnnotRect(v, a, [x + dx * step, y + dy * step, w, h]);
    },
  })),
  {
    id: "doc.organize",
    title: tr("ページの整理"),
    keys: ["Mod+Shift+O"],
    icon: "squareMultiple",
    enabled: () => !!active && active.kind === "doc" && /\.pdf$/i.test(active.path),
    run: () => active && organize(active),
  },
  {
    id: "view.highlightFields",
    title: tr("フォームの入力欄を強調"),
    enabled: hasDoc,
    run: withView((v) => {
      v.showFields = !v.showFields;
      v.redrawOverlays();
    }),
  },
  {
    id: "annot.bar",
    title: tr("注釈ツール"),
    keys: ["Mod+E"],
    icon: "pen",
    enabled: hasDoc,
    run: withView((v) => showAnnotBar(v, !annotBarOn)),
  },
  {
    id: "annot.applyRedactions",
    title: tr("墨消しを適用"),
    enabled: () => {
      const v = activeView();
      return !!v && hasRedactions(v);
    },
    run: withView((v) => redactNow(v)),
  },
  {
    id: "edit.undo",
    title: tr("元に戻す"),
    keys: ["Mod+Z"],
    enabled: () => hasDoc() && !inTextField(),
    run: withView(async (v) => {
      if (!(await undoAnnot(v, false))) toast(tr("元に戻す操作はありません"));
    }),
  },
  {
    id: "edit.redo",
    title: tr("やり直す"),
    keys: ["Mod+Shift+Z", "Mod+Y"],
    enabled: () => hasDoc() && !inTextField(),
    run: withView(async (v) => {
      if (!(await undoAnnot(v, true))) toast(tr("やり直す操作はありません"));
    }),
  },
  {
    id: "file.saveAnnotations",
    title: tr("注釈を保存"),
    keys: ["Mod+Shift+S"],
    enabled: () => !!activeView() && isDirty(activeView()!),
    run: () => active && saveAnnotations(active),
  },
  {
    id: "file.saveAs",
    title: tr("名前を付けて保存"),
    keys: ["Mod+S"],
    enabled: hasDoc,
    run: () => active && saveAs(active),
  },
  {
    id: "app.settings",
    title: tr("設定"),
    keys: ["Mod+,"],
    icon: "settings",
    enabled: () => !settingsOpen(),
    run: () => showSettings(),
  },
  {
    id: "read.toggle",
    title: tr("読み上げ"),
    keys: ["Mod+Shift+U"],
    icon: "speaker",
    enabled: hasDoc,
    run: withView((v) => toggleReadAloud(v)),
  },
  {
    id: "read.stop",
    title: tr("読み上げをやめる"),
    enabled: () => readingNow(),
    run: () => stopReadAloud(),
  },
  {
    id: "nav.nextChapter",
    title: tr("次の章"),
    keys: ["Alt+PageDown"],
    enabled: hasDoc,
    run: withView((v) => {
      const next = chapterPages(v).find((p) => p > v.currentPage);
      if (next) v.navigateTo(next);
      else toast(chapterPages(v).length ? tr("最後の章です") : tr("この文書には目次がありません"));
    }),
  },
  {
    id: "nav.prevChapter",
    title: tr("前の章"),
    keys: ["Alt+PageUp"],
    enabled: hasDoc,
    run: withView((v) => {
      const pages = chapterPages(v);
      // the current chapter's start, or the one before if already there
      const prev = [...pages].reverse().find((p) => p < v.currentPage);
      if (prev) v.navigateTo(prev);
      else toast(pages.length ? tr("最初の章です") : tr("この文書には目次がありません"));
    }),
  },
  {
    id: "select.extendLeft",
    title: tr("選択を 1 文字前へ広げる / 縮める"),
    keys: ["Shift+ArrowLeft"],
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView((v) => v.extendSelection(0, -1)),
  },
  {
    id: "select.extendRight",
    title: tr("選択を 1 文字後ろへ広げる / 縮める"),
    keys: ["Shift+ArrowRight"],
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView((v) => v.extendSelection(0, 1)),
  },
  {
    id: "select.extendUp",
    title: tr("選択を 1 行前へ広げる / 縮める"),
    keys: ["Shift+ArrowUp"],
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView((v) => v.extendSelection(2, -1)),
  },
  {
    id: "select.extendDown",
    title: tr("選択を 1 行後ろへ広げる / 縮める"),
    keys: ["Shift+ArrowDown"],
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView((v) => v.extendSelection(2, 1)),
  },
  {
    id: "select.extendWordLeft",
    title: tr("選択を 1 語前へ広げる / 縮める"),
    keys: ["Alt+Shift+ArrowLeft"],
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView((v) => v.extendSelection(1, -1)),
  },
  {
    id: "select.extendWordRight",
    title: tr("選択を 1 語後ろへ広げる / 縮める"),
    keys: ["Alt+Shift+ArrowRight"],
    enabled: () => !!activeView()?.hasSelection && !inTextField(),
    run: withView((v) => v.extendSelection(1, 1)),
  },
  {
    id: "zoom.selection",
    title: tr("選んだ範囲に合わせてズーム"),
    keys: ["Mod+Shift+0"],
    enabled: () => !!activeView()?.hasSelection,
    run: withView((v) => v.zoomToSelection()),
  },
  {
    id: "tab.newWindow",
    title: tr("タブを新しいウィンドウで開く"),
    keys: ["Mod+Shift+N"],
    enabled: () => active?.kind === "doc",
    run: () => active && openInNewWindow(active, true),
  },
  {
    id: "annot.finishShape",
    title: tr("多角形・折れ線を確定"),
    keys: ["Enter"],
    enabled: () => !!activeView()?.drawingPoly,
    run: withView((v) => v.finishPoly()),
  },
  {
    id: "annot.insertImage",
    title: tr("画像を挿入…"),
    enabled: hasDoc,
    run: withView(async (v) => {
      if (!supportsAnnots(v)) return toast(tr("この形式の文書には挿入できません"));
      const path = await openDialog({
        filters: [{ name: tr("画像"), extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }],
      });
      if (typeof path !== "string") return;
      const bytes = await invoke<number[]>("read_image", { path }).catch(() => null);
      if (!bytes) return toast(tr("画像を読み込めませんでした"));
      const bmp = await createImageBitmap(new Blob([new Uint8Array(bytes)])).catch(() => null);
      const at = v.pageSpotAt({
        clientX: v.el.getBoundingClientRect().left + 80,
        clientY: v.el.getBoundingClientRect().top + 80,
      } as MouseEvent);
      if (!at) return;
      const scale = bmp ? Math.min(0.75, 300 / bmp.width) : 1;
      const rect: [number, number, number, number] = [
        at.x,
        at.y,
        (bmp?.width ?? 200) * scale,
        (bmp?.height ?? 150) * scale,
      ];
      bmp?.close();
      if (await createImage(v, at.page, rect, bytes)) toast(tr("画像を挿入しました"));
    }),
  },
  {
    id: "file.openWith",
    title: tr("別のアプリで開く…"),
    enabled: () => active?.kind === "doc",
    run: () => active && invoke("open_with", { path: active.path }).catch(() => toast(tr("開けませんでした"))),
  },
  {
    id: "app.defaultApp",
    title: tr("既定の PDF アプリにする"),
    run: () => {
      if (navigator.userAgent.includes("Windows")) {
        openUrl("ms-settings:defaultapps").catch(() => {});
        toast(tr("Windows の設定で SugotraPDF を既定のアプリに選んでください"));
      } else toast(tr("システムの設定で既定のアプリを選んでください"));
    },
  },
  {
    id: "file.rename",
    title: tr("ファイル名を変更"),
    keys: ["F2"],
    enabled: () => active?.kind === "doc" && !activeView()?.selectedAnnot,
    run: () => active && renameFile(active),
  },
  {
    id: "file.trash",
    title: tr("ファイルをごみ箱に移動"),
    enabled: () => active?.kind === "doc",
    run: () => active && trashFile(active, false),
  },
  {
    id: "file.trashAndNext",
    title: tr("ごみ箱に移動して、フォルダの次のファイルを開く"),
    enabled: () => active?.kind === "doc",
    run: () => active && trashFile(active, true),
  },
  {
    id: "file.openUrl",
    title: tr("URL から開く"),
    run: () => openFromUrl(),
  },
  {
    id: "workspace.save",
    title: tr("開いているタブをワークスペースとして保存"),
    run: () => saveWorkspace(),
  },
  {
    id: "workspace.delete",
    title: tr("ワークスペースを削除"),
    run: async () => {
      const names = Object.keys(await loadWorkspaces());
      if (names.length === 0) return toast(tr("保存したワークスペースはありません"));
      const name = await askText({
        title: tr("ワークスペースを削除"),
        note: tr("保存済み: {0}", names.join(tr("、"))),
        value: names[0],
        ok: tr("削除"),
      });
      if (name && names.includes(name)) {
        await deleteWorkspace(name);
        toast(tr("「{0}」を削除しました", name), "success");
      } else if (name) toast(tr("その名前のワークスペースはありません"));
    },
  },
  {
    id: "toc.expandAll",
    title: tr("目次をすべて開く"),
    enabled: hasDoc,
    run: withView((v) => tocExpand(v, "all")),
  },
  {
    id: "toc.collapseAll",
    title: tr("目次をすべて閉じる"),
    enabled: hasDoc,
    run: withView((v) => tocExpand(v, "none")),
  },
  {
    id: "toc.expandCurrent",
    title: tr("目次を今の章まで開く"),
    enabled: hasDoc,
    run: withView((v) => tocExpand(v, "current")),
  },
  {
    id: "file.export",
    title: tr("書き出し"),
    keys: ["Mod+Shift+E"],
    enabled: () => active?.kind === "doc" && !exportOpen(),
    run: () => active?.kind === "doc" && exportTab(active),
  },
  {
    id: "file.imagesToPdf",
    title: tr("画像から PDF を作る"),
    run: () => imagesToPdf(),
  },
  {
    id: "tex.inverseSearch",
    title: tr("ソースの該当行を開く（SyncTeX 逆検索）"),
    enabled: () => {
      const v = activeView();
      return !!v && hasSync(v);
    },
    run: withView((v) => {
      // the middle of the view: the keyboard's "here"
      const r = v.el.getBoundingClientRect();
      const spot = v.pageSpotAt({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 3 } as MouseEvent);
      if (spot) runInverseSearch(v, spot.page, spot.x, spot.y);
    }),
  },
  {
    id: "app.escape",
    title: tr("閉じる / 戻る"),
    keys: ["Escape"],
    run: async () => {
      if (paletteOpen()) return closePalette();
      if (autoScrolling()) return stopAutoScroll();
      if (readingNow()) return stopReadAloud();
      if (presentSaved) return togglePresentation();
      if (menuOpen()) return closeMenu();
      if (findIsOpen()) return closeFind(true);
      const v = activeView();
      if (v?.activeTool) return startTool(v, null);
      if (annotBarOn) return showAnnotBar(v, false);
      if (v?.selectedAnnot) {
        v.selectAnnot(null);
        return refreshAnnotPanel();
      }
      if (activeView()?.hasSelection) return activeView()!.clearSelection();
      if (await win.isFullscreen()) await win.setFullscreen(false);
      else activeView()?.el.focus();
    },
  },
];
translateDocument();
viewsEl.dataset.dropLabel = tr("ドロップして開く");
mountUpdateButton(document.querySelector("#titlebar .wc")!, () => showSettings("about"));
register(commands);
let policyAiDisabled = false;
let policyMessage = "";
// an administrator's policy.json (system-wide or next to the program)
invoke<{ disable?: string[]; message?: string } | null>("policy")
  .then((p) => {
    if (!p) return;
    if (typeof p.message === "string") policyMessage = p.message.trim();
    if (Array.isArray(p.disable)) {
      setPolicyDisabled(p.disable);
      if (p.disable.some((d) => d === "ai" || d.startsWith("ai."))) {
        policyAiDisabled = true;
        hidePanel("ai");
      }
      applyGlobalKeys();
      updateChrome();
    }
  })
  .catch(() => {});

setPanelChangeHandler((p) => {
  prefs.panel = p;
  savePrefs();
});

// ---- wiring ----

// the nudge commands step further with Shift
let lastKeyShift = false;
document.addEventListener("keydown", (e) => {
  lastKeyShift = e.shiftKey;
  // the organizer screen has its own keys
  if (organizerOpen()) return;
  handleKey(e);
});

// toolbar: icon, and a tooltip "name (shortcut)" from each command
for (const b of document.querySelectorAll<HTMLButtonElement>("#toolbar [data-cmd]")) {
  const c = getCommand(b.dataset.cmd!);
  if (!c) continue;
  if (c.icon) b.append(icon(c.icon));
  const key = displayKey(c);
  b.title = key ? `${c.title} (${key})` : c.title;
  b.ariaLabel = c.title;
  b.addEventListener("click", () => runCommand(c.id));
}
$("zoom-label").addEventListener("click", () => showPalette(tr("ズーム")));
// a narrow window: whole groups of toolbar buttons move into the "…" menu,
// least used first (index.html data-drop), instead of the bar being cut off
function fitToolbar() {
  const bar = $("toolbar");
  const groups = [...bar.querySelectorAll<HTMLElement>(".tb-group")].sort(
    (a, b) => Number(a.dataset.drop) - Number(b.dataset.drop),
  );
  for (const g of groups) g.hidden = false;
  for (let i = 0; bar.scrollWidth > bar.clientWidth && i < groups.length;) {
    // groups with the same number go together
    const n = groups[i].dataset.drop;
    while (i < groups.length && groups[i].dataset.drop === n) groups[i++].hidden = true;
  }
}
new ResizeObserver(() => fitToolbar()).observe($("toolbar"));
// the find field widens and narrows with a transition
$("search").addEventListener("transitionend", () => fitToolbar());

$("more").append(icon("more"));
$("more").addEventListener("click", (e) => {
  const v = activeView();
  const choice = <T>(caption: string, names: Record<string, string>, cur: T, set: (v: T) => void): MenuEntry => ({
    caption,
    choices: Object.entries(names).map(([k, label]) => ({ label, on: k === cur, run: () => set(k as T) })),
  });
  const columns = v ? (v.layout.columns === 1 ? "single" : v.layout.cover ? "book" : "facing") : "";
  const toggles = v
    ? LAYOUTS.slice(3).map(([id, title, keys, , , isOn]) => ({
        label: title,
        note: keys[0]?.replace("Mod", "Ctrl"),
        checked: isOn(v.layout),
        run: () => runCommand(id),
      }))
    : [];
  const cmdReady = (id: string) => {
    const c = getCommand(id);
    return !!c && isEnabled(c);
  };
  const cmdKey = (id: string) => displayKey(getCommand(id)) || undefined;
  // toolbar buttons a narrow window pushed out, first
  const dropped: MenuEntry[] = [...document.querySelectorAll<HTMLElement>("#toolbar .tb-group[hidden] [data-cmd]")]
    .map((b) => getCommand(b.dataset.cmd!))
    // print has its own row further down
    .filter((c) => !!c && c.id !== "file.print")
    .map((c) => ({
      label: c!.title,
      icon: c!.icon,
      note: cmdKey(c!.id),
      disabled: !isEnabled(c!),
      checked: TOGGLES[c!.id]?.() || undefined,
      run: () => runCommand(c!.id),
    }));
  showMenu(e.currentTarget as HTMLElement, [
    ...(dropped.length ? [...dropped, "separator" as const] : []),
    ...(v
      ? [
          choice(
            tr("ページの並べ方"),
            { single: tr("単ページ"), facing: tr("見開き"), book: tr("ブック") },
            columns,
            (k) => runCommand(`view.${k}`),
          ),
          ...toggles,
          "separator" as const,
        ]
      : []),
    choice(tr("読書モード"), READING_NAMES, prefs.reading, (r) => setReading(r as Reading)),
    choice(tr("テーマ"), THEME_NAMES, prefs.theme, (t) => setTheme(t as Theme)),
    "separator",
    {
      label: tr("書き出し…"),
      note: cmdKey("file.export"),
      desc: tr("軽くする・パスワード・透かし・画像やテキストに"),
      disabled: !cmdReady("file.export"),
      run: () => runCommand("file.export"),
    },
    {
      label: tr("ページの整理"),
      icon: "squareMultiple",
      note: cmdKey("doc.organize"),
      desc: tr("並べ替え・回転・削除・他の PDF と結合"),
      disabled: !cmdReady("doc.organize"),
      run: () => runCommand("doc.organize"),
    },
    {
      label: tr("印刷"),
      icon: "print",
      note: cmdKey("file.print"),
      disabled: !cmdReady("file.print"),
      run: () => runCommand("file.print"),
    },
    {
      label: tr("プロパティ"),
      icon: "info",
      note: cmdKey("file.properties"),
      disabled: !cmdReady("file.properties"),
      run: () => runCommand("file.properties"),
    },
    {
      label: tr("全画面表示"),
      icon: "fullScreen",
      note: cmdKey("view.fullscreen"),
      run: () => runCommand("view.fullscreen"),
    },
    { label: tr("設定"), icon: "settings", note: cmdKey("app.settings"), run: () => runCommand("app.settings") },
  ]);
});

$("search").prepend(icon("search"));

$("new-tab").append(icon("add"));
const newTabKey = displayKey(getCommand("file.newTab"));
if (newTabKey) $("new-tab").title = `${tr("新しいタブ")} (${newTabKey})`;
$("new-tab").addEventListener("click", newTab);
$("palette-icon").append(icon("search"));
{
  // the app's own icon, as a native title bar shows it
  const img = new Image(16, 16);
  img.src = appIconUrl;
  img.alt = "";
  img.draggable = false;
  document.querySelector(".appicon")!.append(img);
}

// right-click: the page's own menus, never the WebView's
installContextMenus();

// window controls, Win11 style
$("wc-min").append(icon("subtract"));
$("wc-close").append(icon("dismiss"));
$("wc-min").addEventListener("click", () => win.minimize());
$("wc-max").addEventListener("click", () => win.toggleMaximize());
$("wc-close").addEventListener("click", () => win.close());
async function syncMaximize() {
  const max = await win.isMaximized().catch(() => false);
  const label = max ? tr("元に戻す|window") : tr("最大化");
  $("wc-max").replaceChildren(icon(max ? "squareMultiple" : "square"));
  $("wc-max").title = label;
  $("wc-max").ariaLabel = label;
}
win.onResized(() => syncMaximize()).catch(() => {});
syncMaximize();

pageInput.addEventListener("focus", () => pageInput.select());
pageInput.addEventListener("keydown", (e) => {
  const v = activeView();
  if (e.key === "Enter" && v) {
    const n = parseInt(pageInput.value, 10);
    if (Number.isFinite(n)) v.navigateTo(n);
    v.el.focus();
  } else if (e.key === "Escape" && v) {
    v.el.focus();
  }
});
pageInput.addEventListener("blur", updateChrome);

// closed sidebar: the pointer at the window's left edge slides it in over
// the page; leaving it slides it back
const PEEK_DELAY_MS = 250;
let peekTimer = 0;
$("side-peek").addEventListener("pointerenter", () => {
  if (prefs.sidebar || !activeView()) return;
  peekTimer = window.setTimeout(() => document.body.classList.add("peeking"), PEEK_DELAY_MS);
});
$("side-peek").addEventListener("pointerleave", () => clearTimeout(peekTimer));
$("sidebar").addEventListener("pointerleave", () => document.body.classList.remove("peeking"));

// sidebar width: drag its right edge, 200–480px
$("sidebar-resizer").addEventListener("pointerdown", (e) => {
  const r = e.currentTarget as HTMLElement;
  r.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing");
  const move = (ev: PointerEvent) => {
    prefs.sidebarW = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, ev.clientX)));
    updateChrome();
  };
  const end = () => {
    r.removeEventListener("pointermove", move);
    r.removeEventListener("pointerup", end);
    r.removeEventListener("pointercancel", end);
    document.body.classList.remove("resizing");
    savePrefs();
  };
  r.addEventListener("pointermove", move);
  r.addEventListener("pointerup", end);
  r.addEventListener("pointercancel", end);
});

getCurrentWebview()
  .onDragDropEvent((e) => {
    const p = e.payload;
    document.body.classList.toggle("dragging", p.type === "enter" || p.type === "over");
    if (p.type === "drop" && !organizerTakeDrop(p.paths)) p.paths.forEach((path) => openPath(path));
  })
  .catch(() => {});

// everything the settings drive, applied again whenever they change
const EBOOK_EXT = /\.(epub|mobi|azw3?|fb2|fb2z|pdb|chm|html?|txt)$/i;
let ebookSize = 0;

// the ebook layout size; open ebooks are laid out again when it changes
function applyEbook() {
  const size = settings().ebook.fontSize;
  if (size === ebookSize) return;
  const first = ebookSize === 0;
  ebookSize = size;
  invoke("set_ebook_font", { name: "", size }).then(() => {
    if (first) return;
    for (const t of tabs) if (t.kind === "doc" && EBOOK_EXT.test(t.path)) reloadTab(t);
  });
}

async function closeAllDocs() {
  const docs = tabs.filter((t): t is Tab & { kind: "doc" } => t.kind === "doc");
  await Promise.all(docs.map((t) => closeDoc(t.view.info.id).catch(() => {})));
}

function applySettings() {
  // a new language: close engine handles cleanly before reloading the window
  if (setLang(settings().appearance.language)) {
    closeAllDocs().finally(() => location.reload());
    return;
  }
  applyEbook();
  applyTheme();
  applyDensity();
  applyReading();
  applyShortcuts(settings().shortcuts);
  applyGlobalKeys();
  document.body.classList.toggle("chip-always", !settings().appearance.pageNumberWhileScrolling);
  setTileCacheMB(settings().performance.cacheMB);
  updateChrome();
}
onSettingsChange(applySettings);
// settings.json edited by hand: picked up on coming back to the window
window.addEventListener("focus", () => reloadIfEdited());

// one time: SumatraPDF's preferences and history, if it's installed
async function importSumatraOnce() {
  if (settings().imported.sumatra) return;
  const raw = await invoke<any>("sumatra_settings", { path: null }).catch(() => null);
  if (!raw) {
    // nothing to bring over; don't look again
    await updateSettings((s) => (s.imported.sumatra = Date.now()));
    return;
  }
  const n = await importSumatra(raw);
  toast(tr("SumatraPDF の設定と履歴（{0}件）を読み込みました", n), "success");
}

// SumatraPDF's settings (parsed by Rust) into ours; returns new history entries
async function importSumatra(raw: any): Promise<number> {
  await updateSettings((s) => {
    applySumatraPrefs(raw, s);
    s.imported.sumatra = Date.now();
  });
  const files: any[] = Array.isArray(raw.FileStates) ? raw.FileStates : [];
  const items = files
    .filter((f) => typeof f.FilePath === "string" && f.FilePath)
    .map((f, i) => {
      const mode = String(f.DisplayMode ?? "");
      const zoom = sumatraZoom(f.Zoom);
      const page = parseInt(f.PageNo, 10);
      return {
        path: f.FilePath as string,
        page: Number.isFinite(page) && page > 0 ? page : 1,
        pages: parseInt(f.PageCount, 10) || 0,
        // FileStates is newest first; keep that order
        opened: Date.now() - (i + 1) * 60_000,
        pinned: f.IsPinned === "true",
        open_count: parseInt(f.OpenCount, 10) || 0,
        view: mode
          ? {
              layout: {
                columns: /book|facing/.test(mode) ? 2 : 1,
                cover: /book/.test(mode),
                continuous: mode === "automatic" || /continuous/.test(mode),
                rtl: false,
              },
              zoom: zoom ?? "fitWidth",
              rot: (((parseInt(f.Rotation, 10) || 0) % 360) + 360) % 360,
            }
          : undefined,
      };
    });
  // favorites -> bookmarks
  const favs = files.flatMap((f) =>
    Array.isArray(f.Favorites)
      ? f.Favorites.map((fav: any) => ({
          path: f.FilePath as string,
          page: parseInt(fav.PageNo, 10) || 0,
          name: String(fav.Name ?? "") || tr("{0}ページ", fav.PageNo),
          created: Date.now(),
        })).filter((b: { page: number }) => b.page > 0)
      : [],
  );
  if (favs.length > 0) await bookmarks.import(favs);
  return importRecent(items as any);
}

setReadAloudProblemHandler((m) => toast(m));
setOpenAiSettings(() => showSettings("ai"));

// an attachment listed in the TOC: opened internally if safe, otherwise saved
setAttachmentHandler(async (view, no, name, how) => {
  const safeName = name || "attachment";
  const canOpenInternally = how === "open" && SAFE_INTERNAL_ATTACHMENT_RE.test(safeName);
  let dest: string | null;
  if (!canOpenInternally) {
    if (how === "open") {
      toast(tr("この形式の添付ファイルは保存してから開いてください"));
    }
    dest = await saveDialog({ defaultPath: safeName });
    if (!dest) return;
  } else {
    dest = await invoke<string>("temp_path", { name: safeName });
  }
  try {
    await invoke("save_attachment", { id: view.info.id, no, dest });
  } catch {
    toast(tr("添付ファイルを取り出せませんでした"));
    return;
  }
  if (!canOpenInternally)
    toast(tr("保存しました"), "success", { label: tr("フォルダを開く"), run: () => revealItemInDir(dest!) });
  else openPath(dest);
});

setAnnotChangeHandler((v) => {
  if (v === activeView()) {
    refreshAnnotPanel();
    renderAnnotBar();
  }
  renderTabs();
  updateChrome();
});

// closing the window: ask about unsaved annotations and always release C++ doc handles
win
  .onCloseRequested(async (e) => {
    e.preventDefault();
    const dirty = tabs.filter((t) => t.kind === "doc" && isDirty(t.view));
    for (const t of dirty) if (!(await confirmClose(t))) return;
    for (const t of dirty) if (t.kind === "doc") forgetAnnots(t.view);
    await closeAllDocs();
    await win.destroy();
  })
  .catch(() => {});

// ---- startup ----

(async () => {
  await loadSettings();
  await importBrowserStorage();
  await loadLibrary();
  await importBrowserHistory();
  applySettings();
  setPanel(prefs.panel);
  activate(null);

  if (!isMainWindow) {
    const path = startParams.get("open");
    if (path) {
      await openPath(path);
      const page = Number(startParams.get("page"));
      if (page > 0) activeView()?.goToPage(page);
    }
    sessionReady = true;
    if (!active) activate(null);
    return;
  }
  const cli = await initialCli().catch(() => null);
  if (cli && (cli.files.length > 0 || cli.forward)) {
    // the session first when asked only to jump: the PDF may be one of its tabs
    if (!cli.files.length && settings().open.restoreSession) await restoreSession();
    await handleCli(cli);
  } else if (settings().open.restoreSession) {
    await restoreSession();
  }
  if (cli?.inverseSearch != null && cli.files.length === 0 && !cli.forward) await handleCli(cli);
  listen<Cli>("cli", (e) => handleCli(e.payload));
  checkDaily();
  sessionReady = true;
  saveSession();
  await importSumatraOnce();
  if (!active) activate(null);
})();
