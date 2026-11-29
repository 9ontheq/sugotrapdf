// Updates from GitHub Releases (tauri-plugin-updater; packages are signed,
// the public key is in tauri.conf.json). Checked at most once a day at
// start; a found update shows as a button in the title bar, and pressing it
// installs and restarts.

import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, Update } from "@tauri-apps/plugin-updater";
import { tr } from "./i18n";
import { settings } from "./settings";
import { progressToast, toast } from "./toast";

const LAST_CHECK_KEY = "update_last_check";
const DAY_MS = 24 * 60 * 60 * 1000;

let found: Update | null = null;
const button = document.createElement("button");
button.className = "update-btn";
button.hidden = true;
button.addEventListener("click", () => install());

export function mountUpdateButton(before: Element) {
  before.before(button);
}

export const appVersion = () => getVersion().catch(() => "");

// quiet: no toast when there's nothing new or the check fails
export async function checkForUpdate(quiet: boolean): Promise<Update | null> {
  try {
    found = await check();
  } catch {
    if (!quiet) toast(tr("更新を確認できませんでした"));
    return null;
  }
  invoke("kv_set", { key: LAST_CHECK_KEY, value: String(Date.now()) }).catch(() => {});
  button.hidden = !found;
  if (found) button.textContent = tr("{0} に更新", found.version);
  else if (!quiet) toast(tr("最新です"), "success");
  return found;
}

// at start: when automatic checks are on and the last was over a day ago
export async function checkDaily() {
  if (!settings().updates.auto) return;
  const last = Number(await invoke<string | null>("kv_get", { key: LAST_CHECK_KEY }).catch(() => null)) || 0;
  if (Date.now() - last < DAY_MS) return;
  await checkForUpdate(true);
}

let installing = false;

async function install() {
  if (!found || installing) return;
  installing = true;
  button.disabled = true;
  let total = 0;
  let got = 0;
  const progress = progressToast(tr("{0} をダウンロードしています", found.version), () => {}, "mb");
  try {
    await found.downloadAndInstall((e) => {
      if (e.event === "Started") total = e.data.contentLength ?? 0;
      else if (e.event === "Progress") {
        got += e.data.chunkLength;
        if (total) progress.update(Math.round(got / 1e6), Math.round(total / 1e6));
      }
    });
  } catch {
    progress.done();
    installing = false;
    button.disabled = false;
    toast(tr("更新できませんでした"));
    return;
  }
  progress.done();
  await relaunch();
}
