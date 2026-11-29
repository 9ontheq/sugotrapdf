// Updates from GitHub Releases (tauri-plugin-updater; packages are signed,
// the public key is in tauri.conf.json). Checked at most once a day at
// start. Everything happens in 設定 → このアプリについて: checking, the new
// version, downloading with progress, restarting. A found update also shows
// as a button in the title bar that opens that page.

import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, Update } from "@tauri-apps/plugin-updater";
import { tr } from "./i18n";
import { settings } from "./settings";

const LAST_CHECK_KEY = "update_last_check";
const DAY_MS = 24 * 60 * 60 * 1000;

type State =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "found"; version: string }
  | { kind: "downloading"; got: number; total: number }
  | { kind: "installing" }
  | { kind: "error"; message: string };

let state: State = { kind: "idle" };
let found: Update | null = null;
const listeners = new Set<() => void>();

function set(s: State) {
  state = s;
  button.hidden = !found || s.kind === "installing";
  if (found) button.textContent = tr("{0} に更新", found.version);
  for (const f of listeners) f();
}

const button = document.createElement("button");
button.className = "update-btn";
button.hidden = true;

// the title bar button opens the page where the update happens
export function mountUpdateButton(before: Element, open: () => void) {
  button.addEventListener("click", open);
  before.before(button);
}

export const appVersion = () => getVersion().catch(() => "");

export async function checkForUpdate(): Promise<void> {
  if (state.kind === "checking" || state.kind === "downloading" || state.kind === "installing") return;
  set({ kind: "checking" });
  try {
    found = await check();
  } catch {
    set({ kind: "error", message: tr("更新を確認できませんでした") });
    return;
  }
  invoke("kv_set", { key: LAST_CHECK_KEY, value: String(Date.now()) }).catch(() => {});
  set(found ? { kind: "found", version: found.version } : { kind: "latest" });
}

// at start: when automatic checks are on and the last was over a day ago
export async function checkDaily() {
  if (!settings().updates.auto) return;
  const last = Number(await invoke<string | null>("kv_get", { key: LAST_CHECK_KEY }).catch(() => null)) || 0;
  if (Date.now() - last < DAY_MS) return;
  await checkForUpdate();
  // a failed background check stays quiet
  if (state.kind === "error" || state.kind === "latest") set({ kind: "idle" });
}

async function install() {
  if (!found || state.kind === "downloading" || state.kind === "installing") return;
  let total = 0;
  let got = 0;
  set({ kind: "downloading", got: 0, total: 0 });
  try {
    await found.downloadAndInstall((e) => {
      if (e.event === "Started") total = e.data.contentLength ?? 0;
      else if (e.event === "Progress") {
        got += e.data.chunkLength;
        set({ kind: "downloading", got, total });
      } else if (e.event === "Finished") set({ kind: "installing" });
    });
  } catch {
    set({ kind: "error", message: tr("更新できませんでした") });
    return;
  }
  // Windows has already closed the app to run the installer, which starts
  // it again; elsewhere restart here
  set({ kind: "installing" });
  await relaunch();
}

const mb = (n: number) => (n / 1e6).toFixed(1);

// the 更新 row's body: status line on the left, one action on the right
export function updatePanel(): HTMLElement {
  const box = document.createElement("div");
  box.className = "update-panel";
  const render = () => {
    const status = document.createElement("div");
    status.className = "update-status";
    const action = document.createElement("div");
    action.className = "update-action";
    const btn = (label: string, primary: boolean, run: () => void) => {
      const b = document.createElement("button");
      b.className = primary ? "btn primary" : "btn plain";
      b.textContent = label;
      b.addEventListener("click", run);
      return b;
    };
    const s = state;
    switch (s.kind) {
      case "idle":
        action.append(btn(tr("今すぐ確認"), false, () => checkForUpdate()));
        break;
      case "checking":
        status.textContent = tr("確認中…");
        break;
      case "latest":
        status.textContent = tr("最新です");
        action.append(btn(tr("今すぐ確認"), false, () => checkForUpdate()));
        break;
      case "found":
        status.textContent = tr("{0} があります", s.version);
        action.append(btn(tr("更新して再起動"), true, () => install()));
        break;
      case "downloading": {
        const bar = document.createElement("div");
        bar.className = "update-bar";
        const fill = document.createElement("div");
        fill.style.width = s.total ? `${(s.got / s.total) * 100}%` : "0";
        bar.append(fill);
        const n = document.createElement("span");
        n.className = "numeric caption";
        n.textContent = s.total ? `${mb(s.got)} / ${mb(s.total)} MB` : tr("ダウンロード中…");
        status.append(bar, n);
        break;
      }
      case "installing":
        status.textContent = tr("再起動しています…");
        break;
      case "error":
        status.textContent = s.message;
        status.classList.add("error");
        action.append(btn(tr("もう一度"), false, () => (found ? install() : checkForUpdate())));
        break;
    }
    box.replaceChildren(status, action);
  };
  listeners.add(render);
  // stop listening once the settings dialog is gone
  const gone = new MutationObserver(() => {
    if (!box.isConnected) {
      listeners.delete(render);
      gone.disconnect();
    }
  });
  requestAnimationFrame(() => gone.observe(document.body, { childList: true, subtree: true }));
  render();
  return box;
}
