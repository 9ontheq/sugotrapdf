// 読み上げ: the OS voices (Web Speech API; on Windows the system's own).
// A sentence at a time, marked on the page and shown in a bar at the bottom
// that also holds the controls, so what's happening is always on screen.

import { tr } from "./i18n";
import { invoke } from "@tauri-apps/api/core";
import { PageRect } from "./core";
import { icon } from "./icons";
import { settings, updateSettings } from "./settings";
import { DocView } from "./viewer";

interface Sentence {
  text: string; // what's spoken
  from: number; // code point range in the page's text
  to: number;
}

interface PageData {
  cps: string[]; // the page's text, a code point each
  boxes: number[]; // x, y, w, h per code point
  sentences: Sentence[];
}

const RATES: [number, string][] = [
  [0.8, tr("ゆっくり")],
  [1, tr("標準")],
  [1.3, tr("速め")],
  [1.7, tr("速い")],
];

let view: DocView | null = null;
let page = 0;
let data: PageData | null = null;
let idx = 0; // sentence on the page
let playing = false;
let gen = 0; // bumped on every stop / jump, so stale callbacks do nothing
let stopAt = 0; // a selection: stop after this sentence index (+1), 0 = no

const bar = document.createElement("div");
bar.className = "read-bar";
bar.hidden = true;
bar.role = "region";
bar.ariaLabel = tr("読み上げ");
document.getElementById("views")!.append(bar);

// what to tell the reader when speech fails (main sets it: a toast)
let onProblem: (msg: string) => void = () => {};
export function setReadAloudProblemHandler(f: (msg: string) => void) {
  onProblem = f;
}

export function readAloudAvailable() {
  return typeof speechSynthesis !== "undefined";
}

export function readingNow() {
  return view !== null;
}

// reads from (page, x, y): the sentence there, or the page's start
export async function readFrom(v: DocView, p: number, at?: { x: number; y: number }) {
  if (!readAloudAvailable()) return tr("読み上げを使えません");
  stopSpeech();
  const my = gen;
  view = v;
  stopAt = 0;
  await loadPage(p);
  if (my !== gen || !data) return null;
  idx = at ? sentenceAt(data, at.x, at.y) : 0;
  playing = true;
  speak();
  return null;
}

// just the selected text, then stop
export async function readText(v: DocView, text: string) {
  if (!readAloudAvailable()) return tr("読み上げを使えません");
  stopSpeech();
  view = v;
  page = 0;
  data = { cps: [...text], boxes: [], sentences: split([...text]) };
  idx = 0;
  stopAt = data.sentences.length;
  playing = true;
  speak();
  return null;
}

export function toggleReadAloud(v: DocView) {
  if (view) {
    if (playing) pause();
    else resume();
    return;
  }
  readFrom(v, v.currentPage);
}

export function stopReadAloud() {
  stopSpeech();
  view?.setReadMark(0, []);
  view = null;
  data = null;
  playing = false;
  render();
}

function stopSpeech() {
  gen++;
  if (readAloudAvailable()) speechSynthesis.cancel();
}

function pause() {
  playing = false;
  stopSpeech();
  render();
}

function resume() {
  playing = true;
  speak();
}

function step(d: 1 | -1) {
  if (!data) return;
  stopSpeech();
  idx = Math.max(0, Math.min(data.sentences.length - 1, idx + d));
  if (playing) speak();
  else {
    mark();
    render();
  }
}

async function loadPage(p: number) {
  if (!view) return;
  page = p;
  try {
    const raw = JSON.parse(await invoke<string>("page_text", { id: view.info.id, page: p }));
    const cps = [...(raw.t as string)];
    data = { cps, boxes: raw.b, sentences: split(cps) };
  } catch {
    data = { cps: [], boxes: [], sentences: [] };
  }
}

// sentences: up to 。．！？!? (and . followed by a space), lines joined
// (a line break inside Japanese text is no pause; between words, a space)
function split(cps: string[]): Sentence[] {
  const out: Sentence[] = [];
  let from = 0;
  const flush = (to: number) => {
    let text = "";
    for (let i = from; i < to; i++) {
      const c = cps[i];
      if (c === "\n" || c === "\r") {
        const prev = text.at(-1) ?? "";
        const next = cps[i + 1] ?? "";
        if (prev === "-") text = text.slice(0, -1);
        else if (!isCjk(prev) && !isCjk(next) && prev !== " ") text += " ";
        continue;
      }
      text += c;
    }
    text = text.trim();
    if (/[\p{L}\p{N}]/u.test(text)) out.push({ text, from, to });
    from = to;
  };
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i];
    const end = "。．！？!?".includes(c) || (c === "." && /\s/.test(cps[i + 1] ?? " "));
    // a blank line ends one too (headings, list items)
    const blank = c === "\n" && cps[i + 1] === "\n";
    if (end || blank) flush(i + 1);
  }
  flush(cps.length);
  return out;
}

function isCjk(c: string) {
  return /[　-鿿＀-￯]/.test(c);
}

