// One notification at a time, bottom center, gone after 4 s (kept while the
// pointer is on it). Wording: the operation's verb + "しました".

import { tr } from "./i18n";
import { icon } from "./icons";

const SHOW_MS = 4000;

const el = document.getElementById("toast")!;
let timer = 0;
let hovered = false;

el.addEventListener("mouseenter", () => {
  hovered = true;
  clearTimeout(timer);
});
el.addEventListener("mouseleave", () => {
  hovered = false;
  schedule();
});

function schedule() {
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (!hovered) el.hidden = true;
  }, SHOW_MS);
}

// action: one button after the text (e.g. 開く after an export)
export function toast(msg: string, kind: "info" | "success" = "info", action?: { label: string; run: () => void }) {
  el.replaceChildren();
  if (kind === "success") {
    el.append(icon("checkmark", "ok"));
  }
  el.append(msg);
  if (action) {
    const b = document.createElement("button");
    b.className = "toast-cancel";
    b.textContent = action.label;
    b.addEventListener("click", () => {
      el.hidden = true;
      action.run();
    });
    el.append(b);
  }
  el.hidden = false;
  schedule();
}

// a toast with a progress bar and page count, for printing and exports.
// Esc or its ✕ calls onCancel. Stays until done().
// unit: "pages" (n / total ページ) or "mb" (n / total MB)
export function progressToast(label: string, onCancel: () => void, unit: "pages" | "mb" = "pages") {
  clearTimeout(timer);
  const text = document.createElement("span");
  text.textContent = label;
  const count = document.createElement("span");
  count.className = "numeric toast-count";
  const bar = document.createElement("span");
  bar.className = "toast-bar";
  const fill = document.createElement("span");
  bar.append(fill);
  const cancel = document.createElement("button");
  cancel.className = "toast-cancel";
  cancel.textContent = tr("キャンセル");
  let finished = false;
  const stop = () => {
    if (finished) return;
    onCancel();
    done();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stop();
    }
  };
  cancel.addEventListener("click", stop);
  document.addEventListener("keydown", onKey, true);
  el.replaceChildren(text, bar, count, cancel);
  el.classList.add("progress");
  el.hidden = false;

  function done() {
    if (finished) return;
    finished = true;
    document.removeEventListener("keydown", onKey, true);
    el.classList.remove("progress");
    el.hidden = true;
  }
  return {
    update(n: number, total: number) {
      count.textContent = unit === "mb" ? `${n} / ${total} MB` : tr("{0} / {1}ページ", n, total);
      fill.style.width = `${(n / Math.max(total, 1)) * 100}%`;
    },
    done,
  };
}
