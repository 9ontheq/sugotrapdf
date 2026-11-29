// 書き出し: everything that makes a new file from the document, in one
// place. What to make on the left (one level), its few choices on the right
// with a line saying what will happen, then 書き出す… asks where.

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";

export type ExportKind =
  | "compress"
  | "encrypt"
  | "decrypt"
  | "bake"
  | "watermark"
  | "pagenum"
  | "images"
  | "text"
  | "annots"
  | "ocr"
  | "topdf";

export interface ExportTarget {
  id: number;
  path: string;
  password?: string;
  isPdf: boolean;
  pageCount: number;
  dirty: () => boolean;
  saveAnnots: () => Promise<boolean>;
}

export interface ExportHooks {
  // a PDF that was written: open it (replacing the tab when inPlace); note
  // is what to tell the reader about it
  openPdf: (path: string, inPlace: boolean, note: string) => void;
  reveal: (path: string) => void;
  toast: (msg: string, kind?: "info" | "success", action?: { label: string; run: () => void }) => void;
}

interface KindInfo {
  id: ExportKind;
  label: string;
  pdfOnly?: boolean;
  nonPdfOnly?: boolean;
  needsPassword?: boolean;
  what: string; // the explanation at the top of the panel
}

const KINDS: KindInfo[] = [
  {
    id: "compress",
    label: tr("軽くする"),
    pdfOnly: true,
    what: tr("画像を縮小し、不要なデータを削除"),
  },
  {
    id: "encrypt",
    label: tr("パスワードを付ける"),
    pdfOnly: true,
    what: tr("開くときにパスワードを求める（AES-256）"),
  },
  {
    id: "decrypt",
    label: tr("パスワードを外す"),
    pdfOnly: true,
    needsPassword: true,
    what: tr("パスワードを外す"),
  },
  {
    id: "bake",
    label: tr("注釈を焼き込む"),
    pdfOnly: true,
    what: tr("注釈とフォームを編集できなくする"),
  },
  {
    id: "watermark",
    label: tr("透かし"),
    pdfOnly: true,
    what: tr("各ページの中央に斜めの文字を入れる"),
  },
  { id: "pagenum", label: tr("ページ番号"), pdfOnly: true, what: tr("各ページにページ番号を入れる") },
  {
    id: "ocr",
    label: tr("文字を読み取る（OCR）"),
    what: tr("スキャンした文書を検索できるように"),
  },
  { id: "images", label: tr("画像に"), what: tr("各ページを画像として保存") },
  { id: "text", label: tr("テキストに"), what: tr("文書のテキストを抽出") },
  { id: "annots", label: tr("注釈の一覧"), pdfOnly: true, what: tr("注釈をページ順に一覧") },
  { id: "topdf", label: tr("PDF に変換"), nonPdfOnly: true, what: tr("電子書籍・コミック・OFD を PDF に変換") },
];

const EBOOK_SIZES: [string, string, number, number][] = [
  ["a5", "A5", 420, 595],
  ["a4", "A4", 595, 842],
  ["a6", "A6", 298, 420],
  ["letter", "Letter", 612, 792],
];

let open = false;

export function exportOpen() {
  return open;
}

