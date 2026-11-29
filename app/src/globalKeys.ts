// Commands whose keys work system-wide (Command.global): registered with the
// OS through tauri-plugin-global-shortcut, by the main window only.

import { getCurrentWindow } from "@tauri-apps/api/window";
import { register, unregisterAll } from "@tauri-apps/plugin-global-shortcut";
import { allCommands, isEnabled } from "./commands";
import { invoke } from "@tauri-apps/api/core";

// "Mod+Shift+S" -> "CommandOrControl+Shift+S"
const accelerator = (key: string) => key.replace(/^Mod\+/, "CommandOrControl+");

let applied = "";

export async function applyGlobalKeys() {
  if (getCurrentWindow().label !== "main") return;
  const cmds = allCommands().filter((c) => c.global && isEnabled(c));
  const want = cmds.map((c) => `${c.id}=${(c.keys ?? []).join(",")}`).join(";");
  if (want === applied) return;
  applied = want;
  await unregisterAll().catch(() => {});
  for (const c of cmds) {
    for (const k of c.keys ?? []) {
      await register(accelerator(k), (e) => {
        if (e.state === "Pressed") c.run();
      }).catch((err) => invoke("log_js", { msg: `global key ${k}: ${err}` }));
    }
  }
}
