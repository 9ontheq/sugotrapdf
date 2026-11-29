// Command palette (Ctrl+K). One search over commands, open documents and
// recent files, in that order and under those headings.
//   ">"      commands only
//   "123"    go to that page
// The selected row is marker yellow; matched characters are bold.

import { tr } from "./i18n";
import { allCommands, Command, displayKey, isEnabled } from "./commands";
import { icon, IconName } from "./icons";

export interface PaletteSource {
  tabs: { title: string; meta: string; activate: () => void }[];
  recent: { title: string; meta: string; open: () => void }[];
  marks: { title: string; meta: string; go: () => void }[];
  workspaces: { title: string; meta: string; open: () => void }[];
  goToPage: ((n: number) => void) | null;
}

interface Entry {
  label: string;
  match: number[]; // indexes into label to bold
  icon: IconName;
  key: string;
  meta: string;
  disabled: boolean;
  run: () => void;
}

interface Group {
  title: string;
  entries: Entry[];
}

const MAX_PER_GROUP = 8;

const root = document.getElementById("palette")!;
const input = document.getElementById("palette-input") as HTMLInputElement;
const list = document.getElementById("palette-list")!;

let groups: Group[] = [];
let flat: Entry[] = [];
let selected = 0;
let source: PaletteSource = { tabs: [], recent: [], marks: [], workspaces: [], goToPage: null };
let returnFocus: HTMLElement | null = null;

// fuzzy subsequence match: score (lower is better) and matched indexes,
// rewarding consecutive and word-start hits; null = no match
function fuzzy(query: string, text: string): { score: number; idx: number[] } | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx: number[] = [];
  let ti = 0;
  let score = 0;
  let prev = -2;
  for (const ch of q) {
    if (ch === " ") continue;
    const at = t.indexOf(ch, ti);
    if (at < 0) return null;
    score += at === prev + 1 ? 0 : at - ti + 1;
    idx.push(at);
    prev = at;
    ti = at + 1;
  }
  return { score, idx };
}

function filter<T>(query: string, items: T[], label: (x: T) => string, extra?: (x: T) => string) {
  const out: { item: T; score: number; idx: number[] }[] = [];
  for (const item of items) {
    if (query === "") {
      out.push({ item, score: 0, idx: [] });
      continue;
    }
    const m = fuzzy(query, label(item));
    const mx = !m && extra ? fuzzy(query, extra(item)) : null;
    if (m) out.push({ item, score: m.score, idx: m.idx });
    else if (mx) out.push({ item, score: mx.score + 50, idx: [] });
  }
  return out.sort((a, b) => a.score - b.score).slice(0, MAX_PER_GROUP);
}

function build(raw: string) {
  const commandsOnly = raw.startsWith(">");
  const q = (commandsOnly ? raw.slice(1) : raw).trim();
  groups = [];

  const n = Number(q);
  if (!commandsOnly && source.goToPage && q !== "" && Number.isInteger(n) && n > 0) {
    const jump = source.goToPage;
    groups.push({
      title: tr("移動"),
      entries: [
        {
          label: tr("{0}ページへ移動", n),
          match: [],
          icon: "arrowRight",
          key: "Enter",
          meta: "",
          disabled: false,
          run: () => jump(n),
        },
      ],
    });
  }

  const cmds = filter(
    q,
    allCommands(),
    (c: Command) => c.title,
    (c) => c.id,
  );
  if (cmds.length > 0) {
    groups.push({
      title: tr("コマンド"),
      entries: cmds.map(({ item: c, idx }) => ({
        label: c.title,
        match: idx,
        icon: c.icon ?? "arrowRight",
        key: displayKey(c),
        meta: "",
        disabled: !isEnabled(c),
        run: c.run,
      })),
    });
  }

  if (!commandsOnly) {
    const tabs = filter(q, source.tabs, (t) => t.title);
    if (tabs.length > 0) {
      groups.push({
        title: tr("開いている文書"),
        entries: tabs.map(({ item, idx }) => ({
          label: item.title,
          match: idx,
          icon: "document",
          key: "",
          meta: item.meta,
          disabled: false,
          run: item.activate,
        })),
      });
    }
    const ws = filter(q, source.workspaces, (w) => w.title);
    if (ws.length > 0) {
      groups.push({
        title: tr("ワークスペース"),
        entries: ws.map(({ item, idx }) => ({
          label: item.title,
          match: idx,
          icon: "squareMultiple",
          key: "",
          meta: item.meta,
          disabled: false,
          run: item.open,
        })),
      });
    }
    // bookmarks only when searched for: they'd crowd the list otherwise
    const marks = q
      ? filter(
          q,
          source.marks,
          (m) => m.title,
          (m) => m.meta,
        )
      : [];
    if (marks.length > 0) {
      groups.push({
        title: tr("しおり"),
        entries: marks.map(({ item, idx }) => ({
          label: item.title,
          match: idx,
          icon: "bookmark",
          key: "",
          meta: item.meta,
          disabled: false,
          run: item.go,
        })),
      });
    }
    const recent = filter(q, source.recent, (r) => r.title);
    if (recent.length > 0) {
      groups.push({
        title: tr("最近開いたファイル"),
        entries: recent.map(({ item, idx }) => ({
          label: item.title,
          match: idx,
          icon: "folderOpen",
          key: "",
          meta: item.meta,
          disabled: false,
          run: item.open,
        })),
      });
    }
  }

  flat = groups.flatMap((g) => g.entries);
  selected = Math.max(
    0,
    flat.findIndex((e) => !e.disabled),
  );
  render();
}