export function openExport(t: ExportTarget, hooks: ExportHooks, start?: ExportKind) {
  if (open) return;
  open = true;
  const kinds = KINDS.filter(
    (k) => (!k.pdfOnly || t.isPdf) && (!k.nonPdfOnly || !t.isPdf) && (!k.needsPassword || !!t.password),
  );
  let kind: ExportKind = start && kinds.some((k) => k.id === start) ? start : kinds[0].id;
  const returnFocus = document.activeElement as HTMLElement | null;

  // choices, kept while the dialog is open
  const o = {
    quality: "balanced",
    pw: "",
    pw2: "",
    watermark: tr("社外秘"),
    pagenum: "{n} / {total}",
    position: 0,
    imgFormat: "png",
    dpi: 150,
    pages: "",
    textFormat: "txt",
    annotsFormat: "md",
    ebookSize: "a5",
    ocrLang: "jpn+eng",
    ocrDpi: 300,
    fontSize: 11,
  };

  const backdrop = document.createElement("div");
  backdrop.className = "dlg-backdrop";
  const win = document.createElement("div");
  win.className = "dlg settings";
  win.role = "dialog";
  win.ariaModal = "true";
  win.ariaLabel = tr("書き出し");
  backdrop.append(win);
  const nav = document.createElement("nav");
  nav.className = "set-nav";
  const main = document.createElement("div");
  main.className = "set-main";
  const body = document.createElement("div");
  body.className = "set-body";
  const foot = document.createElement("div");
  foot.className = "set-foot";
  const summary = document.createElement("span");
  summary.className = "set-summary caption";
  const cancel = btn(tr("キャンセル"), "plain", () => close());
  const go = btn(tr("書き出す…"), "primary", () => run());
  foot.append(summary, cancel, go);
  main.append(body, foot);
  win.append(nav, main);

  function close() {
    open = false;
    document.removeEventListener("keydown", onKey, true);
    backdrop.remove();
    returnFocus?.focus({ preventScroll: true });
  }
  function onKey(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      run();
    }
    e.stopPropagation();
  }
  document.addEventListener("keydown", onKey, true);

  function renderNav() {
    const title = document.createElement("div");
    title.className = "set-title";
    title.textContent = tr("書き出し");
    nav.replaceChildren(
      title,
      ...kinds.map((k) => {
        const a = document.createElement("button");
        a.textContent = k.label;
        a.className = k.id === kind ? "on" : "";
        a.addEventListener("click", () => {
          kind = k.id;
          renderNav();
          render();
        });
        return a;
      }),
    );
  }

  // what will happen, in one line under the choices; also enables 書き出す…
  function updateSummary() {
    const [text, ok] = describe();
    summary.textContent = text;
    go.disabled = !ok;
  }

  function describe(): [string, boolean] {
    const fileBased = ["compress", "encrypt", "decrypt", "bake", "images", "text", "ocr"].includes(kind);
    const dirtyNote = fileBased && t.dirty() ? tr("未保存の注釈は先に保存されます") : "";
    const join = (...parts: string[]) => parts.filter(Boolean).join(tr("。"));
    switch (kind) {
      case "encrypt":
        if (!o.pw) return [tr("パスワードを入力してください"), false];
        if (o.pw !== o.pw2) return [tr("確認用のパスワードが一致しません"), false];
        return [join(dirtyNote, tr("パスワードを忘れると開けなくなります")), true];
      case "watermark":
        return o.watermark.trim() ? [dirtyNote, true] : [tr("入れる文字を入力してください"), false];
      case "pagenum":
        return o.pagenum.includes("{n}")
          ? [tr("例: {0}", preview(o.pagenum, 3)), true]
          : [tr("{n} = ページ番号"), false];
      case "images": {
        const n = countPages(o.pages, t.pageCount);
        if (n === 0) return [tr("ページ指定が正しくありません（例: 1-3,5）"), false];
        const fmt = o.imgFormat === "png" ? "PNG" : "JPEG";
        const msg = n === 1 ? tr("1 枚の{0}に保存", fmt) : tr("{0} 枚の{1}に連番で保存", n, fmt);
        return [join(msg, dirtyNote), true];
      }
      default:
        return [dirtyNote, true];
    }
  }

  function render() {
    const info = kinds.find((k) => k.id === kind)!;
    const h = document.createElement("h2");
    h.className = "set-h";
    h.textContent = info.label;
    body.replaceChildren(h, note(info.what), ...panel());
    updateSummary();
  }

  function panel(): HTMLElement[] {
    switch (kind) {
      case "compress":
        return [
          row(
            tr("画質"),
            "",
            seg(
              [
                ["lossless", tr("そのまま")],
                ["balanced", tr("標準（150 dpi）")],
                ["smallest", tr("最小（96 dpi）")],
              ],
              o.quality,
              (v) => (o.quality = v),
            ),
          ),
        ];
      case "encrypt":
        return [
          row(
            tr("パスワード"),
            "",
            input("password", o.pw, (v) => (o.pw = v)),
          ),
          row(
            tr("もう一度"),
            tr("確認用"),
            input("password", o.pw2, (v) => (o.pw2 = v)),
          ),
        ];
      case "watermark":
        return [
          row(
            tr("文字"),
            tr("例: 社外秘、DRAFT、コピー禁止"),
            input("text", o.watermark, (v) => (o.watermark = v)),
          ),
        ];
      case "pagenum":
        return [
          row(
            tr("書式"),
            tr("{n} = ページ番号、{total} = 総ページ数"),
            input("text", o.pagenum, (v) => (o.pagenum = v)),
          ),
          row(
            tr("位置"),
            "",
            seg(
              [
                ["0", tr("下中央")],
                ["1", tr("右下")],
                ["2", tr("左下")],
                ["3", tr("上中央")],
                ["4", tr("右上")],
                ["5", tr("左上")],
              ],
              String(o.position),
              (v) => (o.position = Number(v)),
            ),
          ),
        ];
      case "images":
        return [
          row(
            tr("形式"),
            "",
            seg(
              [
                ["png", "PNG"],
                ["jpeg", "JPEG"],
              ],
              o.imgFormat,
              (v) => (o.imgFormat = v),
            ),
          ),
          row(
            tr("解像度"),
            "",
            seg(
              [
                ["96", "96 dpi"],
                ["150", "150 dpi"],
                ["300", "300 dpi"],
              ],
              String(o.dpi),
              (v) => (o.dpi = Number(v)),
            ),
          ),
          row(
            tr("ページ"),
            tr("空欄ですべて（{0} ページ）。例: 1-3,5", t.pageCount),
            input("text", o.pages, (v) => (o.pages = v)),
          ),
        ];
      case "ocr":
        return [
          row(
            tr("言語"),
            tr("初回は言語データ（数 MB）をダウンロード"),
            seg(
              [
                ["jpn+eng", tr("日本語と英語")],
                ["jpn", tr("日本語")],
                ["eng", tr("英語")],
              ],
              o.ocrLang,
              (v) => (o.ocrLang = v),
            ),
          ),
          row(
            tr("解像度"),
            "",
            seg(
              [
                ["200", "200 dpi"],
                ["300", "300 dpi"],
              ],
              String(o.ocrDpi),
              (v) => (o.ocrDpi = Number(v)),
            ),
          ),
        ];
      case "text":
        return [
          row(
            tr("形式"),
            "",
            seg(
              [
                ["txt", tr("テキスト")],
                ["html", "HTML"],
                ["docx", "Word"],
              ],
              o.textFormat,
              (v) => (o.textFormat = v),
            ),
          ),
        ];
      case "annots":
        return [
          row(
            tr("形式"),
            "",
            seg(
              [
                ["md", "Markdown"],
                ["csv", "CSV"],
              ],
              o.annotsFormat,
              (v) => (o.annotsFormat = v),
            ),
          ),
        ];
      case "topdf":
        return [
          row(
            tr("用紙"),
            tr("電子書籍のページサイズ"),
            seg(
              EBOOK_SIZES.map(([id, label]) => [id, label] as [string, string]),
              o.ebookSize,
              (v) => (o.ebookSize = v),
            ),
          ),
          row(
            tr("文字の大きさ"),
            tr("電子書籍のときだけ（pt）"),
            numberInput(o.fontSize, 6, 32, (v) => (o.fontSize = v)),
          ),
        ];
      default:
        return [];
    }
  }

  async function run() {
    if (go.disabled) return;
    const stem = t.path.replace(/\.[^./\\]+$/, "");
    const ext = {
      compress: "pdf",
      encrypt: "pdf",
      decrypt: "pdf",
      bake: "pdf",
      watermark: "pdf",
      pagenum: "pdf",
      images: o.imgFormat === "png" ? "png" : "jpg",
      text: o.textFormat,
      annots: o.annotsFormat,
      ocr: "pdf",
      topdf: "pdf",
    }[kind];
    const suffix = {
      compress: tr("（軽量）"),
      encrypt: tr("（パスワード付き）"),
      decrypt: tr("（パスワードなし）"),
      bake: tr("（焼き込み）"),
      watermark: tr("（透かし）"),
      pagenum: tr("（ページ番号）"),
      images: "",
      text: "",
      annots: tr("（注釈）"),
      ocr: tr("（OCR）"),
      topdf: "",
    }[kind];
    const picked = await saveDialog({
      defaultPath: `${stem}${suffix}.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (!picked) return;
    let dest = picked;
    // one file per page: name-1.png, name-2.png, …
    if (kind === "images" && countPages(o.pages, t.pageCount) > 1) {
      dest = /(\.[^./\\]+)$/.test(dest) ? dest.replace(/(\.[^./\\]+)$/, "-%d$1") : `${dest}-%d.${ext}`;
    }

    const fileBased = ["compress", "encrypt", "decrypt", "bake", "images", "text", "ocr"].includes(kind);
    if (fileBased && t.dirty() && !(await t.saveAnnots())) return;

    // OCR: the language data first (downloaded once)
    let ocrDir = "";
    if (kind === "ocr") {
      close();
      hooks.toast(tr("準備中…"));
      try {
        ocrDir = await invoke<string>("ocr_data", { langs: o.ocrLang.split("+") });
      } catch {
        hooks.toast(tr("言語データをダウンロードできませんでした"));
        return;
      }
    }

    const src = t.path;
    const password = t.password ?? null;
    const op = {
      compress: {
        kind: "optimize",
        src,
        password,
        quality: o.quality,
        encrypt: null,
        decrypt: false,
        decompress: false,
      },
      encrypt: { kind: "optimize", src, password, quality: "none", encrypt: o.pw, decrypt: false, decompress: false },
      decrypt: { kind: "optimize", src, password, quality: "none", encrypt: null, decrypt: true, decompress: false },
      bake: { kind: "bake", src, password },
      watermark: { kind: "stamp", id: t.id, watermark: true, text: o.watermark, position: 0 },
      pagenum: { kind: "stamp", id: t.id, watermark: false, text: o.pagenum, position: o.position },
      images: {
        kind: "convert",
        src,
        password,
        format: o.imgFormat,
        dpi: o.dpi,
        pages: o.pages || null,
        options: null,
      },
      text: { kind: "convert", src, password, format: o.textFormat, dpi: null, pages: null, options: null },
      ocr: {
        kind: "convert",
        src,
        password,
        format: "ocr",
        dpi: o.ocrDpi,
        pages: null,
        options: `compression=flate,ocr-language=${o.ocrLang},ocr-datadir=${ocrDir}`,
      },
      annots: { kind: "annots", id: t.id },
      topdf: (() => {
        const [, , dx, dy] = EBOOK_SIZES.find(([id]) => id === o.ebookSize)!;
        return { kind: "toPdf", id: t.id, dx, dy, font: o.fontSize };
      })(),
    }[kind];
    const inPlace = samePath(dest, t.path);
    const before = kind === "compress" ? await fileSize(t.path) : 0;
    if (open) close();
    hooks.toast(
      kind === "ocr"
        ? t.pageCount === 1
          ? tr("文字を読み取っています（1 ページ）…")
          : tr("文字を読み取っています（{0} ページ）…", t.pageCount)
        : tr("書き出しています…"),
    );
    try {
      await invoke("export", { op, dest, close: inPlace ? [t.id] : [] });
    } catch (e) {
      const msg = String(e);
      if (inPlace && msg.includes("rename_closed")) {
        // The doc handle was closed before rename failed: ask caller to reopen
        hooks.openPdf(t.path, true, "");
      }
      hooks.toast(failText(msg));
      return;
    }
    if (ext === "pdf") {
      let note = "";
      if (kind === "compress") {
        const after = await fileSize(dest);
        note =
          after > 0 && before > 0 && after >= before
            ? tr("元のファイル（{0}）より小さくなりませんでした", kb(before))
            : `${kb(before)} → ${kb(after)}`;
      }
      hooks.openPdf(dest, inPlace, note);
    } else {
      const first = dest.replace("%d", "1");
      hooks.toast(tr("書き出しました"), "success", { label: tr("フォルダを開く"), run: () => hooks.reveal(first) });
    }
  }

  body.addEventListener("changed", updateSummary);
  renderNav();
  render();
  document.body.append(backdrop);
  go.focus();
}

async function fileSize(path: string) {
  const st = await invoke<[number, number] | null>("file_stamp", { path }).catch(() => null);
  return st ? st[1] : 0;
}

function kb(n: number) {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

function failText(e: string) {
  if (/password/i.test(e)) return tr("パスワードが違います");
  return tr("書き出せませんでした（ファイルが使用中？）");
}

function preview(format: string, n: number) {
  return format.replace(/\{n\}/g, String(n)).replace(/\{total\}/g, "10");
}

// "1-3,5" -> 4; "" -> all; 0 when it doesn't parse or is out of range
function countPages(spec: string, total: number) {
  const s = spec.trim();
  if (!s) return total;
  let n = 0;
  for (const part of s.split(",")) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+|N))?\s*$/i.exec(part);
    if (!m) return 0;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : /n/i.test(m[2]) ? total : Number(m[2]);
    if (a < 1 || b > total || b < a) return 0;
    n += b - a + 1;
  }
  return n;
}

function samePath(a: string, b: string) {
  const norm = (p: string) => (navigator.userAgent.includes("Windows") ? p.replace(/\//g, "\\").toLowerCase() : p);
  return norm(a) === norm(b);
}

// ---- small widgets, like the settings dialog's ----

function btn(label: string, kind: string, run: () => void) {
  const b = document.createElement("button");
  b.className = `btn ${kind}`;
  b.textContent = label;
  b.addEventListener("click", run);
  return b;
}

function note(text: string) {
  const p = document.createElement("p");
  p.className = "set-note";
  p.textContent = text;
  return p;
}

export function row(name: string, help: string, control: HTMLElement) {
  const r = document.createElement("div");
  r.className = "set-row";
  const text = document.createElement("div");
  const n = document.createElement("div");
  n.className = "set-name";
  n.textContent = name;
  text.append(n);
  if (help) {
    const h = document.createElement("div");
    h.className = "set-help caption";
    h.textContent = help;
    text.append(h);
  }
  r.append(text, control);
  return r;
}

export function input(type: string, value: string, set: (v: string) => void) {
  const i = document.createElement("input");
  i.className = "field set-input";
  i.type = type;
  i.value = value;
  i.spellcheck = false;
  i.addEventListener("input", () => {
    set(i.value);
    i.dispatchEvent(new CustomEvent("changed", { bubbles: true }));
  });
  return i;
}

function numberInput(value: number, min: number, max: number, set: (v: number) => void) {
  const i = document.createElement("input");
  i.className = "field numeric";
  i.type = "number";
  i.min = String(min);
  i.max = String(max);
  i.value = String(value);
  i.addEventListener("input", () => {
    const v = Number(i.value);
    if (v >= min && v <= max) set(v);
  });
  return i;
}

export function seg(opts: [string, string][], value: string, set: (v: string) => void) {
  const box = document.createElement("div");
  box.className = "seg-ctl";
  box.role = "radiogroup";
  const draw = () =>
    box.replaceChildren(
      ...opts.map(([v, label]) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.role = "radio";
        b.ariaChecked = String(v === value);
        b.className = v === value ? "on" : "";
        b.addEventListener("click", () => {
          value = v;
          set(v);
          draw();
          box.dispatchEvent(new CustomEvent("changed", { bubbles: true }));
        });
        return b;
      }),
    );
  draw();
  return box;
}
