// The one question the app asks in a dialog: save before closing?
// (Everything else happens in place.) Enter saves, Esc cancels.

import { tr } from "./i18n";
export type SaveAnswer = "save" | "discard" | "cancel";

export function askSave(title: string): Promise<SaveAnswer> {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dlg-backdrop";
    const box = document.createElement("div");
    box.className = "dlg ask";
    box.role = "alertdialog";
    box.ariaModal = "true";
    const h = document.createElement("h2");
    h.className = "subtitle";
    h.textContent = tr("「{0}」の注釈を保存しますか？", title);
    const row = document.createElement("div");
    row.className = "ask-buttons";
    const mk = (label: string, cls: string, a: SaveAnswer) => {
      const b = document.createElement("button");
      b.className = `btn ${cls}`;
      b.textContent = label;
      b.addEventListener("click", () => done(a));
      return b;
    };
    const save = mk(tr("保存"), "primary", "save");
    row.append(mk(tr("保存しない"), "plain", "discard"), mk(tr("キャンセル"), "plain", "cancel"), save);
    box.append(h, row);
    backdrop.append(box);

    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        done("cancel");
      }
    };
    function done(a: SaveAnswer) {
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(a);
    }
    document.addEventListener("keydown", onKey, true);
    document.body.append(backdrop);
    save.focus();
  });
}

// one line of text (a new name, a URL); Enter OKs, Esc cancels -> null
export function askText(o: { title: string; note?: string; value?: string; ok: string; select?: [number, number] }) {
  return new Promise<string | null>((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dlg-backdrop";
    const box = document.createElement("div");
    box.className = "dlg ask";
    box.role = "dialog";
    box.ariaModal = "true";
    const h = document.createElement("h2");
    h.className = "subtitle";
    h.textContent = o.title;
    const input = document.createElement("input");
    input.className = "field ask-input";
    input.value = o.value ?? "";
    input.spellcheck = false;
    const p = document.createElement("p");
    p.className = "ask-text";
    p.textContent = o.note ?? "";
    const row = document.createElement("div");
    row.className = "ask-buttons";
    const cancel = document.createElement("button");
    cancel.className = "btn plain";
    cancel.textContent = tr("キャンセル");
    cancel.addEventListener("click", () => done(null));
    const ok = document.createElement("button");
    ok.className = "btn primary";
    ok.textContent = o.ok;
    ok.addEventListener("click", () => done(input.value.trim() || null));
    row.append(cancel, ok);
    box.append(h, input, ...(o.note ? [p] : []), row);
    backdrop.append(box);
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        done(null);
      } else if (e.key === "Enter") {
        e.preventDefault();
        done(input.value.trim() || null);
      }
    };
    function done(v: string | null) {
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(v);
    }
    document.addEventListener("keydown", onKey, true);
    document.body.append(backdrop);
    input.focus();
    if (o.select) input.setSelectionRange(o.select[0], o.select[1]);
    else input.select();
  });
}

// a yes / no about something that can't be taken back in the app
export function askConfirm(o: { title: string; note: string; ok: string }) {
  return new Promise<boolean>((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "dlg-backdrop";
    const box = document.createElement("div");
    box.className = "dlg ask";
    box.role = "alertdialog";
    box.ariaModal = "true";
    const h = document.createElement("h2");
    h.className = "subtitle";
    h.textContent = o.title;
    const p = document.createElement("p");
    p.className = "ask-text";
    p.textContent = o.note;
    const row = document.createElement("div");
    row.className = "ask-buttons";
    const cancel = document.createElement("button");
    cancel.className = "btn plain";
    cancel.textContent = tr("キャンセル");
    cancel.addEventListener("click", () => done(false));
    const ok = document.createElement("button");
    ok.className = "btn primary";
    ok.textContent = o.ok;
    ok.addEventListener("click", () => done(true));
    row.append(cancel, ok);
    box.append(h, p, row);
    backdrop.append(box);
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        done(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        done(true);
      }
    };
    function done(v: boolean) {
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(v);
    }
    document.addEventListener("keydown", onKey, true);
    document.body.append(backdrop);
    cancel.focus();
  });
}
