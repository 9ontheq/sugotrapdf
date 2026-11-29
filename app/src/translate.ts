// Translation of the selected text in a card next to it, instead of a
// browser tab. Google: the endpoint its own web widgets use, no key, fetched
// here (it answers the webview, not the Rust HTTP client). DeepL: through
// Rust with the key from 設定.

import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { tr } from "./i18n";
import { policyBlocks } from "./commands";
import { settings } from "./settings";
import { toast } from "./toast";

interface Result {
  text: string;
  from: string;
}

async function google(text: string, into: string): Promise<Result> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(into)}&dt=t`;
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", body: new URLSearchParams({ q: text }) });
  } catch {
    throw "translate:network";
  }
  if (!res.ok) throw "translate:service";
  // [[["訳", "original", ...], ...], null, "en", ...]
  const v = await res.json().catch(() => null);
  const out = Array.isArray(v?.[0])
    ? v[0].map((p: unknown[]) => (typeof p?.[0] === "string" ? p[0] : "")).join("")
    : "";
  if (!out) throw "translate:service";
  return { text: out, from: typeof v[2] === "string" ? v[2].toLowerCase() : "" };
}

function translate(text: string, into: string, service: "google" | "deepl"): Promise<Result> {
  if (policyBlocks("translate")) return Promise.reject("translate:policy");
  return service === "deepl" ? invoke<Result>("translate", { text, into }) : google(text, into);
}

let card: HTMLElement | null = null;
let cleanup: (() => void) | null = null;

export function closeTranslation() {
  cleanup?.();
  cleanup = null;
  card?.remove();
  card = null;
}

const clean = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 5000);

// the same text on the service's web page
export function translateUrl(text: string, into: string): string {
  const q = encodeURIComponent(clean(text));
  return settings().lookup.translate === "deepl"
    ? `https://www.deepl.com/translator#auto/${into}/${q}`
    : `https://translate.google.com/?sl=auto&tl=${into}&text=${q}&op=translate`;
}

function errorText(e: unknown): string {
  const s = String(e);
  if (s.includes("translate:no_key")) return tr("DeepL の API キーが未設定です");
  if (s.includes("translate:auth")) return tr("DeepL の API キーが正しくありません");
  if (s.includes("translate:quota")) return tr("DeepL の今月の上限に達しました");
  if (s.includes("translate:policy")) return tr("管理者の設定により利用できません");
  if (s.includes("translate:network")) return tr("接続できませんでした");
  return tr("翻訳できませんでした");
}

export async function showTranslation(at: { x: number; y: number }, raw: string, openSettings: () => void) {
  const text = clean(raw);
  if (!text) return;
  closeTranslation();
  const l = settings().lookup;
  const service = l.translate;

  const el = document.createElement("div");
  el.className = "tr-card";
  el.role = "dialog";
  el.ariaLabel = tr("翻訳");
  const head = document.createElement("div");
  head.className = "tr-head caption";
  const body = document.createElement("div");
  body.className = "tr-body";
  body.textContent = tr("翻訳中…");
  body.classList.add("muted");
  const foot = document.createElement("div");
  foot.className = "tr-foot";
  el.append(head, body, foot);
  document.body.append(el);
  card = el;

  const btn = (label: string, run: () => void) => {
    const b = document.createElement("button");
    b.className = "btn small";
    b.textContent = label;
    b.addEventListener("click", run);
    return b;
  };

  // place below the point, kept on screen
  const place = () => {
    const r = el.getBoundingClientRect();
    const x = Math.max(8, Math.min(at.x, innerWidth - r.width - 8));
    let y = at.y + 12;
    if (y + r.height > innerHeight - 8) y = Math.max(8, at.y - r.height - 12);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  };
  place();

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeTranslation();
    }
  };
  const onDown = (e: PointerEvent) => {
    if (!el.contains(e.target as Node)) closeTranslation();
  };
  document.addEventListener("keydown", onKey, true);
  // after this click finishes, or it would close at once
  setTimeout(() => document.addEventListener("pointerdown", onDown, true));
  cleanup = () => {
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onDown, true);
  };

  const name = (code: string) => {
    try {
      return new Intl.DisplayNames([navigator.language], { type: "language" }).of(code) ?? code;
    } catch {
      return code;
    }
  };

  // Japanese text goes the other way; if the guess was wrong (the text was
  // already in that language), once more into the other one
  let into = /[぀-ヿ一-鿿]/.test(text) && l.into === "ja" ? l.other : l.into;
  try {
    let r = await translate(text, into, service);
    if (r.from && r.from.split("-")[0] === into && into !== l.other) {
      into = l.other;
      r = await translate(text, into, service);
    }
    if (card !== el) return;
    head.textContent = `${r.from ? `${name(r.from)} → ` : ""}${name(into)} · ${service === "deepl" ? "DeepL" : "Google"}`;
    body.classList.remove("muted");
    body.textContent = r.text;
    foot.append(
      btn(tr("コピー"), () => {
        navigator.clipboard.writeText(r.text).then(
          () => toast(tr("訳文をコピーしました"), "success"),
          () => toast(tr("コピーできませんでした")),
        );
        closeTranslation();
      }),
      btn(tr("ブラウザで開く"), () => {
        openUrl(translateUrl(text, into)).catch(() => toast(tr("ブラウザを開けませんでした")));
        closeTranslation();
      }),
    );
  } catch (e) {
    if (card !== el) return;
    head.textContent = service === "deepl" ? "DeepL" : "Google";
    body.textContent = errorText(e);
    const s = String(e);
    if (s.includes("no_key") || s.includes("auth"))
      foot.append(
        btn(tr("設定を開く"), () => {
          closeTranslation();
          openSettings();
        }),
      );
    else
      foot.append(
        btn(tr("ブラウザで開く"), () => {
          openUrl(translateUrl(text, into)).catch(() => toast(tr("ブラウザを開けませんでした")));
          closeTranslation();
        }),
      );
  }
  place();
}
