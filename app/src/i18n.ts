// UI language. Every string in the code is written in Japanese and passed
// through tr(); in English it's looked up in locales/en.ts (keyed by the
// Japanese), and anything not there stays Japanese.
//
//   tr("保存しました")               -> "Saved"
//   tr("{0} ページ", n)              -> "Page {0}" with n
//
// The language is known before any module builds its tables (they call tr()
// at load): settings.ts keeps a copy in browser storage, and changing it
// reloads the window.

import en from "./locales/en";

export type Lang = "ja" | "en";

const STORE_KEY = "sugotra.lang";

function initial(): Lang {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORE_KEY);
  } catch {
    stored = null;
  }
  if (stored === "ja" || stored === "en") return stored;
  return navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en";
}

export const lang: Lang = initial();
document.documentElement.lang = lang;

// "auto" follows the system; returns whether it changed (the caller reloads)
export function setLang(choice: "auto" | Lang): boolean {
  const next = choice === "auto" ? (navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en") : choice;
  try {
    if (choice === "auto") localStorage.removeItem(STORE_KEY);
    else localStorage.setItem(STORE_KEY, choice);
  } catch {
    // no storage: the system language it is
  }
  return next !== lang;
}

const dict: Record<string, string> = lang === "en" ? en : {};

// "目次|tab": a context after "|" picks a different translation for the
// same Japanese (a short one for a tab); in Japanese the context is dropped
export function tr(ja: string, ...args: unknown[]): string {
  const bar = ja.indexOf("|");
  const s = dict[ja] ?? (bar > 0 ? ja.slice(0, bar) : ja);
  return args.length === 0
    ? s
    : s.replace(/\{(\d+)\}/g, (m, i) => (Number(i) < args.length ? String(args[Number(i)]) : m));
}

// the attributes and text index.html is written with
export function translateDocument(root: ParentNode = document) {
  if (lang === "ja") return;
  for (const el of root.querySelectorAll<HTMLElement>("[title],[aria-label],[placeholder]")) {
    for (const a of ["title", "aria-label", "placeholder"]) {
      const v = el.getAttribute(a);
      if (v && dict[v]) el.setAttribute(a, dict[v]);
    }
  }
}
