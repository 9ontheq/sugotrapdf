// Popover menu (the toolbar's "…", later right-click): rows of
// icon · name · note (shortcut or current value). Items that can't be used
// stay visible in ink-subtle with the reason in the note.

import { IconName, icon } from "./icons";

export interface MenuItem {
  label: string;
  icon?: IconName;
  note?: string;
  disabled?: boolean;
  checked?: boolean; // a check in the icon's place
  desc?: string; // a second, muted line saying what it does (only where the name isn't enough)
  run?: () => void;
}

// one-of-several choice in place: a caption and segmented buttons, instead
// of a row per option or a submenu
export interface MenuChoices {
  caption: string;
  choices: { label: string; on: boolean; run: () => void }[];
}

// a row of colors with their names; the current or last used one is ringed
export interface MenuSwatches {
  swatches: { name: string; hex: string; on?: boolean; run: () => void }[];
}

export type MenuEntry = MenuItem | MenuSwatches | MenuChoices | "separator";

let open: HTMLElement | null = null;
let returnFocus: HTMLElement | null = null;

export function closeMenu() {
  if (!open) return;
  open.remove();
  open = null;
  returnFocus?.focus({ preventScroll: true });
}

export function menuOpen() {
  return open !== null;
}

// shows the menu under anchor, right-aligned to it, or at a point (right-click)
export function showMenu(anchor: HTMLElement | { x: number; y: number }, entries: MenuEntry[]) {
  closeMenu();
  returnFocus = document.activeElement as HTMLElement | null;

  const el = document.createElement("div");
  el.className = "menu";
  el.role = "menu";
  const rows: HTMLElement[] = [];
  for (const e of entries) {
    if (e === "separator") {
      const sep = document.createElement("div");
      sep.className = "menu-sep";
      el.append(sep);
      continue;
    }
    if ("swatches" in e) {
      const row = document.createElement("div");
      row.className = "menu-swatches";
      for (const c of e.swatches) {
        const b = document.createElement("button");
        b.className = "menu-swatch" + (c.on ? " on" : "");
        b.title = c.name;
        const dot = document.createElement("span");
        dot.className = "dot";
        dot.style.background = c.hex;
        const name = document.createElement("span");
        name.className = "caption";
        name.textContent = c.name;
        b.append(dot, name);
        b.addEventListener("click", () => {
          closeMenu();
          c.run();
        });
        row.append(b);
        rows.push(b);
      }
      el.append(row);
      continue;
    }
    if ("choices" in e) {
      const row = document.createElement("div");
      row.className = "menu-choices";
      const cap = document.createElement("span");
      cap.className = "caption";
      cap.textContent = e.caption;
      const seg = document.createElement("div");
      seg.className = "menu-seg";
      seg.role = "radiogroup";
      seg.ariaLabel = e.caption;
      for (const c of e.choices) {
        const b = document.createElement("button");
        b.textContent = c.label;
        b.role = "radio";
        b.ariaChecked = String(c.on);
        if (c.on) b.className = "on";
        b.addEventListener("click", () => {
          closeMenu();
          c.run();
        });
        seg.append(b);
        rows.push(b);
      }
      row.append(cap, seg);
      el.append(row);
      continue;
    }
    const row = document.createElement("button");
    row.className = "menu-row" + (e.disabled ? " off" : "") + (e.desc ? " has-desc" : "");
    row.role = "menuitem";
    row.disabled = !!e.disabled;
    const ic = e.checked ? icon("check") : e.icon ? icon(e.icon) : document.createElement("span");
    if (e.checked !== undefined) row.role = "menuitemcheckbox";
    if (e.checked) row.ariaChecked = "true";
    ic.classList.add("menu-ic");
    const label = document.createElement("span");
    label.className = "menu-label";
    label.textContent = e.label;
    if (e.desc) {
      const d = document.createElement("span");
      d.className = "menu-desc caption";
      d.textContent = e.desc;
      label.append(d);
    }
    const note = document.createElement("span");
    note.className = "menu-note caption";
    note.textContent = e.note ?? "";
    row.append(ic, label, note);
    row.addEventListener("click", () => {
      closeMenu();
      e.run?.();
    });
    el.append(row);
    if (!e.disabled) rows.push(row);
  }

  // keyboard: arrows move, Esc closes
  el.addEventListener("keydown", (ev) => {
    const i = rows.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const d = ev.key === "ArrowDown" ? 1 : -1;
      rows[(i + d + rows.length) % rows.length]?.focus();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu();
    }
  });

  document.body.append(el);
  if (anchor instanceof HTMLElement) {
    const r = anchor.getBoundingClientRect();
    el.style.top = `${r.bottom + 4}px`;
    el.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  } else {
    // keep it inside the window
    const { width, height } = el.getBoundingClientRect();
    el.style.left = `${Math.min(anchor.x, window.innerWidth - width - 8)}px`;
    el.style.top = `${Math.min(anchor.y, window.innerHeight - height - 8)}px`;
  }
  open = el;
  rows[0]?.focus();
}

// pointerdown, in the capture phase: the page view calls preventDefault on
// pointerdown over text (to select), and Chromium (WebView2) then sends no
// mousedown at all, so a mousedown listener never heard those clicks
document.addEventListener(
  "pointerdown",
  (e) => {
    if (open && !open.contains(e.target as Node)) closeMenu();
  },
  true,
);
