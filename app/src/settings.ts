// Preferences, kept in settings.json (see src-tauri/src/store.rs).
//
// The file holds only what differs from the defaults below, so it stays
// short enough to edit by hand, and a default changed in a later version
// reaches everyone who never touched it. `version` lets load() migrate old
// files: add a step to MIGRATIONS when a key is renamed or reshaped.
//
// Edits made by hand are picked up when the window regains focus.

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";

export type Theme = "system" | "light" | "dark";
export type Reading = "normal" | "sepia" | "night";
export type LayoutChoice = "single" | "facing" | "book";
export type ZoomChoice = "fitWidth" | "fitPage" | "fitContent" | number;
export type PanelChoice = "toc" | "thumbs" | "marks" | "annots" | "info" | "ai";

export interface Settings {
  version: number;
  appearance: {
    theme: Theme;
    reading: Reading;
    brightness: number; // 1 = as rendered
    contrast: number;
    pageNumberWhileScrolling: boolean; // false: always shown
    density: "normal" | "compact";
    language: "auto" | "ja" | "en";
  };
  open: {
    restoreSession: boolean;
    rememberPerFile: boolean; // page, layout, zoom, rotation per file
    reloadOnChange: boolean;
    layout: LayoutChoice; // for files opened the first time
    continuous: boolean;
    zoom: ZoomChoice;
  };
  annotations: {
    highlight: string; // the color A and the selection menu use: last picked
    ink: string; // shapes, text boxes, freehand
    // ready-made text for the テキスト tool; {date} is today, {time} now
    snippets: string[];
  };
  performance: {
    cacheMB: number; // rendered pages kept in memory
  };
  // EPUB, MOBI, FB2…: laid out by the app in this size
  ebook: {
    fontSize: number; // pt
  };
  readAloud: {
    voice: string; // "" = by the text's language
    rate: number;
  };
  // selected text: 翻訳 (in the app) / Web で調べる (in the browser)
  lookup: {
    translate: "google" | "deepl";
    // into this language; Japanese text goes to `other` instead
    into: string;
    other: string;
    search: "google" | "bing" | "duckduckgo" | "wikipedia";
  };
  ai: {
    provider: "api" | "claude-code";
  };
  updates: {
    auto: boolean; // check GitHub Releases once a day
  };
  // LaTeX: SyncTeX
  tex: {
    inverseSearch: string; // editor command line, %f %l %c; "" = first editor found
    keepMark: boolean; // forward search mark stays (SumatraPDF's HighlightPermanent)
  };
  // command id -> keys, only for commands whose keys were changed
  shortcuts: Record<string, string[]>;
  // the window's own state, remembered but not shown in the settings dialog
  window: {
    sidebar: boolean;
    toolbar: boolean;
    sidebarW: number;
    panel: PanelChoice;
  };
  // when one-time imports ran (ms), so they never run twice
  imported: {
    sumatra?: number;
    browserStorage?: number;
  };
}

export const CURRENT_VERSION = 1;

export const DEFAULTS: Settings = {
  version: CURRENT_VERSION,
  appearance: {
    theme: "system",
    reading: "normal",
    brightness: 1,
    contrast: 1,
    pageNumberWhileScrolling: true,
    density: "normal",
    language: "auto",
  },
  open: {
    restoreSession: true,
    rememberPerFile: true,
    reloadOnChange: true,
    layout: "single",
    continuous: true,
    zoom: "fitWidth",
  },
  annotations: { highlight: "#ffd43b", ink: "#d1242f", snippets: ["{date}", tr("確認済み"), tr("要修正")] },
  performance: { cacheMB: 256 },
  tex: { inverseSearch: "", keepMark: false },
  readAloud: { voice: "", rate: 1 },
  ebook: { fontSize: 11 },
  ai: { provider: "api" },
  updates: { auto: true },
  lookup: { translate: "google", into: "ja", other: "en", search: "google" },
  shortcuts: {},
  window: { sidebar: true, toolbar: true, sidebarW: 264, panel: "toc" },
  imported: {},
};

// version n -> n+1, on the raw object read from the file
const MIGRATIONS: ((raw: any) => void)[] = [];

let current: Settings = structuredClone(DEFAULTS);
let lastMtime = 0;
const listeners = new Set<(s: Settings) => void>();

export function settings(): Settings {
  return current;
}

export function onSettingsChange(fn: (s: Settings) => void) {
  listeners.add(fn);
}

function emit() {
  for (const fn of listeners) fn(current);
}

// defaults overlaid with what the file says, section by section; values of
// the wrong type are dropped (a hand edit can't break the app)
function merge(raw: any): Settings {
  const out = structuredClone(DEFAULTS);
  if (!raw || typeof raw !== "object") return out;
  for (const section of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    const def = DEFAULTS[section];
    const got = raw[section];
    if (section === "version") continue;
    if (section === "shortcuts" || section === "imported") {
      if (got && typeof got === "object") (out as any)[section] = { ...got };
      continue;
    }
    if (!got || typeof got !== "object") continue;
    for (const [k, v] of Object.entries(def as object)) {
      const g = got[k];
      // zoom is a word or a number; arrays must stay arrays (typeof null === "object")
      const ok = Array.isArray(v)
        ? Array.isArray(g)
        : (g !== null && typeof g === typeof v) || (k === "zoom" && (typeof g === "number" || typeof g === "string"));
      if (g !== undefined && ok) (out as any)[section][k] = g;
    }
  }
  return out;
}