function labelWithMatches(e: Entry): HTMLElement {
  const span = document.createElement("span");
  span.className = "lbl";
  const set = new Set(e.match);
  let run = "";
  let bold = false;
  const flush = () => {
    if (!run) return;
    if (bold) {
      const b = document.createElement("b");
      b.textContent = run;
      span.append(b);
    } else {
      span.append(run);
    }
    run = "";
  };
  [...e.label].forEach((ch, i) => {
    const isMatch = set.has(i);
    if (isMatch !== bold) {
      flush();
      bold = isMatch;
    }
    run += ch;
  });
  flush();
  return span;
}

function render() {
  const nodes: HTMLElement[] = [];
  let i = 0;
  for (const g of groups) {
    const h = document.createElement("div");
    h.className = "grp caption";
    h.textContent = g.title;
    nodes.push(h);
    for (const e of g.entries) {
      const idx = i++;
      const row = document.createElement("div");
      row.className = "row" + (idx === selected ? " sel" : "") + (e.disabled ? " off" : "");
      row.role = "option";
      row.ariaSelected = String(idx === selected);
      row.append(icon(e.icon, "ic"), labelWithMatches(e));
      if (e.meta) {
        const m = document.createElement("span");
        m.className = "meta numeric";
        m.textContent = e.meta;
        row.append(m);
      }
      if (e.key) {
        const k = document.createElement("span");
        k.className = "key caption";
        k.textContent = e.key;
        row.append(k);
      }
      row.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        choose(idx);
      });
      row.addEventListener("mousemove", () => {
        if (selected !== idx) {
          selected = idx;
          render();
        }
      });
      nodes.push(row);
    }
  }
  if (flat.length === 0) {
    const none = document.createElement("div");
    none.className = "none";
    none.textContent = tr("一致するものはありません");
    nodes.push(none);
  }
  list.replaceChildren(...nodes);
  list.querySelector(".row.sel")?.scrollIntoView({ block: "nearest" });
}

function move(d: 1 | -1) {
  if (flat.length === 0) return;
  let i = selected;
  for (let n = 0; n < flat.length; n++) {
    i = (i + d + flat.length) % flat.length;
    if (!flat[i].disabled) break;
  }
  selected = i;
  render();
}

function choose(i: number) {
  const e = flat[i];
  if (!e || e.disabled) return;
  closePalette();
  e.run();
}

export function openPalette(src: PaletteSource, initial = "") {
  source = src;
  if (root.hidden) {
    returnFocus = document.activeElement as HTMLElement | null;
  }
  root.hidden = false;
  input.value = initial;
  build(initial);
  input.focus();
  input.select();
}

export function closePalette() {
  if (root.hidden) return;
  root.hidden = true;
  returnFocus?.focus({ preventScroll: true });
}

export function paletteOpen() {
  return !root.hidden;
}

input.addEventListener("input", () => build(input.value));
input.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    move(e.key === "ArrowDown" ? 1 : -1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    choose(selected);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closePalette();
  }
});
// no backdrop: clicking anywhere outside the box closes it
// pointerdown in the capture phase, for the same reason as the menu's
// (src/menu.ts): clicks on page text send no mousedown in WebView2
document.addEventListener(
  "pointerdown",
  (e) => {
    if (!root.hidden && !root.contains(e.target as Node)) closePalette();
  },
  true,
);
