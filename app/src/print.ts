// Printing (Ctrl+P). On Windows: native (printNative below). Elsewhere the
// engine renders every page as an image; they go into a print-only block and
// the webview prints that through the OS print dialog.
//
//   render pages (progress toast, Esc cancels) -> <div id="print-root"> of
//   <img> -> window.print() -> afterprint: free the images
//
// Landscape pages are turned to portrait, as SumatraPDF's auto-rotate does,
// so each fills the (usually portrait) paper.

import { tr } from "./i18n";
import { requestTile } from "./tilequeue";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { progressToast, toast } from "./toast";
import type { DocView } from "./viewer";

const PRINT_DPI = 200;
const PT_PER_INCH = 72;
const PRINT_GIVE_UP_MS = 10 * 60 * 1000; // no afterprint by then: free the images anyway

let running = false;

function printErrorMessage(e: unknown): string {
  const s = String(e);
  if (s.includes("print:no_pages")) return tr("印刷できるページがありません");
  if (s.includes("print:dialog_failed")) return tr("印刷ダイアログを開けませんでした");
  if (s.includes("print:render_failed")) return tr("ページを描画できませんでした");
  return tr("印刷できませんでした");
}

// Windows: the system's print dialog, and the engine draws each page onto
// the printer (src-tauri/src/print_win.rs). No webview print preview there.
async function printNative(view: DocView): Promise<boolean> {
  let progress: ReturnType<typeof progressToast> | null = null;
  const un = await listen<{ done: number; total: number }>("print-progress", (e) => {
    progress ??= progressToast(tr("印刷しています"), () => invoke("print_cancel"));
    progress.update(e.payload.done, e.payload.total);
  });
  try {
    const r = await invoke<string>("print_native", {
      id: view.info.id,
      pages: view.info.pages,
      current: view.currentPage,
      title: view.info.title,
    });
    if (r === "printed") toast(tr("プリンターに送りました"), "success");
    return true;
  } catch (e) {
    if (String(e).includes("unsupported")) return false;
    toast(printErrorMessage(e));
    return true;
  } finally {
    un();
    (progress as ReturnType<typeof progressToast> | null)?.done();
  }
}

// Windows 10 / 11: the system's print dialog with its own preview; pages are
// drawn by the engine as the dialog asks (src-tauri/src/print_modern.rs).
// Listeners are registered BEFORE invoking so early events aren't missed,
// and `running` stays true until print-done or timeout.
let activeModernCleanup: (() => void) | null = null;

async function printModern(view: DocView): Promise<boolean> {
  activeModernCleanup?.();
  let progress: ReturnType<typeof progressToast> | null = null;
  let timer: number | undefined;
  let unProgress: (() => void) | null = null;
  let unDone: (() => void) | null = null;

  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    progress?.done();
    unProgress?.();
    unDone?.();
    unProgress = null;
    unDone = null;
    if (activeModernCleanup === cleanup) activeModernCleanup = null;
    running = false;
  };
  activeModernCleanup = cleanup;

  unProgress = await listen<{ done: number; total: number }>("print-progress", (e) => {
    progress ??= progressToast(tr("印刷しています"), () => invoke("print_cancel"));
    progress.update(e.payload.done, e.payload.total);
  });
  unDone = await listen<number>("print-done", (e) => {
    cleanup();
    if (e.payload === 3) toast(tr("プリンターに送りました"), "success");
    else if (e.payload === 4 || e.payload === 2)
      toast(e.payload === 2 ? tr("印刷を取り消しました") : tr("印刷できませんでした"));
  });
  try {
    await invoke<string>("print_modern", { id: view.info.id, pages: view.info.pages, title: view.info.title });
  } catch {
    cleanup();
    return false; // not available: the classic dialog
  }
  // Safety net if the OS dialog is dismissed without emitting print-done
  timer = window.setTimeout(cleanup, PRINT_GIVE_UP_MS);
  return true;
}

export async function printDoc(view: DocView) {
  if (running) return;
  if (navigator.userAgent.includes("Windows")) {
    running = true;
    const modern = await printModern(view);
    if (modern) return; // cleanup() resets `running` on print-done / timeout
    try {
      if (await printNative(view)) return;
    } finally {
      running = false;
    }
  }
  running = true;
  const n = view.pageCount;
  let cancelled = false;
  const progress = progressToast(tr("印刷の準備中"), () => (cancelled = true));

  try {
    const imgs: HTMLImageElement[] = [];
    for (let i = 0; i < n && !cancelled; i++) {
      const [w, h] = view.info.pages[i];
      const rot = w > h ? 90 : 0;
      const t = requestTile(
        { doc: view.info.id, page: i + 1, zoom: PRINT_DPI / PT_PER_INCH, x: 0, y: 0, w, h, rot },
        0,
      );
      const bmp = await t.done;
      if (!bmp) continue;
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      c.getContext("2d")!.drawImage(bmp, 0, 0);
      bmp.close();
      // a data URL: a print preview may not read the page's blob: URLs
      const blob = await c.convertToBlob({ type: "image/png" });
      const url = await new Promise<string>((resolve) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result as string);
        r.readAsDataURL(blob);
      });
      const img = document.createElement("img");
      img.src = url;
      img.alt = tr("{0}ページ", i + 1);
      imgs.push(img);
      progress.update(i + 1, n);
    }
    progress.done();
    if (cancelled || imgs.length === 0) return;

    const root = document.createElement("div");
    root.id = "print-root";
    root.append(...imgs);
    document.body.append(root);
    await Promise.all(imgs.map((img) => img.decode().catch(() => {})));

    // WebView2's print preview is asynchronous: keep the images until it's
    // done (afterprint). The block is invisible on screen meanwhile.
    await new Promise<void>((resolve) => {
      window.addEventListener("afterprint", () => resolve(), { once: true });
      window.print();
      setTimeout(resolve, PRINT_GIVE_UP_MS);
    });
    root.remove();
  } finally {
    progress.done();
    running = false;
  }
}
