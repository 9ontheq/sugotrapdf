// Right-click anywhere the page has no menu of its own: never the WebView's
// (Back, Reload, Inspect…). The title bar gets the window's system menu, as a
// native title bar would; text fields get cut / copy / paste; selected text
// gets copy; everything else gets nothing.

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { tr } from "./i18n";
import { showMenu, MenuEntry } from "./menu";

const isWin = navigator.userAgent.includes("Windows");

type Field = HTMLInputElement | HTMLTextAreaElement;

function isTextField(el: Element | null): el is Field {
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return ["text", "search", "password", "url", "email", "number", "tel", ""].includes(el.type);
}

// writes into the field the way typing would, so its input listeners run
function replaceSelection(f: Field, text: string) {
  const start = f.selectionStart ?? f.value.length;
  const end = f.selectionEnd ?? start;
  f.setRangeText(text, start, end, "end");
  f.dispatchEvent(new Event("input", { bubbles: true }));
}

function fieldMenu(f: Field, x: number, y: number) {
  f.focus();
  const start = f.selectionStart ?? 0;
  const end = f.selectionEnd ?? 0;
  const selected = f.value.slice(start, end);
  const secret = f instanceof HTMLInputElement && f.type === "password";
  const editable = !f.readOnly && !f.disabled;
  const entries: MenuEntry[] = [
    {
      label: tr("切り取り"),
      note: "Ctrl+X",
      disabled: !selected || secret || !editable,
      run: () => navigator.clipboard.writeText(selected).then(() => replaceSelection(f, "")),
    },
    {
      label: tr("コピー"),
      icon: "copy",
      note: "Ctrl+C",
      disabled: !selected || secret,
      run: () => navigator.clipboard.writeText(selected),
    },
    {
      label: tr("貼り付け"),
      note: "Ctrl+V",
      disabled: !editable,
      run: () =>
        navigator.clipboard
          .readText()
          .then((t) => {
            f.focus();
            f.setSelectionRange(start, end);
            replaceSelection(f, t);
          })
          .catch(() => {}),
    },
    "separator",
    {
      label: tr("すべて選択"),
      note: "Ctrl+A",
      disabled: !f.value,
      run: () => {
        f.focus();
        f.select();
      },
    },
  ];
  showMenu({ x, y }, entries);
}

async function windowMenu(x: number, y: number) {
  if (isWin) {
    // the real one: Restore, Move, Size, Minimize, Maximize, Close
    const shown = await invoke("system_menu").then(
      () => true,
      () => false,
    );
    if (shown) return;
  }
  const win = getCurrentWindow();
  const max = await win.isMaximized().catch(() => false);
  showMenu({ x, y }, [
    { label: tr("最小化"), icon: "subtract", run: () => win.minimize() },
    {
      label: max ? tr("元に戻す|window") : tr("最大化"),
      icon: max ? "squareMultiple" : "square",
      run: () => win.toggleMaximize(),
    },
    "separator",
    { label: tr("閉じる"), icon: "dismiss", note: "Alt+F4", run: () => win.close() },
  ]);
}

export function installContextMenus() {
  // bubbling: menus of the page's own (tabs, pages, lists) prevent the default first
  document.addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;
    e.preventDefault();
    const target = e.target as Element;
    if (target.closest("#titlebar") && !target.closest("button, [role=tab], input")) {
      void windowMenu(e.clientX, e.clientY);
      return;
    }
    const field = target.closest("input, textarea");
    if (isTextField(field)) {
      fieldMenu(field, e.clientX, e.clientY);
      return;
    }
    const sel = getSelection();
    const text = sel?.toString() ?? "";
    if (text.trim() && sel!.rangeCount > 0 && sel!.getRangeAt(0).intersectsNode(target)) {
      showMenu({ x: e.clientX, y: e.clientY }, [
        { label: tr("コピー"), icon: "copy", note: "Ctrl+C", run: () => navigator.clipboard.writeText(text) },
      ]);
    }
  });
}
