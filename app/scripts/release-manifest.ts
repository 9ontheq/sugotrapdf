// bun scripts/release-manifest.ts [dir] [notes]
// Writes latest.json into dir: what the app's updater reads from
// https://github.com/9ontheq/sugotrapdf/releases/latest/download/latest.json
// It lists each platform whose update package and signature are in dir:
//   Windows: SugotraPDF_<v>_x64-setup.exe + .sig
//   Linux:   SugotraPDF_<v>_amd64.AppImage + .sig
//
// CI (.github/workflows/app.yml) runs it on the release files of a v<version>
// tag. By hand, dir defaults to the cross-built NSIS output
// (app-win-installer); upload the installer, its .sig and latest.json to a
// release tagged v<version>.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const REPO = "9ontheq/sugotrapdf";
const conf = JSON.parse(readFileSync(join(import.meta.dir, "../src-tauri/tauri.conf.json"), "utf8"));
const version: string = conf.version;

const dir =
  process.argv[2] ??
  ["src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis", "src-tauri/target/release/bundle/nsis"].find((d) =>
    existsSync(d),
  ) ??
  ".";
const notes = process.argv[3] ?? "";

const files = readdirSync(dir);
const platforms: Record<string, { signature: string; url: string }> = {};
const add = (platform: string, pattern: RegExp) => {
  const pkg = files.find((f) => pattern.test(f) && files.includes(`${f}.sig`));
  if (!pkg) return;
  platforms[platform] = {
    signature: readFileSync(join(dir, `${pkg}.sig`), "utf8").trim(),
    url: `https://github.com/${REPO}/releases/download/v${version}/${encodeURIComponent(pkg)}`,
  };
};
add("windows-x86_64", new RegExp(`_${version.replace(/\./g, "\\.")}_x64-setup\\.exe$`));
// only AppImage installs update themselves; .deb / .rpm ones go through the
// package manager (the updater asks for <os>-<arch>-<bundle> first)
add("linux-x86_64-appimage", new RegExp(`_${version.replace(/\./g, "\\.")}_amd64\\.AppImage$`));

if (Object.keys(platforms).length === 0) {
  console.error(`no signed update package for v${version} in ${dir}`);
  process.exit(1);
}
const out = join(dir, "latest.json");
writeFileSync(out, JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2) + "\n");
console.log(`${out}: v${version} (${Object.keys(platforms).join(", ")})`);
