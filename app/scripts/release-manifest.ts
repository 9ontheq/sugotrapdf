// bun scripts/release-manifest.ts [notes]
// Writes latest.json next to the NSIS installer: what the app's updater reads
// from https://github.com/9ontheq/sugotrapdf/releases/latest/download/latest.json
//
// CI (.github/workflows/app.yml) runs it for a v<version> tag and publishes
// the release. By hand: build with app-win-installer, run this, then create
// the GitHub release tagged v<version> with the installer, its .sig and
// latest.json.

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

const REPO = "9ontheq/sugotrapdf";
// cross-built from Linux (--target) or built on Windows (CI)
const NSIS_DIR =
  ["src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis", "src-tauri/target/release/bundle/nsis"].find((d) =>
    existsSync(d),
  ) ?? "src-tauri/target/release/bundle/nsis";

const conf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const version: string = conf.version;
const installer = `${conf.productName}_${version}_x64-setup.exe`;
const sigPath = join(NSIS_DIR, `${installer}.sig`);
if (!existsSync(sigPath)) {
  console.error(`${sigPath} not found: build with app-win-installer first`);
  process.exit(1);
}

const manifest = {
  version,
  notes: process.argv[2] ?? "",
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature: readFileSync(sigPath, "utf8").trim(),
      url: `https://github.com/${REPO}/releases/download/v${version}/${installer}`,
    },
  },
};
const out = join(NSIS_DIR, "latest.json");
writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
console.log(`${out}: v${version}`);
