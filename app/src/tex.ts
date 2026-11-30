// LaTeX (SyncTeX) on the UI side. See src-tauri/src/tex.rs for the rest.
//   inverse search: double click on a page -> the editor at that line
//   forward search: the editor -> this page, the line marked for a moment

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { PageRect } from "./core";
import { settings } from "./settings";
import { DocView } from "./viewer";

export interface Editor {
  name: string;
  cmd: string;
}

export interface Forward {
  pdf: string | null;
  src: string;
  line: number;
  col: number;
}

export interface Cli {
  files: string[];
  page: number | null;
  namedDest: string | null;
  search: string | null;
  forward: Forward | null;
  inverseSearch: string | null;
  focus: boolean;
}

type SyncOp =
  | { op: "available" }
  | { op: "toSource"; page: number; x: number; y: number }
  | { op: "toDoc"; src: string; line: number; col: number };

// SumatraPDF's PDFSYNCERR_* codes, as the reader should hear them
const SYNC_ERRORS: Record<number, string> = {
  1: tr("同期ファイル（.synctex.gz）がありません。-synctex=1 でコンパイルしてください"),
  2: tr("同期ファイルを開けませんでした"),
  3: tr("同期ファイルにこのページがありません"),
  4: tr("この位置には対応するソースがありません"),
  5: tr("このソースファイルは同期ファイルに含まれていません"),
  6: tr("このソースファイルの記録がありません"),
  7: tr("この行に対応する場所がありません"),
  8: tr("この行に対応する場所がありません"),
};

export function syncErrorText(e: unknown) {
  const m = /^sync:(\d+)/.exec(String(e));
  return (m && SYNC_ERRORS[Number(m[1])]) || tr("同期できませんでした");
}

const sync = (id: number, op: SyncOp) => invoke<string>("sync", { id, op });

// which documents have a sync file: double click means inverse search there
const syncable = new WeakMap<DocView, boolean>();

export function checkSync(view: DocView) {
  sync(view.info.id, { op: "available" })
    .then((r) => syncable.set(view, r === "1"))
    .catch(() => syncable.set(view, false));
}

export function hasSync(view: DocView) {
  return syncable.get(view) === true;
}

let editors: Editor[] | null = null;
export async function detectEditors(): Promise<Editor[]> {
  editors ??= await invoke<Editor[]>("detect_editors").catch(() => []);
  return editors;
}

export const appExe = () => invoke<string>("app_exe").catch(() => "");

// the command to run: the setting, else the first editor found (as
// SumatraPDF does); "" when there's neither
export async function inverseCommand(): Promise<string> {
  const set = settings().tex.inverseSearch.trim();
  if (set) return set;
  return (await detectEditors())[0]?.cmd ?? "";
}

// page point -> source; then the editor. Returns a message for the reader
// when something's missing, null when the editor was started.
export async function inverseSearch(view: DocView, page: number, x: number, y: number): Promise<string | null> {
  let at: { f: string; l: number; c: number };
  try {
    at = JSON.parse(await sync(view.info.id, { op: "toSource", page, x, y }));
  } catch (e) {
    return syncErrorText(e);
  }
  const cmd = await inverseCommand();
  if (!cmd) return "no-editor";
  try {
    await invoke("launch_editor", { cmd, file: at.f, line: at.l, col: at.c });
  } catch (e) {
    if (String(e).includes("source-not-found")) return tr("ソースファイルが見つかりません：{0}", at.f);
    return tr("エディタを起動できませんでした（設定 → LaTeX）");
  }
  return null;
}

// source line -> where it is in this document; null when it isn't there
export async function locate(view: DocView, f: Forward): Promise<{ p: number; r: PageRect[] } | string> {
  try {
    return JSON.parse(await sync(view.info.id, { op: "toDoc", src: f.src, line: f.line, col: f.col }));
  } catch (e) {
    return syncErrorText(e);
  }
}

export const initialCli = () => invoke<Cli>("initial_cli");