// the sentence nearest (x, y) on the page
function sentenceAt(d: PageData, x: number, y: number) {
  let best = 0;
  let bestD = Infinity;
  d.sentences.forEach((s, i) => {
    for (let k = s.from; k < s.to; k++) {
      const [bx, by, bw, bh] = d.boxes.slice(k * 4, k * 4 + 4);
      if (bw === undefined || bw <= 0) continue;
      const dx = Math.max(bx - x, 0, x - (bx + bw));
      const dy = Math.max(by - y, 0, y - (by + bh));
      const dd = dx * dx + dy * dy * 4;
      if (dd < bestD) {
        bestD = dd;
        best = i;
      }
    }
  });
  return best;
}

// the sentence's boxes merged a line at a time
function sentenceRects(d: PageData, s: Sentence): PageRect[] {
  const rects: PageRect[] = [];
  for (let k = s.from; k < s.to; k++) {
    const [x, y, w, h] = d.boxes.slice(k * 4, k * 4 + 4);
    if (w === undefined || w <= 0 || h <= 0) continue;
    const last = rects.at(-1);
    if (last && Math.abs(last[1] - y) < h / 2 && x >= last[0] - 2) {
      const right = Math.max(last[0] + last[2], x + w);
      last[1] = Math.min(last[1], y);
      last[3] = Math.max(last[3], h);
      last[2] = right - last[0];
    } else rects.push([x, y, w, h]);
  }
  return rects;
}

function mark() {
  if (!view || !data || page === 0) return;
  const s = data.sentences[idx];
  view.setReadMark(page, s ? sentenceRects(data, s) : []);
}

function voiceFor(text: string): SpeechSynthesisVoice | null {
  const voices = speechSynthesis.getVoices();
  const chosen = settings().readAloud.voice;
  if (chosen) {
    const v = voices.find((v) => v.name === chosen);
    if (v) return v;
  }
  const lang = /[぀-ヿ一-鿿]/.test(text) ? "ja" : "en";
  return (
    voices.find((v) => v.lang.startsWith(lang) && v.localService) ?? voices.find((v) => v.lang.startsWith(lang)) ?? null
  );
}

async function speak() {
  if (!view || !data) return;
  const my = ++gen;
  // past the page's end: the next page (a selection stops at its end)
  while (data && idx >= data.sentences.length) {
    if (stopAt || page === 0 || page >= view.pageCount) {
      stopReadAloud();
      return;
    }
    await loadPage(page + 1);
    if (my !== gen) return;
    idx = 0;
    view.goToPage(page);
  }
  if (stopAt && idx >= stopAt) {
    stopReadAloud();
    return;
  }
  const s = data!.sentences[idx];
  mark();
  render();
  const u = new SpeechSynthesisUtterance(s.text);
  const v = voiceFor(s.text);
  if (v) {
    u.voice = v;
    u.lang = v.lang;
  }
  u.rate = settings().readAloud.rate;
  u.onend = () => {
    if (my !== gen || !playing) return;
    idx++;
    speak();
  };
  u.onerror = (e) => {
    if (my !== gen || e.error === "interrupted" || e.error === "canceled") return;
    stopReadAloud();
    onProblem(
      speechSynthesis.getVoices().length === 0 ? tr("読み上げに使える音声がありません") : speechErrorText(e.error),
    );
  };
  speechSynthesis.speak(u);
}

function speechErrorText(code: string): string {
  switch (code) {
    case "audio-busy":
    case "audio-hardware":
      return tr("音声デバイスを使用できませんでした");
    case "language-unavailable":
    case "voice-unavailable":
      return tr("読み上げに使える音声がありません");
    case "network":
      return tr("インターネットに接続できませんでした");
    default:
      return tr("読み上げを続けられませんでした");
  }
}

function render() {
  bar.hidden = !view;
  if (!view) return;
  const b = (ic: Parameters<typeof icon>[0], label: string, run: () => void) => {
    const e = document.createElement("button");
    e.className = "rb-btn";
    e.title = label;
    e.ariaLabel = label;
    e.append(icon(ic));
    e.addEventListener("click", run);
    return e;
  };
  const text = document.createElement("div");
  text.className = "rb-text";
  const s = data?.sentences[idx];
  text.textContent = s ? s.text : "";
  const where = document.createElement("span");
  where.className = "rb-where caption numeric";
  where.textContent = page ? tr("{0} ページ", page) : tr("選択したテキスト");
  const rates = document.createElement("div");
  rates.className = "rb-rates";
  for (const [r, label] of RATES) {
    const e = document.createElement("button");
    e.textContent = label;
    e.className = settings().readAloud.rate === r ? "on" : "";
    e.addEventListener("click", () => {
      updateSettings((st) => (st.readAloud.rate = r)).then(() => {
        // the new speed from this sentence on
        if (playing) {
          stopSpeech();
          speak();
        } else render();
      });
    });
    rates.append(e);
  }
  bar.replaceChildren(
    b("arrowLeft", tr("前の文"), () => step(-1)),
    playing ? b("pause", tr("一時停止"), pause) : b("play", tr("続ける"), resume),
    b("arrowRight", tr("次の文"), () => step(1)),
    where,
    text,
    rates,
    b("dismiss", tr("読み上げをやめる (Esc)"), stopReadAloud),
  );
}

// a voice list for the settings: the system's, local ones first
export function voices(): SpeechSynthesisVoice[] {
  if (!readAloudAvailable()) return [];
  return speechSynthesis
    .getVoices()
    .slice()
    .sort((a, b) => Number(b.localService) - Number(a.localService) || a.lang.localeCompare(b.lang));
}