// only what differs from the defaults
function diff(s: Settings): any {
  const out: any = { version: CURRENT_VERSION };
  for (const section of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    if (section === "version") continue;
    if (section === "shortcuts" || section === "imported") {
      if (Object.keys(s[section]).length > 0) out[section] = s[section];
      continue;
    }
    const d: any = {};
    for (const [k, v] of Object.entries(s[section] as object)) {
      if (JSON.stringify(v) !== JSON.stringify((DEFAULTS as any)[section][k])) d[k] = v;
    }
    if (Object.keys(d).length > 0) out[section] = d;
  }
  return out;
}

export async function loadSettings(): Promise<Settings> {
  const text = await invoke<string | null>("settings_read").catch(() => null);
  let raw: any = null;
  try {
    raw = text ? JSON.parse(text) : null;
  } catch {
    // unreadable: keep the defaults, leave the file alone for the user to fix
    raw = null;
  }
  for (let v = raw?.version ?? CURRENT_VERSION; raw && v < CURRENT_VERSION; v++) MIGRATIONS[v - 1]?.(raw);
  current = merge(raw);
  lastMtime = (await invoke<number | null>("settings_mtime").catch(() => null)) ?? 0;
  return current;
}

export async function saveSettings(next: Settings) {
  current = next;
  emit();
  await invoke("settings_write", { json: JSON.stringify(diff(next), null, 2) + "\n" }).catch(() => {});
  lastMtime = (await invoke<number | null>("settings_mtime").catch(() => null)) ?? 0;
}

// a change to one section, saved
export function updateSettings(f: (s: Settings) => void) {
  const next = structuredClone(current);
  f(next);
  return saveSettings(next);
}

// the file was edited outside the app (checked on window focus)
export async function reloadIfEdited() {
  const m = (await invoke<number | null>("settings_mtime").catch(() => null)) ?? 0;
  if (m === 0 || m === lastMtime) return;
  await loadSettings();
  emit();
}

// ---- one-time imports ----

// the first versions kept preferences in browser storage
export function importBrowserStorage() {
  if (current.imported.browserStorage) return;
  let old: any = null;
  try {
    old = JSON.parse(localStorage.getItem("sugotra.prefs") ?? "null");
  } catch {
    old = null;
  }
  return updateSettings((s) => {
    s.imported.browserStorage = Date.now();
    if (!old) return;
    if (old.theme) s.appearance.theme = old.theme;
    if (old.reading) s.appearance.reading = old.reading;
    if (typeof old.brightness === "number") s.appearance.brightness = old.brightness;
    if (typeof old.contrast === "number") s.appearance.contrast = old.contrast;
    for (const k of ["sidebar", "toolbar", "sidebarW", "panel"] as const) {
      if (old[k] !== undefined) (s.window as any)[k] = old[k];
    }
  });
}

// SumatraPDF's preferences that have a counterpart here. Returns how many
// recent files it brought along (history goes through the library).
export function applySumatraPrefs(raw: any, s: Settings) {
  const yes = (v: unknown) => v === "true";
  if (raw.DefaultDisplayMode) {
    const m = String(raw.DefaultDisplayMode);
    s.open.layout = /book/.test(m) ? "book" : /facing/.test(m) ? "facing" : "single";
    s.open.continuous = m === "automatic" || /continuous/.test(m);
  }
  const z = sumatraZoom(raw.DefaultZoom);
  if (z !== null) s.open.zoom = z;
  if (raw.RestoreSession !== undefined) s.open.restoreSession = yes(raw.RestoreSession);
  if (raw.RememberStatePerDocument !== undefined) s.open.rememberPerFile = yes(raw.RememberStatePerDocument);
  if (raw.ReloadModifiedDocuments !== undefined) s.open.reloadOnChange = yes(raw.ReloadModifiedDocuments);
  if (raw.ShowToolbar !== undefined) s.window.toolbar = yes(raw.ShowToolbar);
  if (raw.ShowToc !== undefined) s.window.sidebar = yes(raw.ShowToc);
  if (typeof raw.InverseSearchCmdLine === "string") s.tex.inverseSearch = raw.InverseSearchCmdLine;
  if (raw.ForwardSearch?.HighlightPermanent !== undefined) s.tex.keepMark = yes(raw.ForwardSearch.HighlightPermanent);
  const theme = String(raw.Theme ?? "").toLowerCase();
  if (theme === "dark" || theme === "darker") s.appearance.theme = "dark";
  else if (theme === "light") s.appearance.theme = "light";
}

// "fit page" / "fit width" / "125" -> ours; null when there's no counterpart
export function sumatraZoom(v: unknown): ZoomChoice | null {
  const t = String(v ?? "").trim();
  if (t === "fit page") return "fitPage";
  if (t === "fit width") return "fitWidth";
  if (t === "fit content") return "fitContent";
  const n = parseFloat(t);
  return Number.isFinite(n) && n > 0 ? n / 100 : null;
}
